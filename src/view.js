// The server as one caller sees it.
//
// A ToolView is a toolset bound to an account and to what that account may do:
// its own variables, jobs, watchers and browser, the tools its permissions
// allow, and an audit line that says who it was. stdio, and HTTP without
// authentication, use a single view with everything in it.

import { appendFile } from 'node:fs/promises';
import { buildToolset } from './tools/index.js';
import { applyInterpolation, maskedContext, unresolvedNote, varContext } from './tools/interpolate.js';
import { PolicyError } from './guards.js';
import { LEVELS, assertAllowed, expandLevels, filterTools, restrictConfig } from './access.js';

export class ToolView {
  /**
   * `workspace` is what belongs to the account: { owner, jobs, vars }.
   * `principal` is who is calling and with which permissions; null means the
   * local user, who has them all.
   */
  constructor({ cfg, plugins, workspace, principal = null, privateDirs = [] }) {
    this.principal = principal;
    this.levels = principal ? expandLevels(principal.levels) : LEVELS;
    const trusted = this.levels.includes('shell');

    this.cfg = trusted ? cfg : restrictConfig(cfg, { folders: principal.folders, privateDirs });
    this.owner = workspace.owner;
    this.jobs = workspace.jobs;
    this.vars = trusted ? workspace.vars : workspace.vars.withoutSecrets();

    const toolset = buildToolset(
      cfg.tools,
      { cfg: this.cfg, jobs: this.jobs, vars: this.vars, owner: this.owner, server: this },
      plugins.groups,
    );
    this.handlers = toolset.handlers;
    this.toolGroups = toolset.groups;
    this.tools = filterTools(toolset.tools, this.levels);
    const same = this.tools === toolset.tools;
    this.toolBytes = same ? toolset.bytes : JSON.stringify({ tools: this.tools }).length;
    this.toolTokens = same ? toolset.estimatedTokens : Math.round(this.toolBytes / 3.6);
  }

  async audit(entry) {
    if (!this.cfg.logFile) return;
    const who = this.principal
      ? { user: this.principal.user, client: this.principal.client, via: entry.via ?? this.principal.via }
      : {};
    try {
      await appendFile(this.cfg.logFile, `${JSON.stringify({ ts: new Date().toISOString(), ...entry, ...who })}\n`);
    } catch {
      /* never let logging break a tool call */
    }
  }

  /**
   * Run one tool: permission, handler, audit. `shown` returns the arguments
   * with every secret replaced, and is what gets written down.
   */
  async run(name, args, shown, extra = {}) {
    const startedAt = Date.now();
    const record = (fields) => {
      if (!this.cfg.logFile) return;
      this.audit({ tool: name, ...extra, ...fields, ms: Date.now() - startedAt, args: redact(shown()) });
    };
    try {
      if (this.principal) assertAllowed(this.levels, name, args);
      const out = await this.handlers[name](args);
      record({ ok: true });
      return out;
    } catch (err) {
      record({ ok: false, error: this.vars.scrub(err.message) });
      throw err;
    }
  }

  /**
   * Run one tool on behalf of tool_bulk: the same path a direct call takes,
   * but returning or throwing raw so the runner can decide what a failure
   * means. Interpolation is the caller's job.
   */
  async invoke(name, args, via, shown = () => args) {
    if (!Object.hasOwn(this.handlers, name)) throw new Error(`Unknown tool "${name}"`);
    return this.run(name, args, shown, { via });
  }

  /** A tools/call, as MCP content. Returns null for a tool that is not there. */
  async call(name, args) {
    if (!Object.hasOwn(this.handlers, name)) return null;
    // ${vars.…} is expanded here rather than in 25 handlers; see
    // tools/interpolate.js for exactly which fields are eligible.
    const ctx = varContext(this.vars, this.cfg);
    const { args: expanded, unresolved } = applyInterpolation(name, args, ctx);
    const shown = () => applyInterpolation(name, args, maskedContext(ctx, this.vars)).args;

    try {
      const out = await this.run(name, expanded, shown);
      return { content: toContent(out, unresolvedNote(unresolved, this.vars)) };
    } catch (err) {
      const prefix = err instanceof PolicyError ? 'Policy' : 'Error';
      // Tool failures come back as content with isError, not as protocol
      // errors: the model needs to read the message and correct itself.
      const note = unresolvedNote(unresolved, this.vars);
      return {
        content: [{ type: 'text', text: `${prefix}: ${err.message}${note ? `\n${note}` : ''}` }],
        isError: true,
      };
    }
  }
}

/**
 * Shape a handler's return value into MCP content blocks.
 *
 * Handlers normally return a string, because almost everything a terminal
 * does is text. A screenshot cannot be, so a handler may instead return
 * { text, images } and get real image blocks — which is what lets the model
 * actually look at what it captured rather than be told a file exists.
 */
function toContent(out, note) {
  const isRich = out && typeof out === 'object' && !Array.isArray(out);
  const text = isRich ? (out.text ?? '') : String(out);
  const content = [{ type: 'text', text: note ? `${text}\n${note}` : text }];

  if (isRich && Array.isArray(out.images)) {
    for (const img of out.images) {
      if (img?.type === 'image' && img.data) content.push(img);
    }
  }
  return content;
}

const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|x-auth-token)$/i;

/** Arguments fit for a log: no secrets being stored, no file bodies. */
export function redact(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = { ...args };
  // A secret being stored must not land in the audit log in plain text.
  if (out.secret === true && out.value !== undefined) out.value = '<secret>';
  if (typeof out.content === 'string') out.content = `<${out.content.length} chars>`;
  if (typeof out.stdin === 'string') out.stdin = `<${out.stdin.length} chars>`;
  if (typeof out.data === 'string') out.data = `<${out.data.length} chars>`;
  if (out.headers && typeof out.headers === 'object') {
    out.headers = Object.fromEntries(
      Object.entries(out.headers).map(([k, v]) => [k, SECRET_HEADER.test(k) ? '<secret>' : v]),
    );
  }
  // The steps of a bulk run carry the same fields, one level down.
  if (Array.isArray(out.steps)) {
    out.steps = out.steps.map((s) => (s && typeof s === 'object' && s.args ? { ...redact(s), args: redact(s.args) } : redact(s)));
  }
  return out;
}

// The server as one caller sees it.
//
// A ToolView is a toolset bound to an account and to what that account may do:
// its own variables, jobs, watchers and browser, the tools its permissions
// allow, and an audit line that says who it was. stdio, and HTTP without
// authentication, use a single view with everything in it.

import { appendFile } from 'node:fs/promises';
import { buildToolset } from './tools/index.js';
import { applyInterpolation, maskedContext, unresolvedNote, varContext } from './tools/interpolate.js';
import { PolicyError } from './policy.js';
import { commandsIn, goesFor, mayDo } from './approve.js';
import { isOwnFile, realPathOf } from './guards.js';
import { summarise } from './monitor.js';
import { topOf } from './approvals.js';
import { currentCall } from './running.js';
import { checkArguments } from './validate.js';
import { LEVELS, assertAllowed, expandLevels, filterTools, restrictConfig } from './access.js';

// What they start is looked at where they start it.
const RUNS_COMMANDS = new Set(['shell_exec', 'shell_exec_async', 'shell_bulk', 'shell_job', 'tool_bulk']);

/**
 * Ask everybody who has a say at the same time. Only when all have agreed is
 * any yes used up, so that one of them does not have to give it twice because
 * another was late.
 */
async function allAgree(askers, things, options) {
  const signal = { over: null };
  const answers = await Promise.allSettled(askers.map((a) => a.ask(things, { ...options, signal }).catch((err) => {
    if (signal.over) throw null;
    signal.over = err.refused ? 'refused' : 'left';
    throw err;
  })));
  const no = answers.find((a) => a.status === 'rejected' && a.reason);
  if (no) throw no.reason;
  for (const a of answers) await a.value?.take();
}

export class ToolView {
  /**
   * `workspace` is what belongs to the account: { owner, jobs, vars, corner() }.
   * `principal` is who is calling and with which permissions; null means the
   * local user, who has them all.
   */
  constructor({ cfg, plugins, workspace, monitor, history = null, approvals = null, principal = null, privateDirs = [] }) {
    this.monitor = monitor;
    this.history = history;
    this.approvals = approvals;
    this.principal = principal;
    this.levels = principal ? expandLevels(principal.levels) : LEVELS;
    const trusted = this.levels.includes('shell');

    this.cfg = trusted ? cfg : restrictConfig(cfg, { folders: principal.folders, writable: principal.writable, privateDirs });
    // A client without `shell` gets a corner of its own, even among clients of
    // the same person. Otherwise it could read what the stronger ones keep in
    // variables or, worse, change one that ends up in a command they run.
    const corner = trusted ? workspace : workspace.corner(JSON.stringify([this.levels, this.cfg.allowedRoots, this.cfg.writeRoots]));
    this.owner = corner.owner;
    this.user = workspace.owner;
    this.realm = principal?.realm;
    this.trusted = trusted;
    this.jobs = corner.jobs;
    this.vars = corner.vars;
    this.sessions = corner.sessions;

    const toolset = buildToolset(
      cfg.tools,
      { cfg: this.cfg, jobs: this.jobs, vars: this.vars, sessions: this.sessions, owner: this.owner, server: this },
      plugins.groups,
    );
    this.handlers = toolset.handlers;
    this.schemas = new Map(toolset.tools.map((t) => [t.name, t.inputSchema]));
    this.toolGroups = toolset.groups;
    this.tools = filterTools(toolset.tools, this.levels);
    const same = this.tools === toolset.tools;
    this.toolBytes = same ? toolset.bytes : JSON.stringify({ tools: this.tools }).length;
    this.toolTokens = same ? toolset.estimatedTokens : Math.round(this.toolBytes / 3.6);
  }

  /**
   * Whether a change to files is this caller's business: its own, and with
   * `shell` also what the weaker clients of the same person did.
   */
  sees(change) {
    return change.user === this.user && change.realm === this.realm && (this.trusted || change.owner === this.owner);
  }

  /** The client that is calling, as distinct from another one of the same person. */
  caller() {
    const who = currentCall()?.who ?? this.principal;
    // One that has not signed in is known by a name others can have as well.
    return !who || who.via === 'open' || who.via === 'local' ? `${who?.id ?? 'local'}@${this.history?.process}` : who.id;
  }

  async audit(entry, principal = this.principal) {
    if (!this.cfg.logFile) return;
    const who = principal ? { user: principal.user, client: principal.client, via: entry.via ?? principal.via } : {};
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
  async run(name, args, shown, { via, who } = {}) {
    const startedAt = Date.now();
    // The handlers are shared by clients with the same permissions, so in a
    // step of tool_bulk it is the call around it that knows whose it is.
    const caller = currentCall()?.who ?? this.principal ?? who;
    // Put together before the call, while what is secret still is: a variable
    // can expire, or be deleted by the very call, before there is a result.
    const logged = redact(shown(), (n) => Boolean(this.vars.entry(n)?.secret));
    const record = (fields) => {
      this.audit({ tool: name, ...(via ? { via } : {}), ...fields, ms: Date.now() - startedAt, args: logged }, this.principal ? caller : null);
    };
    try {
      const out = await this.monitor.follow({ who: caller, tool: name, via, describe: () => logged }, async () => {
        if (this.principal) assertAllowed(this.levels, name, args);
        if (this.cfg.restricted) checkArguments(this.schemas.get(name), args);
        try {
          await this._ask(name, args);
          return await this._recorded(name, args, logged, caller);
        } catch (err) {
          // Before it is kept or shown anywhere: errors quote what went wrong.
          const scrubbed = this.vars.scrub(err.message);
          if (scrubbed !== err.message) err.logged = scrubbed;
          throw err;
        }
      });
      record({ ok: true });
      return out;
    } catch (err) {
      record({ ok: false, error: this.vars.scrub(err.message) });
      throw err;
    }
  }

  /**
   * Have the owner asked, where they want to be. A single command is asked
   * about where it is started (approve.js); here it is what can be said about
   * the whole call before anything of it is done.
   */
  async _ask(name, args) {
    const call = currentCall();
    // A hub that has sent this may want to ask its owner as well.
    const askers = [this.approvals, topOf(call).asker].filter(Boolean);
    const isOn = () => askers.some((a) => a.isOn());
    // Whether the owner has let this call at our own files.
    let mayTouchOwn = false;
    call.gate = {
      home: this.approvals?.home,
      isOn,
      letIn: () => { mayTouchOwn = true; },
      check: (things, { ahead = false } = {}) => allAgree(askers, things, { call: currentCall() ?? call, scrub: (t) => this.vars.scrub(t), ahead }),
      keepsOut: (path) => !mayTouchOwn && this.approvals !== null && isOn() && isOwnFile(this.approvals.home, realPathOf(path)),
    };
    // Those with fewer permissions cannot get there, nor run anything.
    if (!this.trusted || !isOn()) return;
    if (!RUNS_COMMANDS.has(name) && goesFor(name, args, this.approvals.home, this.cfg.cwd)) {
      await mayDo(`${name} ${summarise(args)}`, 'self', 'goes for the settings and keys of TerminalMCP', args);
    }
    if (call.parent || !Array.isArray(args?.steps)) return;
    const later = (v) => (v && typeof v === 'object' ? Object.values(v).some(later) : typeof v === 'string' && v.includes('${'));
    const things = commandsIn(name, args, this.cfg).filter((c) => ![c.text, c.cwd, c.stdin, c.env].some(later));
    if (things.length) await call.gate.check(things, { ahead: true });
  }

  /** The handler, with everything it does to files kept as one change. */
  async _recorded(name, args, logged, caller) {
    const work = () => this.handlers[name](args);
    if (!this.history || currentCall()?.parent) return work();
    let lost = [];
    const { shown } = currentCall();
    const out = await this.history.record({
      user: this.user, owner: this.owner, realm: this.realm, by: this.caller(), client: String(caller?.client ?? 'this machine').slice(0, 80), tool: name, summary: summarise(logged),
    }, work, {
      told: (id, notes) => { if (id) shown.change = id; lost = notes; },
    });
    if (!lost.length) return out;
    const note = `Cannot be undone, no copy was kept: ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? ` and ${lost.length - 5} more` : ''}`;
    return out && typeof out === 'object' ? { ...out, text: `${out.text ?? ''}\n${note}` } : `${out}\n${note}`;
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

  /**
   * A tools/call, as MCP content. Returns null for a tool that is not there.
   * `who` says who is calling when there is no principal to say it.
   */
  async call(name, args, who = null) {
    if (!Object.hasOwn(this.handlers, name)) return null;
    // ${vars.…} is expanded here rather than in 25 handlers; see
    // tools/interpolate.js for exactly which fields are eligible.
    const ctx = varContext(this.vars, this.cfg);
    const { args: expanded, unresolved } = applyInterpolation(name, args, ctx);
    const shown = () => applyInterpolation(name, args, maskedContext(ctx, this.vars)).args;

    try {
      const out = await this.run(name, expanded, shown, { who });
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

// The headers whose value says nothing about who is asking. Every service names
// its key differently, so it is these that are listed and not the secret ones.
const PLAIN_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'content-encoding', 'content-length',
  'content-type', 'host', 'if-modified-since', 'if-none-match', 'origin', 'range', 'user-agent',
]);

/** Keep the names, not the values. */
const hideValues = (obj, keep = () => false) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, keep(k) ? v : '<hidden>']));

/**
 * Arguments fit for a log: no secrets being stored, no file bodies.
 * `isSecret` says whether a variable of that name already is one: writing to it
 * again is storing a secret, whether or not the call says so.
 */
export function redact(args, isSecret = () => false) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = { ...args };
  if (out.secret === true || (typeof out.name === 'string' && isSecret(out.name))) {
    for (const key of ['value', 'text', 'delta']) if (out[key] !== undefined) out[key] = '<secret>';
  }
  if (typeof out.content === 'string') out.content = `<${out.content.length} chars>`;
  if (typeof out.stdin === 'string') out.stdin = `<${out.stdin.length} chars>`;
  if (typeof out.data === 'string') out.data = `<${out.data.length} chars>`;
  if (out.headers && typeof out.headers === 'object') out.headers = hideValues(out.headers, (k) => PLAIN_HEADERS.has(k.toLowerCase()));
  if (out.env && typeof out.env === 'object') out.env = hideValues(out.env);
  // The steps of a bulk run carry the same fields, one level down.
  if (Array.isArray(out.steps)) {
    out.steps = out.steps.map((s) => (
      s && typeof s === 'object' && s.args ? { ...redact(s, isSecret), args: redact(s.args, isSecret) } : redact(s, isSecret)
    ));
  }
  return out;
}

// MCP server over stdio: newline-delimited JSON-RPC 2.0.
//
// Implemented by hand rather than via the SDK so the whole thing runs with
// zero dependencies — `node bin/terminalmcp.js` and it is live, no install.

import process from 'node:process';
import { stopAllWatchers } from './tools/watch.js';
import { killBrowserSync } from './tools/browser.js';
import { VarStore } from './vars.js';
import { JobManager } from './jobs.js';
import { Monitor } from './monitor.js';
import { drain, killRuns } from './running.js';
import { ToolView } from './view.js';

export const SERVER_NAME = 'terminalmcp';
export const SERVER_VERSION = '0.1.0';

// Protocol revisions we know how to speak. We echo the client's choice when we
// recognise it, otherwise we answer with our newest.
//
// Those are the revisions that start with an `initialize` handshake. From
// 2026-07-28 on there is none: every request says which version it speaks, in
// `_meta`, and is answered on its own. Both are served side by side; which one
// a client gets depends on how it opens.
export const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const LATEST_PROTOCOL = '2025-11-25';
export const STATELESS_PROTOCOLS = ['2026-07-28'];

export const META = {
  version: 'io.modelcontextprotocol/protocolVersion',
  capabilities: 'io.modelcontextprotocol/clientCapabilities',
  client: 'io.modelcontextprotocol/clientInfo',
  server: 'io.modelcontextprotocol/serverInfo',
};

const JSONRPC = '2.0';
const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  // Defined by MCP, 2026-07-28.
  headerMismatch: -32020,
  unsupportedVersion: -32022,
};

const INSTRUCTIONS =
  'Full terminal, browser and system control. Batch work through shell_bulk instead ' +
  'of many shell_exec calls, and through tool_bulk when a plan mixes tools; locate ' +
  'code with search_text instead of reading whole ' +
  'files; patch files with file_edit; call project_info once to orient in an ' +
  'unfamiliar repo; read a web page with browser snapshot rather than its HTML. ' +
  'Some setups also expose optional integrations (fivem, discord, telegram) — use ' +
  'their wait/updates actions to block for a reply instead of polling.';

/** A request of the revisions without a handshake. */
export function isStateless(msg) {
  return msg?.method === 'server/discover' || msg?.params?._meta?.[META.version] !== undefined;
}

// Whoever was reading it is gone. That is no reason to fail, and certainly not
// one to log.
process.stderr.on('error', () => {});

export function log(...args) {
  // stdout carries the protocol — diagnostics must go to stderr only.
  process.stderr.write(`[terminalmcp] ${args.join(' ')}\n`);
}

/** The account that stdio, and HTTP without authentication, run as. */
export const LOCAL_USER = 'local';

// Accounts come from a list the owner wrote, or from an organization, so this
// is a backstop rather than a limit anyone should meet.
const MAX_VIEWS = 256;

export class Server {
  /**
   * `plugins` is the already-loaded result of loadPlugins(), passed in rather
   * than loaded here: importing a module is async, and a constructor is not.
   */
  constructor(cfg, plugins = { groups: {}, loaded: [], errors: [] }) {
    this.cfg = cfg;
    this.plugins = plugins;
    // Folders no restricted account may be given, however they are configured.
    this.privateDirs = [];
    this.instructions = INSTRUCTIONS;
    this.monitor = new Monitor();
    // Variables and jobs, by account.
    this.workspaces = new Map();
    // Toolsets, by account and permissions.
    this.views = new Map();

    const local = this.workspace(LOCAL_USER);
    this.jobs = local.jobs;
    this.vars = local.vars;
    // The active toolset depends on cfg.tools, so it is built per server
    // rather than being a module-level constant.
    this.local = new ToolView({ cfg, plugins, workspace: local, monitor: this.monitor });
    this.tools = this.local.tools;
    this.handlers = this.local.handlers;
    this.toolGroups = this.local.toolGroups;
    this.toolTokens = this.local.toolTokens;
    this.toolBytes = this.local.toolBytes;
    this.initialized = false;
    this.clientInfo = null;
    this.protocolVersion = LATEST_PROTOCOL;
  }

  /** What belongs to one account, created the first time it shows up. */
  workspace(user) {
    let ws = this.workspaces.get(user);
    if (!ws) {
      const { varsFile } = this.cfg;
      // One file each: a shared one would put everybody's values in the hands
      // of whoever starts first after a restart.
      ws = this._space(user, varsFile && user !== LOCAL_USER ? `${varsFile}.${encodeURIComponent(user)}` : varsFile);
      const corners = new Map();
      ws.corner = (key) => {
        // In memory only: there is no secret worth keeping in one.
        if (!corners.has(key)) corners.set(key, this._space(`${user} ${key}`, null));
        return corners.get(key);
      };
      this.workspaces.set(user, ws);
    }
    return ws;
  }

  _space(owner, varsFile) {
    const { cfg } = this;
    return {
      owner,
      jobs: new JobManager(cfg),
      vars: new VarStore({
        varsFile,
        persistSecrets: cfg.persistSecrets,
        maxVars: cfg.maxVars,
        maxVarBytes: cfg.maxVarBytes,
        maxTotalBytes: cfg.maxVarsTotalBytes,
      }),
    };
  }

  /** The toolset for a caller. No principal means the local user. */
  viewFor(principal) {
    if (!principal) return this.local;
    const key = JSON.stringify([principal.user, principal.levels, principal.folders]);
    let view = this.views.get(key);
    if (view) {
      // Same permissions, maybe another client: only the audit line differs.
      if (view.principal.id !== principal.id) {
        view = Object.assign(Object.create(view), { principal });
      }
      return view;
    }
    view = new ToolView({
      cfg: this.cfg,
      plugins: this.plugins,
      workspace: this.workspace(principal.user),
      principal,
      monitor: this.monitor,
      privateDirs: this.privateDirs,
    });
    if (this.views.size >= MAX_VIEWS) this.views.delete(this.views.keys().next().value);
    this.views.set(key, view);
    return view;
  }

  /**
   * Stop everything this server started. Returns the counts, for the log.
   * What a command left running on purpose (`server &`) survives the end of
   * the server, as it would the end of a terminal; it does not survive a block.
   */
  stopEverything({ leftover = false, before = Infinity } = {}) {
    let jobs = 0;
    for (const ws of this.workspaces.values()) {
      ws.vars.flush();
      jobs += ws.jobs.killAll('SIGTERM', before);
    }
    // And what somebody is still waiting for, not just the background jobs.
    killRuns(() => true, { leftover, before });
    // A browser we launched must not outlive the server that launched it.
    return { jobs, watchers: stopAllWatchers(before), browsers: killBrowserSync(before) };
  }

  /**
   * Handle one parsed JSON-RPC message. Returns a response, or null for
   * notifications.
   *
   * `session` carries the per-connection protocol state. stdio has exactly one
   * connection so it defaults to the server itself; the HTTP transport passes
   * a distinct session object per client, since several clients may be talking
   * to the same machine at different protocol revisions.
   *
   * `principal` is the authenticated account, or null when there is none to
   * speak of: stdio, or HTTP with authentication off.
   */
  async handle(msg, session = this, principal = null) {
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
      return errorResponse(null, ERR.invalidRequest, 'Request must be a JSON object');
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (typeof method !== 'string') {
      return isNotification ? null : errorResponse(id, ERR.invalidRequest, 'Missing "method"');
    }

    if (!isNotification && isStateless(msg)) return this.handleStateless(msg, principal);

    try {
      switch (method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          session.protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : LATEST_PROTOCOL;
          session.clientInfo = params?.clientInfo ?? null;
          log(
            `initialize from ${session.clientInfo?.name ?? 'unknown client'} ` +
            `(protocol ${requested ?? 'unspecified'} -> ${session.protocolVersion})`,
          );
          return result(id, {
            protocolVersion: session.protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: this.instructions,
          });
        }

        case 'notifications/initialized':
        case 'initialized':
          session.initialized = true;
          return null;

        case 'ping':
          return result(id, {});

        case 'tools/list':
          return result(id, { tools: this.viewFor(principal).tools });

        // Declared capabilities do not include these, but some clients probe
        // anyway; empty lists are friendlier than a method-not-found error.
        case 'resources/list':
          return result(id, { resources: [] });
        case 'resources/templates/list':
          return result(id, { resourceTemplates: [] });
        case 'prompts/list':
          return result(id, { prompts: [] });

        case 'tools/call':
          return await this.callTool(id, params, principal, session.clientInfo);

        case 'notifications/cancelled':
        case 'notifications/roots/list_changed':
          return null;

        case 'shutdown':
          return result(id, {});

        default:
          if (isNotification) return null;
          return errorResponse(id, ERR.methodNotFound, `Unknown method: ${method}`);
      }
    } catch (err) {
      log(`internal error in ${method}: ${err.stack || err.message}`);
      return isNotification ? null : errorResponse(id, ERR.internal, err.message);
    }
  }

  /**
   * One request of a revision without a handshake (2026-07-28). Nothing is
   * remembered between two of them, so everything it depends on is checked
   * here, every time.
   */
  async handleStateless({ id, method, params }, principal) {
    const meta = params?._meta ?? {};
    const version = meta[META.version];
    if (typeof version !== 'string' || !meta[META.capabilities] || typeof meta[META.capabilities] !== 'object') {
      return errorResponse(id, ERR.invalidParams, `params._meta needs "${META.version}" and "${META.capabilities}"`);
    }
    if (!STATELESS_PROTOCOLS.includes(version)) {
      return errorResponse(id, ERR.unsupportedVersion, 'Unsupported protocol version', {
        // The older ones are listed for a client that can also shake hands —
        // unless it is asking for one of them here, where they do not work.
        supported: SUPPORTED_PROTOCOLS.includes(version) ? STATELESS_PROTOCOLS : [...STATELESS_PROTOCOLS, ...[...SUPPORTED_PROTOCOLS].reverse()],
        requested: version,
      });
    }

    const complete = (value) => result(id, {
      resultType: 'complete',
      ...value,
      _meta: { [META.server]: { name: SERVER_NAME, version: SERVER_VERSION } },
    });
    try {
      switch (method) {
        case 'server/discover':
          return complete({
            supportedVersions: [...STATELESS_PROTOCOLS, ...[...SUPPORTED_PROTOCOLS].reverse()],
            capabilities: { tools: {} },
            instructions: this.instructions,
            ttlMs: 3600000,
            cacheScope: 'public',
          });
        case 'tools/list':
          // Private: the list depends on what the caller may do. Short, for
          // when the owner changes that.
          return complete({ tools: this.viewFor(principal).tools, ttlMs: 60000, cacheScope: 'private' });
        case 'tools/call': {
          const reply = await this.callTool(id, params, principal, meta[META.client]);
          return reply.error ? reply : complete(reply.result);
        }
        default:
          return errorResponse(id, ERR.methodNotFound, `Unknown method: ${method}`);
      }
    } catch (err) {
      log(`internal error in ${method}: ${err.stack || err.message}`);
      return errorResponse(id, ERR.internal, err.message);
    }
  }

  async callTool(id, params, principal = null, clientInfo = null) {
    const view = this.viewFor(principal);
    // Nobody has proved anything here: it is what the client calls itself.
    const name = String(clientInfo?.name ?? 'unknown client').slice(0, 80);
    const who = principal ?? { id: `open:${name}`, user: LOCAL_USER, client: name, via: 'open' };
    const out = await view.call(params?.name, params?.arguments ?? {}, who);
    if (!out) {
      return errorResponse(
        id,
        ERR.invalidParams,
        `Unknown tool "${params?.name}". Available: ${view.tools.map((t) => t.name).join(', ')}`,
      );
    }
    return result(id, out);
  }
}

function result(id, value) {
  return { jsonrpc: JSONRPC, id, result: value };
}

function errorResponse(id, code, message, data) {
  return { jsonrpc: JSONRPC, id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

/** Wire a Server to stdin/stdout and start reading messages. */
export function serveStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  let buffer = '';

  const send = (msg) => {
    if (!msg) return;
    output.write(`${JSON.stringify(msg)}\n`);
  };

  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        send(errorResponse(null, ERR.parse, `Invalid JSON: ${err.message}`));
        continue;
      }

      // Batches are legal JSON-RPC; handle each element independently.
      const items = Array.isArray(msg) ? msg : [msg];
      for (const item of items) {
        // Deliberately not awaited: a long shell_exec must not block the loop,
        // so other requests (and shell_job polls) stay responsive.
        server.handle(item).then(send).catch((err) => {
          log(`handler crash: ${err.stack || err.message}`);
          send(errorResponse(item?.id ?? null, ERR.internal, err.message));
        });
      }
    }
  });

  const shutdown = (why) => {
    const { jobs, watchers, browsers } = server.stopEverything();
    if (jobs || watchers || browsers) {
      log(`${why}: terminated ${jobs} job(s), closed ${watchers} watcher(s), killed ${browsers} browser(s)`);
    }
    // Not before they are gone: what ignores the first signal gets a second.
    drain().then(() => process.exit(0));
  };

  input.on('end', () => shutdown('stdin closed'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err?.stack || err}`));
}

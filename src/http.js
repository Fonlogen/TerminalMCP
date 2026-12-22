// HTTP transport. Two shapes, both served at once:
//
//  1. Streamable HTTP — the current transport, in two flavours.
//     POST /mcp   send a JSON-RPC message, get the reply back
//     Up to MCP 2025-11-25 there are sessions as well:
//     GET  /mcp   open an SSE stream for server-initiated messages
//     DELETE /mcp end the session
//     From 2026-07-28 there are not: each POST stands alone, and repeats in
//     its headers what it is about.
//
//  2. HTTP+SSE (MCP 2024-11-05) — the legacy transport, for older clients.
//     GET  /sse       open the stream, first event names the POST endpoint
//     POST /messages  send a message; the reply arrives on the SSE stream
//
// Authentication is optional and lives in src/auth: with it, every request
// carries a token and runs as somebody; without it, whoever can reach the port
// is the user, so bind to 127.0.0.1 unless you intend to expose the machine.
//
// Reaching the port is easier than it sounds: every web page the user opens
// can send requests to 127.0.0.1. Browsers say which page is asking, in
// Origin, and pages from elsewhere are refused whether or not there is
// authentication.

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { hostname } from 'node:os';
import { isIP } from 'node:net';
import { drain, expectCall } from './running.js';
import { META, SERVER_NAME, SERVER_VERSION, STATELESS_PROTOCOLS, isStateless, log } from './server.js';
import { isLoopbackName } from './auth/store.js';

const SSE_KEEPALIVE_MS = 15000;
/** Null, after a while. */
const slow = (ms) => new Promise((r) => { setTimeout(r, ms, null).unref(); });
const SESSION_IDLE_MS = 30 * 60 * 1000;

export const HTTP_DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  path: '/mcp',
  ssePath: '/sse',
  messagePath: '/messages',
  maxBodyBytes: 32 * 1024 * 1024,
  cors: true,
  // When false (the default) a request carrying an unknown session id is still
  // served instead of being rejected with 404. Nothing here is authenticated,
  // so being strict only breaks clients that forget the header.
  strictSessions: false,
  // Reply to POSTs with an SSE stream even when the client would take JSON.
  // Off by default: clients send "Accept: application/json, text/event-stream"
  // on every request, and wrapping every small reply in an event stream buys
  // nothing. Turn it on behind a proxy that cuts idle responses, so keepalive
  // comments can flow while a long command runs.
  sseReplies: false,
  slowReplyMs: 20000,
  allowedOrigins: [],
};

/** Stands for a stream that is closed. */
const NOBODY = { destroyed: true, once() {}, off() {} };

class Session {
  constructor(id, user = null) {
    this.id = id;
    // The account it belongs to. An id is not a credential: knowing somebody
    // else's must not get their replies.
    this.user = user;
    this.createdAt = Date.now();
    this.lastSeen = Date.now();
    // Per-connection protocol state, read and written by Server.handle().
    this.protocolVersion = null;
    this.clientInfo = null;
    this.initialized = false;
    // Open SSE streams: GET /mcp streams, plus the legacy GET /sse stream.
    this.streams = new Set();
    this.legacyStream = null;
    // Calls in progress, by the number the client gave them, so that it can
    // take them back. Not for clients without a session: those share one, and
    // their numbers are the same.
    this.calls = id === 'implicit' ? null : new Map();
  }

  touch() {
    this.lastSeen = Date.now();
  }

  send(msg) {
    const target = this.legacyStream ?? [...this.streams][0];
    if (!target) return false;
    writeSse(target, 'message', msg);
    return true;
  }

  closeStreams() {
    for (const res of this.streams) endQuietly(res);
    this.streams.clear();
    if (this.legacyStream) {
      endQuietly(this.legacyStream);
      this.legacyStream = null;
    }
  }
}

function writeSse(res, event, data) {
  if (res.writableEnded) return;
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  // Data may contain newlines (it should not, as JSON, but be safe): SSE
  // requires one `data:` line per line of payload.
  const lines = payload.split('\n').map((l) => `data: ${l}`).join('\n');
  res.write(`event: ${event}\n${lines}\n\n`);
}

function endQuietly(res) {
  try {
    if (!res.writableEnded) res.end();
  } catch {
    /* the peer is already gone */
  }
}

/**
 * May a page from this origin call the server? Pages on this machine may, and
 * those the owner listed. "null" (a sandboxed frame, a local file) may not:
 * any site can produce it.
 */
export function originAllowed(origin, allowed = []) {
  if (allowed.includes('*')) return true;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (/^https?:$/.test(url.protocol) && isLoopbackName(url.hostname)) return true;
  return allowed.some((a) => a.toLowerCase().replace(/\/+$/, '') === String(origin).toLowerCase());
}

/**
 * Whether Host names this machine rather than some domain. A domain that was
 * pointed here (DNS rebinding) reads as same-origin to the browser, so a GET
 * carries no Origin to judge by.
 */
function hostIsOurs(header) {
  const name = String(header ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const self = hostname().toLowerCase();
  return !name || isLoopbackName(name) || isIP(name) !== 0 || name === self || name === `${self}.local`;
}

function corsHeaders(opts, req) {
  // No Origin, no browser, nothing to say.
  if (!opts.cors || !req.headers.origin) return {};
  return {
    'Access-Control-Allow-Origin': req.headers.origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID, Authorization',
    // Without this the browser hides the session id from the client.
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate',
    'Access-Control-Max-Age': '86400',
  };
}

function sendJson(res, status, body, extra = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}

function sendText(res, status, text, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extra,
  });
  res.end(text);
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflowed = false;
    req.on('data', (c) => {
      if (overflowed) return;
      size += c.length;
      if (size > maxBytes) {
        overflowed = true;
        // Stop buffering but leave the socket alone: destroying it here would
        // race the 413 and the client would see a reset instead of the reason.
        req.pause();
        reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** The tool name a header carries, which may be wrapped in Base64. */
function headerValue(raw) {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw ?? '');
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : raw;
}

/**
 * What is wrong with the headers of a stateless request, or null. They repeat
 * the body for whatever sits in between; if the two disagreed, a proxy would
 * be judging one request and the server running another.
 */
function headerProblem(req, msg) {
  const expected = {
    'MCP-Protocol-Version': msg.params?._meta?.[META.version],
    'Mcp-Method': msg.method,
    ...(msg.method === 'tools/call' ? { 'Mcp-Name': msg.params?.name } : {}),
  };
  for (const [name, want] of Object.entries(expected)) {
    const raw = req.headers[name.toLowerCase()];
    if (raw === undefined) return `the ${name} header is missing`;
    const got = name === 'Mcp-Name' ? headerValue(raw) : raw;
    if (got !== want) return `${name} is ${JSON.stringify(got)}, but the body says ${JSON.stringify(want ?? null)}`;
  }
  return null;
}

/** The HTTP status that goes with a stateless reply. */
function statusOf(reply) {
  const code = reply.error?.code;
  if (code === -32601) return 404;
  return [-32020, -32021, -32022, -32602].includes(code) ? 400 : 200;
}

/** True when the message is a request (expects a reply) rather than a notification. */
function isRequest(msg) {
  return msg && typeof msg === 'object' && msg.id !== undefined && msg.id !== null;
}

function isInitialize(messages) {
  return messages.some((m) => m && m.method === 'initialize');
}

export function serveHttp(server, options = {}) {
  const opts = { ...HTTP_DEFAULTS, ...options };
  opts.allowedOrigins = [opts.allowedOrigins ?? []].flat();
  // Asked again for every request: it can be turned on while the server runs.
  const gate = opts.gate ?? (() => null);
  const sessions = new Map();
  const refusedOrigins = new Set();

  // A session-less fallback so lenient clients that never send the header
  // still get consistent protocol state instead of a fresh one per request.
  // One per account, like everything else.
  const implicitSessions = new Map();
  function implicitFor(user) {
    if (!implicitSessions.has(user)) implicitSessions.set(user, new Session('implicit', user));
    return implicitSessions.get(user);
  }

  /** The session with this id, if it exists and belongs to the caller. */
  function sessionOf(id, user) {
    const s = id ? sessions.get(id) : undefined;
    return s && s.user === user ? s : undefined;
  }

  const gc = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, s] of sessions) {
      if (s.lastSeen < cutoff && s.streams.size === 0 && !s.legacyStream) {
        sessions.delete(id);
        log(`session ${id} expired`);
      }
    }
  }, 60000);
  gc.unref();

  function resolveSession(req, res, messages, user) {
    const given = req.headers['mcp-session-id'];

    if (Array.isArray(messages) && isInitialize(messages)) {
      // A fresh initialize always starts a new session.
      const s = new Session(randomUUID(), user);
      sessions.set(s.id, s);
      log(`session ${s.id} opened (${sessions.size} active)`);
      return { session: s, isNew: true };
    }

    if (given) {
      const s = sessionOf(given, user);
      if (s) {
        s.touch();
        return { session: s, isNew: false };
      }
      if (opts.strictSessions) {
        sendJson(res, 404, rpcError(null, -32001, 'Unknown or expired session; send initialize again.'), {
          ...corsHeaders(opts, req),
        });
        return null;
      }
    }
    return { session: implicitFor(user), isNew: false };
  }

  // Zero switches it off; what is not a time is not one.
  const slowMs = Number.isFinite(opts.slowReplyMs) && opts.slowReplyMs >= 0 ? Math.min(opts.slowReplyMs, 2 ** 31 - 1) : 20000;

  /**
   * Run a batch of messages and collect the replies that are actually owed.
   * `res` is where they go. When that is closed first, nobody is waiting for
   * them any more.
   */
  async function dispatch(messages, session, principal, res) {
    const replies = [];
    let current = null;
    const closed = () => { if (!res.writableFinished && current) current.gone = true; };
    res?.setMaxListeners?.(0);
    res?.once('close', closed);
    for (const msg of messages) {
      const reply = await expectCall((call) => { current = call; if (res?.destroyed) call.gone = true; }, () => server.handle(msg, session, principal)).catch((err) => {
        log(`handler crash: ${err.stack || err.message}`);
        return rpcError(msg?.id ?? null, -32603, err.message);
      });
      current = null;
      if (reply) replies.push(reply);
    }
    res?.off('close', closed);
    return replies;
  }

  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const { origin } = req.headers;
    const auth = gate();

    // Public documents, the same for everyone: any page may read them.
    const isMetadata = auth && path.startsWith('/.well-known/oauth-');
    if (origin !== undefined && !isMetadata && !originAllowed(origin, [...opts.allowedOrigins, ...(auth?.ownOrigins() ?? [])])) {
      if (!refusedOrigins.has(origin) && refusedOrigins.size < 50) {
        refusedOrigins.add(origin);
        log(`refused a request from the web page ${JSON.stringify(origin)}. If that is your client: --allowed-origin ${JSON.stringify(origin)}`);
      }
      sendJson(res, 403, rpcError(null, -32600, `Requests from the web page ${origin} are not allowed (see allowedOrigins).`), {
        // The body was not read, so the connection is not reusable.
        Connection: 'close',
      });
      return;
    }
    const cors = corsHeaders(opts, req);

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }

      if (opts.machines && await opts.machines.handle(req, res, path)) return;

      // ------------------------------------------------------- info / health
      if (req.method === 'GET' && (path === '/' || path === '/health') && (auth || !hostIsOurs(req.headers.host))) {
        // Enough to know it is up. The rest describes the machine.
        sendJson(res, 200, {
          name: SERVER_NAME, version: SERVER_VERSION, status: 'ok', authentication: auth ? 'required' : 'none',
        }, cors);
        return;
      }

      if (req.method === 'GET' && (path === '/' || path === '/health')) {
        const live = server.jobs.list();
        const body = {
          name: SERVER_NAME,
          version: SERVER_VERSION,
          status: 'ok',
          transport: 'streamable-http + legacy-sse',
          endpoints: {
            streamableHttp: opts.path,
            legacySse: opts.ssePath,
            legacyMessages: opts.messagePath,
          },
          platform: `${process.platform}/${process.arch}`,
          node: process.version,
          cwd: server.cfg.cwd,
          shell: server.cfg.shell,
          tools: server.tools.map((t) => t.name),
          toolGroups: server.toolGroups,
          sessions: sessions.size,
          jobs: { tracked: live.length, running: live.filter((j) => j.run.running).length },
          uptimeSeconds: Math.round(process.uptime()),
        };
        sendJson(res, 200, body, cors);
        return;
      }

      // ----------------------------------------------------- authentication
      let principal = null;
      /** Who this is, answering with a 401 when it is nobody. */
      const admit = () => {
        const door = gate();
        if (!door) { principal = null; return true; }
        const who = door.authenticate(req);
        if (who.principal) { principal = who.principal; return true; }
        sendJson(
          res,
          401,
          rpcError(null, -32001, who.problem === 'missing' ? 'Authentication required.' : 'The token is not valid here: unknown, expired or revoked.'),
          { ...cors, 'WWW-Authenticate': door.challenge(req, who.problem, path), Connection: 'close' },
        );
        return false;
      };
      if (auth) {
        // For browser-based clients; the pages a person sees are not for them.
        if (/^\/oauth\/(token|register|revoke)$/.test(path)) for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
        if (await auth.handle(req, res, url)) return;

        if ([opts.path, opts.ssePath, opts.messagePath].includes(path) && !admit()) return;
      }
      let user = principal?.user ?? null;

      // -------------------------------------------- Streamable HTTP: POST
      if (req.method === 'POST' && path === opts.path) {
        const raw = await readBody(req, opts.maxBodyBytes);
        // A body can take minutes to arrive, and the answer may have changed.
        if (!admit()) return;
        user = principal?.user ?? null;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          sendJson(res, 400, rpcError(null, -32700, `Invalid JSON: ${err.message}`), cors);
          return;
        }
        const messages = Array.isArray(parsed) ? parsed : [parsed];

        // Without a handshake: no session, no batches, and the headers count.
        const stateless = STATELESS_PROTOCOLS.includes(req.headers['mcp-protocol-version']) || messages.some(isStateless);
        if (stateless) {
          const msg = messages[0];
          let refusal = null;
          if (Array.isArray(parsed) || !isRequest(msg) || typeof msg.method !== 'string') {
            refusal = rpcError(null, -32600, 'Send one JSON-RPC request per POST.');
          } else if (typeof msg.params?._meta?.[META.version] !== 'string') {
            refusal = rpcError(msg.id, -32602, `params._meta needs "${META.version}"`);
          } else {
            const problem = headerProblem(req, msg);
            if (problem) refusal = rpcError(msg.id, -32020, `Header mismatch: ${problem}`);
          }
          if (refusal) {
            sendJson(res, 400, refusal, cors);
            return;
          }
        }

        const resolved = stateless
          ? { session: implicitFor(user), isNew: false }
          : resolveSession(req, res, messages, user);
        if (!resolved) return; // already answered with 404
        const { session, isNew } = resolved;

        const sessionHeader = session.id === 'implicit' ? {} : { 'Mcp-Session-Id': session.id };
        const expectsReply = messages.some(isRequest);

        if (!expectsReply) {
          // Nothing but notifications / responses: acknowledge and stop. One of
          // them may be that a call is not wanted any more.
          for (const msg of messages) if (typeof msg?.method === 'string') server.handle(msg, session, principal).catch((err) => log(`handler crash: ${err.stack || err.message}`));
          res.writeHead(202, { ...cors, ...(isNew ? sessionHeader : {}) });
          res.end();
          return;
        }

        // Both shapes are spec-legal and the server picks. Clients send
        // "application/json, text/event-stream" on every request, so prefer
        // plain JSON and reserve SSE for clients that will not take JSON (or
        // for when sseReplies is on).
        const accept = String(req.headers.accept || '');
        const acceptsSse = accept.includes('text/event-stream');
        const acceptsJson =
          accept === '' || accept.includes('application/json') || accept.includes('*/*');
        const useSse = acceptsSse && (!acceptsJson || opts.sseReplies);

        const working = dispatch(messages, session, principal, res);
        // One that takes long, because of what it does or because the owner is
        // being asked, becomes a stream after all: a tunnel gives up on a
        // connection on which nothing has come for a minute and a half.
        const quick = useSse ? null : await (acceptsSse && slowMs ? Promise.race([working, slow(slowMs)]) : working);
        if (quick) {
          const replies = quick;
          const body = Array.isArray(parsed) ? replies : replies[0];
          sendJson(res, stateless ? statusOf(body) : 200, body, { ...cors, ...sessionHeader });
          return;
        }

        // SSE reply stream: keepalive comments stop a proxy from cutting the
        // connection while a tool call runs for minutes (a build, a test run).
        res.writeHead(200, {
          ...cors,
          ...sessionHeader,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': open\n\n');

        const keepalive = setInterval(() => {
          if (!res.writableEnded) res.write(': keepalive\n\n');
        }, SSE_KEEPALIVE_MS);
        let closed = false;
        res.on('close', () => {
          closed = true;
          clearInterval(keepalive);
        });

        const replies = await working.finally(() => clearInterval(keepalive));
        if (!closed) {
          for (const reply of replies) writeSse(res, 'message', reply);
          endQuietly(res);
        }
        return;
      }

      // --------------------------------------------- Streamable HTTP: GET
      if (req.method === 'GET' && path === opts.path) {
        const accept = String(req.headers.accept || '');
        if (!accept.includes('text/event-stream') && accept !== '' && !accept.includes('*/*')) {
          sendText(res, 406, 'This endpoint speaks text/event-stream on GET.', cors);
          return;
        }
        const given = req.headers['mcp-session-id'];
        const session = sessionOf(given, user) ?? implicitFor(user);
        session.touch();

        res.writeHead(200, {
          ...cors,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': open\n\n');
        session.streams.add(res);

        const keepalive = setInterval(() => {
          if (!res.writableEnded) res.write(': keepalive\n\n');
        }, SSE_KEEPALIVE_MS);
        req.on('close', () => {
          clearInterval(keepalive);
          session.streams.delete(res);
        });
        return;
      }

      // ------------------------------------------ Streamable HTTP: DELETE
      if (req.method === 'DELETE' && path === opts.path) {
        const given = req.headers['mcp-session-id'];
        const session = sessionOf(given, user);
        if (session) {
          session.closeStreams();
          sessions.delete(given);
          log(`session ${given} closed by client`);
        }
        res.writeHead(204, cors);
        res.end();
        return;
      }

      // --------------------------------------------- legacy: GET /sse
      if (req.method === 'GET' && path === opts.ssePath) {
        const session = new Session(randomUUID(), user);
        sessions.set(session.id, session);
        log(`legacy SSE session ${session.id} opened`);

        res.writeHead(200, {
          ...cors,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        session.legacyStream = res;
        // The 2024-11-05 transport starts by telling the client where to POST.
        writeSse(res, 'endpoint', `${opts.messagePath}?sessionId=${session.id}`);

        const keepalive = setInterval(() => {
          if (!res.writableEnded) res.write(': keepalive\n\n');
        }, SSE_KEEPALIVE_MS);
        req.on('close', () => {
          clearInterval(keepalive);
          session.legacyStream = null;
          sessions.delete(session.id);
          log(`legacy SSE session ${session.id} closed`);
        });
        return;
      }

      // ----------------------------------------- legacy: POST /messages
      if (req.method === 'POST' && path === opts.messagePath) {
        const sid = url.searchParams.get('sessionId') || req.headers['mcp-session-id'];
        const session = sessionOf(sid, user);
        if (!session) {
          sendJson(res, 404, rpcError(null, -32001, 'Unknown sessionId; reconnect to the SSE endpoint.'), cors);
          return;
        }
        const raw = await readBody(req, opts.maxBodyBytes);
        // A body can take minutes to arrive, and the answer may have changed.
        if (!admit()) return;
        user = principal?.user ?? null;
        if (session.user !== user) {
          sendJson(res, 404, rpcError(null, -32001, 'Unknown sessionId; reconnect to the SSE endpoint.'), cors);
          return;
        }
        session.touch();
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          sendJson(res, 400, rpcError(null, -32700, `Invalid JSON: ${err.message}`), cors);
          return;
        }
        const messages = Array.isArray(parsed) ? parsed : [parsed];

        // The legacy transport acknowledges over HTTP and delivers the actual
        // reply on the SSE stream, so answer now and dispatch in the background.
        res.writeHead(202, { ...cors, 'Content-Type': 'text/plain' });
        res.end('Accepted');

        // When its stream closes, there is no way back to this client.
        dispatch(messages, session, principal, session.legacyStream ?? NOBODY)
          .then((replies) => {
            for (const reply of replies) {
              if (!session.send(reply)) {
                log(`session ${session.id}: no open stream, dropped reply id=${reply.id}`);
              }
            }
          })
          .catch((err) => log(`legacy dispatch failed: ${err.stack || err.message}`));
        return;
      }

      sendText(
        res,
        404,
        `Not found: ${req.method} ${path}\n\n` +
          `Streamable HTTP: POST|GET|DELETE ${opts.path}\n` +
          `Legacy SSE:      GET ${opts.ssePath} then POST ${opts.messagePath}\n` +
          `Health:          GET /health\n`,
        cors,
      );
    } catch (err) {
      const status = err.status || 500;
      log(`http ${req.method} ${path} failed: ${err.stack || err.message}`);
      if (!res.headersSent) {
        const code = status === 413 ? -32600 : -32603;
        sendJson(res, status, rpcError(null, code, err.message), {
          ...cors,
          // The request body was cut short, so the connection is not reusable.
          ...(status === 413 ? { Connection: 'close' } : {}),
        });
      } else {
        endQuietly(res);
      }
      if (status === 413) res.on('finish', () => req.destroy());
    }
  });

  // Long shell commands must not be cut off by a server-side socket timeout.
  // This one is about the request arriving, which has nothing to do with how
  // long the command takes: without it, a sender that stops halfway is kept.
  httpServer.requestTimeout = 300000;
  httpServer.headersTimeout = 60000;
  httpServer.keepAliveTimeout = 72000;
  httpServer.timeout = 0;

  const shutdown = (why) => {
    log(`${why}: shutting down HTTP transport`);
    clearInterval(gc);
    for (const s of sessions.values()) s.closeStreams();
    for (const s of implicitSessions.values()) s.closeStreams();
    const { jobs, watchers } = server.stopEverything();
    if (jobs || watchers) log(`terminated ${jobs} job(s), closed ${watchers} watcher(s)`);
    Promise.all([drain(), server.approvals.settled(1500)]).then(() => {
      httpServer.close(() => process.exit(0));
      // Do not let a lingering keep-alive socket hold the process open.
      setTimeout(() => process.exit(0), 1000).unref();
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err?.stack || err}`));

  httpServer.on('error', (err) => {
    log(
      err.code === 'EADDRINUSE'
        ? `port ${opts.port} on ${opts.host} is taken. Is TerminalMCP already running? Otherwise choose another with --port.`
        : `cannot listen on ${opts.host}:${opts.port}: ${err.message}`,
    );
    process.exit(1);
  });
  httpServer.listen(opts.port, opts.host, () => {
    const shown = opts.host === '0.0.0.0' || opts.host === '::' ? 'localhost' : opts.host;
    log(`HTTP transport listening on http://${opts.host}:${opts.port}`);
    log(`  streamable http: http://${shown}:${opts.port}${opts.path}`);
    log(`  legacy sse:      http://${shown}:${opts.port}${opts.ssePath}`);
    log(`  health:          http://${shown}:${opts.port}/health`);
    if (gate()) {
      log('  authentication:  required');
    } else if (opts.host !== '127.0.0.1' && opts.host !== 'localhost' && opts.host !== '::1') {
      log('  NOTE: reachable off-machine and there is NO authentication — anyone');
      log('        who can reach this port has a full shell on this machine.');
      log('        Run "terminalmcp setup" to require a login or a key.');
    }
  });

  return httpServer;
}

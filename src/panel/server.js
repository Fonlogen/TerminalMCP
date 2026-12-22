// The panel: a page for the owner, on this machine only.
//
// It can hand out access to a shell, so it is not part of the MCP server's own
// port. That one may be on the network, or at the end of a tunnel whose
// connections arrive from 127.0.0.1 like everybody else's. This is a listener
// of its own, on the loopback address, always.
//
// Being on this machine is not enough either: other accounts are, and so is
// every web page open in a browser. The way in is a ticket, good for one use
// and two minutes, that `terminalmcp panel` signs with a key from a file only
// the owner can read. The page trades it for a session it keeps in
// sessionStorage and sends as a header. No cookies: those ignore the port, so
// any other server on 127.0.0.1 would be sent them.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { LEVELS, labelOf } from '../access.js';
import { Approvals, CHANNELS, WAIT_SECONDS } from '../approvals.js';
import { finishPairing, startPairing } from '../approvals-telegram.js';
import { providerInfo } from '../auth/providers.js';
import { PROVIDER_NAMES } from '../auth/store.js';
import { blockedSince, setBlocked } from '../block.js';
import { KINDS } from '../danger.js';
import { applyForm, callbackUrls, lookupAccount } from '../setup.js';
import { isPureUndo, visible } from '../undo.js';

export const PANEL_PORT = 8788;
/** How the server leaves when it wants to be started again. See service.js. */
export const RESTART_CODE = 75;

const TICKET_MS = 2 * 60 * 1000;
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 256 * 1024;
const KEEPALIVE_MS = 15000;
/** Questions come from other processes as well, so they are looked for. */
const LOOK_MS = 400;

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

// ------------------------------------------------------- tickets and sessions
//
// Both are a time of expiry and a signature, so there is nothing to keep: a
// page that is open when the server restarts simply goes on.

/** Signs for the panel only, with a key derived from the one in the state file. */
export function panelKey(store) {
  // The first call may be the one that creates the file.
  store.updateState(() => {});
  return createHmac('sha256', store.state().key).update('panel').digest();
}

export function mint(key, purpose, ttl, now = Date.now()) {
  const body = `${now + ttl}.${randomBytes(12).toString('base64url')}`;
  return `${body}.${createHmac('sha256', key).update(`${purpose}:${body}`).digest('base64url')}`;
}

/** When it runs out, or null if it is not one of ours, or not for this purpose. */
export function check(key, purpose, token, now = Date.now()) {
  const m = /^((\d{13})\.[A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/.exec(String(token));
  if (!m) return null;
  const mac = createHmac('sha256', key).update(`${purpose}:${m[1]}`).digest();
  if (!timingSafeEqual(mac, Buffer.from(m[3], 'base64url'))) return null;
  const until = Number(m[2]);
  return until > now ? until : null;
}

// ---------------------------------------------------------- running servers

const runDir = (home) => join(home, 'run');

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/** Is the panel of this very process what answers there? The number may be somebody else's by now. */
async function answers(info) {
  try {
    const res = await fetch(`http://127.0.0.1:${info.panelPort}/`, { signal: AbortSignal.timeout(3000) });
    await res.body?.cancel();
    return res.headers.get('x-terminalmcp-panel') === info.id;
  } catch {
    return false;
  }
}

/** Servers with a panel, newest first. Files left behind by dead ones are removed. */
export async function runningServers(home) {
  let names;
  try {
    names = readdirSync(runDir(home));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = join(runDir(home), name);
    try {
      const info = JSON.parse(readFileSync(file, 'utf8'));
      if (isAlive(info.pid) && await answers(info)) out.push(info);
      else unlinkSync(file);
    } catch {
      /* being written, or already gone */
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

export const panelUrl = (store, info, view = '') =>
  `http://127.0.0.1:${info.panelPort}/#ticket=${mint(panelKey(store), `ticket ${info.id}`, TICKET_MS)}${view ? `&view=${view}` : ''}`;

// ------------------------------------------------------------------- server

class Problem extends Error {
  constructor(status, message, field = null) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => req.destroy(), 10000);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Problem(413, 'Too large.')); req.pause(); return; }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        resolve(value);
      } catch {
        reject(new Problem(400, 'The body must be a JSON object.'));
      }
    });
  });
}

/** Settings as the page may see them: whether there is a secret, not which. */
function settingsForPage(store) {
  const s = store.settings();
  const address = s?.tunnel?.mode ?? (s?.publicUrl ? 'own' : 'local');
  return {
    exists: s !== null,
    enabled: s?.enabled ?? true,
    address,
    publicUrl: s?.publicUrl ?? '',
    hasTunnelToken: s?.tunnel?.mode === 'named',
    sessionDays: s?.sessionDays ?? 30,
    providers: PROVIDER_NAMES.map((name) => {
      const info = providerInfo(name, s?.providers[name]);
      return {
        name,
        label: info.label,
        registerUrl: info.registerUrl,
        callbackPath: `/oauth/callback/${name}`,
        callbacks: callbackUrls(name, s?.publicUrl ?? null),
        on: Boolean(s?.providers[name]),
        clientId: s?.providers[name]?.clientId ?? '',
        hasSecret: Boolean(s?.providers[name]),
      };
    }),
    people: s?.people ?? [],
    orgs: s?.orgs ?? [],
    levels: LEVELS.map((name) => ({ name, label: labelOf(name, store.hub) })),
    file: store.settingsFile,
    isHub: store.hub,
    localUrl: store.localUrl,
    machines: store.state().machines.map((m) => m.name),
  };
}

/**
 * Start the panel. `server` is the running MCP server, or null when there is
 * none and this is only here for the settings. `status()` returns the facts
 * about it that this module cannot know.
 */
export async function startPanel({
  store, server = null, machines = null, history = server?.history ?? null, approvals = server?.approvals ?? new Approvals({ home: store.home, command: store.command, log: (text) => log(text) }), status = () => ({}), port = PANEL_PORT, httpPort = null, log = () => {}, restart = null, fetch: fetchImpl,
}) {
  const key = panelKey(store);
  const usedTickets = new Map();
  // A ticket is for one server, and only until it is started again: that is
  // how far this memory of the used ones reaches.
  const id = randomBytes(9).toString('base64url');
  const streams = new Set();
  const monitor = server?.monitor ?? null;
  let ownHosts = new Set();

  const assets = {};
  for (const [path, [name, type]] of Object.entries(FILES)) assets[path] = { type, body: readFileSync(new URL(name, import.meta.url)) };

  const jobs = () => (server
    ? [...server.workspaces].flatMap(([user, ws]) => ws.jobs.list().filter((j) => j.run.running).map((j) => ({
      id: j.id,
      user,
      client: j.run.call?.who.client ?? null,
      name: j.name,
      command: ws.vars.scrub(j.run.command).slice(0, 300),
      startedAt: j.createdAt,
      pid: j.run.pid ?? null,
    })))
    : []);

  /** What is waiting for the owner, and what they have let through. */
  const asking = () => {
    let on = true;
    let broken = null;
    try { on = Boolean(approvals.settings()?.channels.length); } catch (err) { broken = err.message; }
    return {
      on,
      problem: broken,
      open: approvals.pending().map(({ id, at, until, client, user, machine, tool, commands, kinds, test }) => ({ id, at, until, client, user, machine, tool, commands, kinds, test })),
      grants: approvals.grants().map(({ id, until, client, user, machine, kinds }) => ({ id, until, client, user, machine, kinds })),
    };
  };
  const approvalsForPage = () => {
    let s = null;
    try { s = approvals.settings(); } catch { /* said in the state; saving here replaces it */ }
    return {
      channels: s?.channels ?? [],
      kinds: Object.entries(KINDS).map(([name, label]) => ({ name, label, on: s ? s.kinds.includes(name) : true, fixed: name === 'self' })),
      telegram: s?.telegram ? { bot: s.telegram.bot, who: s.telegram.who } : null,
      ask: s?.ask ?? [],
      allow: s?.allow ?? [],
      waitSeconds: s?.waitSeconds ?? WAIT_SECONDS,
      isHub: store.hub,
      file: approvals.file,
    };
  };
  const currentApprovals = () => { try { return approvals.settings() ?? {}; } catch { return {}; } };
  // A bot whose owner has not written to it yet, by the code it waits for.
  let pairing = null;

  const sessions = () => (server
    ? [...server.workspaces].flatMap(([user, ws]) => ws.sessions.list().map((s) => ({ ...s, user, cwd: ws.vars.scrub(s.cwd) })))
    : []);

  const state = () => {
    let settings = null;
    let problem = null;
    try { settings = store.settings(); } catch (err) { problem = err.message; }
    const { tokens, grants } = store.state();
    const people = new Set((settings?.people ?? []).map((p) => p.name));
    return {
      machine: store.hub ? `hub on ${hostname()}` : hostname(),
      isHub: store.hub,
      undo: Boolean(history),
      machines: store.hub ? (machines?.list() ?? store.state().machines.map((m) => ({ name: m.name, platform: m.platform, lastSeenAt: m.lastSeenAt, online: false }))) : null,
      server: server ? { running: true, ...status(settings) } : { running: false },
      canRestart: Boolean(restart),
      problem,
      blockedSince: blockedSince(),
      approvals: asking(),
      configured: settings !== null,
      required: settings?.enabled ?? false,
      localUrl: `${store.localUrl}/mcp`,
      people: [...people],
      calls: monitor?.running() ?? [],
      jobs: jobs(),
      sessions: sessions(),
      // In the order they came, so that the list holds still.
      clients: monitor ? [...monitor.clients.values()].reverse() : [],
      keys: tokens.map(({ hash: _, ...t }) => t),
      logins: grants.map((g) => ({
        id: g.id, client: g.clientName, login: g.identity.login, provider: g.identity.provider, levels: g.levels, machines: g.machines ?? null,
        createdAt: g.createdAt, expiresAt: g.expiresAt, lastUsedAt: g.lastUsedAt,
      })),
    };
  };

  /** What a page may show of a change: no trick with characters, and no secret in a path. */
  const clean = (user) => (text) => {
    const ws = server?.workspaces.get(user);
    return [ws?.vars, ...[...ws?.corners.values() ?? []].map((c) => c.vars)].reduce((t, vars) => vars?.scrub(t) ?? t, visible(text));
  };
  const forPage = ({ id, at, user, client, tool, did, files, paths, reverts, undone, complete, own }) => ({
    id, at, user, client: visible(client), tool, did, files, paths: paths.map(clean(user)), reverts, undone, complete, pure: isPureUndo({ reverts, own }),
  });

  const note = (text) => monitor?.note({ user: 'owner', client: 'panel', tool: null, summary: text, ok: true });

  /** POST /api/<name>. What it returns is the answer. */
  const actions = {
    block({ on }) {
      if (typeof on !== 'boolean') throw new Problem(400, '"on" must be true or false.');
      setBlocked(on);
      if (on) server?.stopEverything({ leftover: true });
      note(on ? 'blocked everything' : 'released the block');
      log(on ? 'blocked from the panel' : 'released from the panel');
      return state();
    },
    stop({ call, job }) {
      if (Number.isInteger(call)) {
        if (!monitor?.stop(call)) throw new Problem(404, 'That is already over.');
        return state();
      }
      for (const ws of server?.workspaces.values() ?? []) {
        const found = ws.jobs.list().find((j) => j.id === job && j.run.running);
        if (found) {
          found.run.kill('SIGTERM');
          setTimeout(() => { if (found.run.running) found.run.kill('SIGKILL'); }, 2000).unref();
          return state();
        }
      }
      throw new Problem(404, 'That is already over.');
    },
    endsession({ id: which }) {
      for (const ws of server?.workspaces.values() ?? []) if (ws.sessions.end(which)) return state();
      throw new Problem(404, 'That is already over.');
    },
    changes() {
      if (!history) throw new Problem(404, 'Undo is switched off.');
      return { changes: history.list().slice(0, 300).map(forPage), days: history.days, maxBytes: history.maxBytes, bytes: history.usage().bytes };
    },
    async diff({ id }) {
      const change = history?.get(id);
      if (!change) throw new Problem(404, 'It is not kept any more.');
      const text = (await history.describe(change)).slice(0, 400000);
      return { text: text.split('\n').map(clean(change.user)).join('\n') };
    },
    /** What "undo everything from here on" comes to, before it is done. */
    plan({ since }) {
      const plan = history?.since(String(since));
      if (!plan) throw new Problem(404, 'It is not kept any more.');
      return { changes: plan.map(forPage) };
    },
    async undo({ ids, force }) {
      if (!history || !Array.isArray(ids) || !ids.length || ids.length > 1000) throw new Problem(400, 'Which ones?');
      try {
        const out = await history.revert(ids.map(String), { force: force === true, meta: { user: 'local', owner: 'local', client: 'panel' } });
        note(`undid ${out.undone.length === 1 ? 'a change' : `${out.undone.length} changes`} to files`);
        return { id: out.id, left: out.left.map(visible), notes: out.notes };
      } catch (err) {
        if (err.done?.length) note(`undid ${err.done.length} change(s) to files, and stopped at one that was in the way`);
        throw Object.assign(new Problem(409, err.problems ? 'It is in the way of something.' : err.message), { more: { change: err.change ?? null, problems: err.problems?.map((p) => ({ ...p, path: visible(p.path) })) ?? null, done: err.done ?? [] } });
      }
    },
    forget() {
      if (!history) throw new Problem(404, 'Undo is switched off.');
      const n = history.clear();
      note(`deleted the copies of ${n} change(s)`);
      return { n };
    },
    invite({ name }) {
      if (!store.hub) throw new Problem(404, 'This is not a hub.');
      const code = store.invite({ name: String(name ?? '').trim() || null });
      note('made a code for a machine to join');
      return { command: `terminalmcp join ${store.settings()?.publicUrl ?? store.localUrl} ${code}`, local: !store.settings()?.publicUrl };
    },
    remove({ machine }) {
      if (!(machines ? machines.remove(String(machine)) : store.removeMachine(String(machine)))) throw new Problem(404, 'It is already gone.');
      note(`removed the machine ${String(machine).slice(0, 64)}`);
      return state();
    },
    key({ name, person, levels, machines: which, days = 0 }) {
      if (!Array.isArray(levels) || !levels.length || !levels.every((l) => LEVELS.includes(l))) throw new Problem(400, 'Choose what the key may do.', 'levels');
      if (!Number.isFinite(days) || days < 0 || days > 3650) throw new Problem(400, 'A number of days from 0 (no expiry) to 3650.', 'days');
      const { secret, record } = store.createToken({ name: String(name ?? '').trim() || 'key', person, levels, machines: Array.isArray(which) ? which : undefined, days });
      note(`made the access key "${record.name}" for ${record.person}`);
      return { secret, id: record.id, state: state() };
    },
    revoke({ id }) {
      const gone = store.revoke(String(id));
      if (!gone) throw new Problem(404, 'It is already gone.');
      note(`revoked ${gone.name ?? `${gone.clientName} of ${gone.identity.login}`}`);
      return state();
    },
    async account({ provider, login }) {
      if (!PROVIDER_NAMES.includes(provider)) throw new Problem(400, 'Unknown service.');
      return lookupAccount(provider, store.settings()?.providers[provider], String(login ?? '').trim(), fetchImpl);
    },
    async settings(form) {
      const { notes } = await applyForm({ store, form, fetch: fetchImpl, tunnelOpen: Boolean(status(null).tunnelOpen) });
      note('changed the settings');
      return { notes, settings: settingsForPage(store), state: state() };
    },
    answer({ id: which, yes, hour }) {
      if (typeof yes !== 'boolean') throw new Problem(400, '"yes" must be true or false.');
      if (!approvals.answer(which, { yes, hour: hour === true, by: 'panel' })) throw new Problem(404, 'That is over already.');
      return state();
    },
    endgrant({ id: which }) {
      if (!approvals.endGrant(which)) throw new Problem(404, 'That is over already.');
      note('asks again about what was let through');
      return state();
    },
    approvals({ channels, kinds, ask, allow }) {
      const before = currentApprovals();
      const lines = (v) => v.map((x) => String(x).trim()).filter(Boolean);
      if (channels !== undefined && (!Array.isArray(channels) || !channels.every((c) => CHANNELS.includes(c)))) throw new Problem(400, 'Unknown place to ask.');
      for (const [field, v] of [['ask', ask], ['allow', allow]]) if (v !== undefined && !Array.isArray(v)) throw new Problem(400, 'A list is needed.', field);
      try {
        approvals.save({ ...before, ...(channels ? { channels } : {}), ...(kinds ? { kinds } : {}), ...(ask ? { ask: lines(ask) } : {}), ...(allow ? { allow: lines(allow) } : {}) });
      } catch (err) {
        throw new Problem(400, err.message, ask ? 'ask' : allow ? 'allow' : 'channels');
      }
      note('changed what is asked about');
      return { approvals: approvalsForPage(), state: state() };
    },
    async pair({ token }) {
      const given = String(token ?? '').trim();
      if (!given) throw new Problem(400, 'Paste the token that @BotFather gave you.', 'token');
      const { apiBase } = currentApprovals().telegram ?? {};
      const bot = { token: given, ...(apiBase ? { apiBase } : {}) };
      let begun;
      try { begun = await startPairing(bot); } catch (err) { throw new Problem(400, err.message, 'token'); }
      pairing?.stop.abort();
      pairing = { ...begun, saved: bot, stop: new AbortController() };
      return begun;
    },
    /** The page is not waiting for it any more. */
    unpair() {
      pairing?.stop.abort();
      pairing = null;
      return {};
    },
    /** Asked again and again while the page waits for the owner to write to the bot. */
    async paired({ code }) {
      const p = pairing;
      if (!p || p.code !== code) throw new Problem(404, 'Start again.');
      const found = await finishPairing(p.saved, p.code, 10000, { signal: p.stop.signal });
      if (pairing !== p) throw new Problem(404, 'It was given up on.');
      if (!found) return { waiting: true };
      pairing = null;
      const before = currentApprovals();
      approvals.save({ ...before, channels: [...new Set([...before.channels ?? [], 'telegram'])], telegram: { ...p.saved, bot: p.name, ...found } });
      note(`will ask ${found.who} on Telegram`);
      return { who: found.who, approvals: approvalsForPage(), state: state() };
    },
    async trial() {
      let answer;
      try { answer = await approvals.test(45000); } catch (err) { throw new Problem(400, err.message); }
      return { answer };
    },
    restart() {
      if (!restart) throw new Problem(409, 'This server was not started as a service, so nothing would start it again.');
      setTimeout(restart, 200);
      return {};
    },
  };

  const send = (res, status_, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status_, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  };

  const enter = (ticket) => {
    const now = Date.now();
    for (const [t, until] of usedTickets) if (until <= now) usedTickets.delete(t);
    const until = check(key, `ticket ${id}`, ticket, now);
    if (!until || usedTickets.has(ticket)) throw new Problem(401, 'This link has expired or was already used.');
    usedTickets.set(ticket, until);
    return { session: mint(key, 'session', SESSION_MS, now) };
  };

  const isIn = (req) => {
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    return Boolean(m) && check(key, 'session', m[1]) !== null;
  };

  // While a page is open, tell it at once when there is something to answer.
  if (!server) approvals.start();
  let seen = '';
  let looking = null;
  const look = () => {
    looking ??= setInterval(() => {
      if (!streams.size) { clearInterval(looking); looking = null; return; }
      const now = [...approvals.pending(), ...approvals.grants()].map((x) => x.id).join();
      if (now === seen) return;
      seen = now;
      for (const s of streams) s.write('{"type":"asking"}\n');
    }, LOOK_MS).unref();
  };

  /** One JSON document per line, for as long as the page is open. */
  const stream = (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const write = (message) => res.write(`${JSON.stringify(message)}\n`);
    write({ type: 'past', events: monitor?.events ?? [] });
    const stop = monitor?.subscribe(write);
    const timer = setInterval(() => res.write('\n'), KEEPALIVE_MS);
    streams.add(res);
    look();
    req.on('close', () => { clearInterval(timer); stop?.(); streams.delete(res); });
  };

  const http = createServer(async (req, res) => {
    try {
      // A domain pointed at this address would make its pages "same origin".
      if (!ownHosts.has(String(req.headers.host).toLowerCase())) throw new Problem(403, 'Open the panel at http://127.0.0.1.');
      const { origin } = req.headers;
      if (origin !== undefined && !ownHosts.has(origin.replace(/^http:\/\//, ''))) throw new Problem(403, 'Not from this page.');
      const path = new URL(req.url, 'http://x').pathname;

      if (req.method === 'GET' && Object.hasOwn(assets, path)) {
        const { type, body } = assets[path];
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-TerminalMCP-Panel': id,
        });
        res.end(body);
        return;
      }
      if (req.method === 'POST' && path === '/api/enter') { send(res, 200, enter((await readJson(req)).ticket)); return; }
      if (!path.startsWith('/api/')) throw new Problem(404, 'Not found.');
      if (!isIn(req)) throw new Problem(401, `Open the panel again with "${store.command} panel".`);

      if (req.method === 'GET' && path === '/api/state') { send(res, 200, state()); return; }
      if (req.method === 'GET' && path === '/api/settings') { send(res, 200, settingsForPage(store)); return; }
      if (req.method === 'GET' && path === '/api/approvals') { send(res, 200, approvalsForPage()); return; }
      if (req.method === 'GET' && path === '/api/events') { stream(req, res); return; }
      const action = path.slice(5);
      if (req.method !== 'POST' || !Object.hasOwn(actions, action)) throw new Problem(404, 'Not found.');
      send(res, 200, await actions[action](await readJson(req)));
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      // What setup says about a wrong answer is meant to be read.
      send(res, err.status ?? 400, { error: err.message, field: err.field ?? null, ...(err.more ?? {}) });
    }
  });
  http.requestTimeout = 30000;
  http.keepAliveTimeout = 5000;

  const listen = (p) => new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(p, '127.0.0.1', () => { http.off('error', reject); resolve(http.address().port); });
  });
  // The usual port may be another server's panel; the command that opens this
  // one reads where it is from the file below.
  const actual = await listen(port).catch((err) => {
    if (err.code !== 'EADDRINUSE' || port === 0) throw err;
    return listen(0);
  });
  ownHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
  http.on('error', (err) => log(`panel: ${err.message}`));

  const info = { id, pid: process.pid, panelPort: actual, startedAt: Date.now(), cwd: process.cwd(), server: Boolean(server), httpPort };
  mkdirSync(runDir(store.home), { recursive: true, mode: 0o700 });
  const file = join(runDir(store.home), `${process.pid}.json`);
  writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
  const close = () => {
    try { unlinkSync(file); } catch { /* already gone */ }
    for (const s of streams) s.destroy();
    http.close();
  };
  process.on('exit', () => { try { unlinkSync(file); } catch { /* already gone */ } });
  return { info, close };
}

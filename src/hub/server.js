// The hub: one address for several machines.
//
//   client ──MCP──▶ hub ◀──── machine (connects outwards, listens to nobody)
//
// To a client it is a TerminalMCP server like any other, with one more
// parameter on every tool: which machine. To the machines it is where the
// calls come from. It runs none of them itself — it checks who is asking,
// passes the call on, and brings the answer back — so the computer it is on
// need not be one anybody is given a shell on.
//
// A machine holds one long response open (server-sent events, which every
// proxy understands) and answers with ordinary POSTs:
//
//   POST /machines/join      a code from the owner, once -> the machine's token
//   POST /machines/connect   the stream: welcome, call, cancel, ping, removed…
//   POST /machines/reply     a result, or a sign of life
//   POST /machines/leave
//
// The machine has the last word. It says when it connects what it lets a hub
// do at most, and applies that itself.

import { randomUUID } from 'node:crypto';
import { LEVELS, assertAllowed, filterTools, mayUse } from '../access.js';
import { sha256 } from '../auth/store.js';
import { PolicyError } from '../policy.js';
import { currentCall } from '../running.js';
import { Server } from '../server.js';
import { redact } from '../view.js';

export const HUB_PORT = 8790;
/** Raised when the two sides would misunderstand each other. */
export const HUB_PROTOCOL = 1;

const PING_MS = 20 * 1000;
const SILENCE_MS = 60 * 1000;
/** How long a call waits for a machine that has dropped off to come back. */
const GRACE_MS = 30 * 1000;
const JOIN_BODY = 16 * 1024;

const INSTRUCTIONS =
  'This is a hub for several machines. Every tool takes "machine": the name of the one to run on. ' +
  'Call "machines" first to see which there are, whether they are online and what they run. Files, ' +
  'variables and jobs belong to one machine; nothing is shared between them. ';

const clean = (value, max = 100) => String(value ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, max);

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

class HttpProblem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The machines that are connected, and what is being asked of them. */
export class Machines {
  constructor({ store, log = () => {}, note = () => {}, maxBodyBytes = 32 * 1024 * 1024, graceMs = GRACE_MS, pingMs = PING_MS }) {
    this.store = store;
    this.log = log;
    this.note = note;
    this.maxBodyBytes = maxBodyBytes;
    this.graceMs = graceMs;
    this.links = new Map();
    this.timer = setInterval(() => this._ping(), pingMs);
    this.timer.unref();
  }

  /** Every machine that has joined, connected or not. */
  list() {
    return this.store.state().machines.map((m) => {
      const link = this.links.get(m.name);
      return {
        name: m.name,
        platform: link?.info.platform ?? m.platform ?? null,
        joinedAt: m.createdAt,
        lastSeenAt: link?.stream ? Date.now() : m.lastSeenAt,
        online: Boolean(link?.stream),
        since: link?.stream ? link.since : null,
        version: link?.info.version ?? null,
        cwd: link?.info.cwd ?? null,
        levels: link?.info.levels ?? null,
        busy: link?.pending.size ?? 0,
      };
    });
  }

  // ------------------------------------------------------------ the calls

  /** Run a tool on a machine. Resolves to MCP content. */
  call(name, { tool, args, who }) {
    const link = this.links.get(name);
    if (!link?.stream) {
      const seen = this.store.state().machines.find((m) => m.name === name)?.lastSeenAt;
      return Promise.reject(new Error(`${name} is offline${seen ? ` (last seen ${ago(seen)})` : ''}.`));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      link.pending.set(id, { resolve, reject, since: Date.now() });
      const call = currentCall();
      if (call) call.abort = () => this._cancel(link, id, 'stopped');
      this._send(link, { type: 'call', id, tool, args, who });
    });
  }

  _cancel(link, id, why) {
    const waiting = link.pending.get(id);
    if (!waiting) return;
    link.pending.delete(id);
    this._send(link, { type: 'cancel', id });
    waiting.reject(new Error(why));
  }

  cancelAll(before = Infinity) {
    for (const link of this.links.values()) {
      for (const [id, waiting] of [...link.pending]) if (waiting.since <= before) this._cancel(link, id, 'stopped');
    }
  }

  _send(link, message) {
    link.stream?.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  _failAll(link, why) {
    for (const { reject } of link.pending.values()) reject(new Error(why));
    link.pending.clear();
  }

  /** Close a connection for good. `type` tells the machine why. */
  _dismiss(link, type, why) {
    this._send(link, { type });
    const { stream } = link;
    link.stream = null;
    stream?.end();
    clearTimeout(link.grace);
    this._failAll(link, why);
    if (this.links.get(link.name) === link) this.links.delete(link.name);
  }

  _ping() {
    this._forgetRemoved();
    for (const link of this.links.values()) {
      if (!link.stream) continue;
      // Gone without a word: a laptop that was closed, a cable that was pulled.
      if (Date.now() - link.heard > SILENCE_MS) link.stream.destroy();
      else this._send(link, { type: 'ping' });
    }
  }

  // -------------------------------------------------------- joining, leaving

  remove(name) {
    const gone = this.store.removeMachine(name);
    if (!gone) return false;
    const link = this.links.get(gone.name);
    if (link) this._dismiss(link, 'removed', `${gone.name} was removed from the hub.`);
    this.log(`${gone.name} was removed`);
    return true;
  }

  /** Somebody else changed the file: `terminalmcp hub remove`. */
  _forgetRemoved() {
    const names = new Set(this.store.state().machines.map((m) => m.name));
    for (const link of [...this.links.values()]) if (!names.has(link.name)) this._dismiss(link, 'removed', `${link.name} was removed from the hub.`);
  }

  close() {
    clearInterval(this.timer);
    for (const link of [...this.links.values()]) {
      link.stream?.end();
      this._failAll(link, 'The hub is shutting down.');
    }
  }

  // ------------------------------------------------------------------ routes

  /** Serve a request of a machine. False when the path is not one of these. */
  async handle(req, res, path) {
    if (!path.startsWith('/machines/')) return false;
    try {
      if (req.method !== 'POST') throw new HttpProblem(405, 'Use POST.');
      if (path === '/machines/join') await this._join(req, res);
      else if (path === '/machines/connect') await this._connect(req, res);
      else if (path === '/machines/reply') await this._reply(req, res);
      else if (path === '/machines/leave') { this.remove(this._machineOf(req).name); this._json(res, 200, {}); } else throw new HttpProblem(404, 'Not found.');
    } catch (err) {
      if (res.headersSent) { res.destroy(); return true; }
      if (!err.status) this.log(`${path}: ${err.stack || err.message}`);
      this._json(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong; see the log of the hub.' });
    }
    return true;
  }

  _machineOf(req) {
    const m = /^Bearer (tmcp_m_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
    const hash = m ? sha256(m[1]) : null;
    const machine = hash && this.store.state().machines.find((x) => x.hash === hash);
    if (!machine) throw new HttpProblem(401, 'This machine has not joined this hub, or was removed from it.');
    return machine;
  }

  async _join(req, res) {
    const body = await this._body(req, JOIN_BODY, 10000);
    if (body.protocol !== HUB_PROTOCOL) throw new HttpProblem(400, 'The hub and this machine run versions of TerminalMCP that do not understand each other. Update the older one.');
    const joined = this.store.redeemInvite(String(body.code ?? ''), { name: clean(body.name, 64), platform: clean(body.platform) });
    if (!joined) throw new HttpProblem(403, 'That code is wrong, was already used, or has expired. Ask the hub for a new one.');
    this.log(`${joined.name} has joined`);
    this.note(joined.name, 'joined the hub');
    this._json(res, 200, joined);
  }

  async _connect(req, res) {
    const { name } = this._machineOf(req);
    const body = await this._body(req, JOIN_BODY, 10000);
    this._machineOf(req);
    if (body.protocol !== HUB_PROTOCOL) throw new HttpProblem(400, 'The hub and this machine run versions of TerminalMCP that do not understand each other. Update the older one.');
    const instance = clean(body.instance, 64);
    if (!instance) throw new HttpProblem(400, 'Which one is this?');

    let link = this.links.get(name);
    if (link && link.instance !== instance) {
      if (link.stream && body.ifFree) throw new HttpProblem(409, 'Another TerminalMCP of this machine is connected.');
      this._dismiss(link, 'replaced', `TerminalMCP on ${name} was started again in the meantime. Whether the call finished is not known.`);
      link = null;
    }
    if (!link) {
      link = { name, instance, pending: new Map(), stream: null, grace: null };
      this.links.set(name, link);
    }
    clearTimeout(link.grace);
    link.stream?.end();
    link.info = {
      version: clean(body.version, 20),
      platform: clean(body.platform),
      cwd: clean(body.cwd, 300),
      levels: LEVELS.filter((l) => Array.isArray(body.levels) && body.levels.includes(l)),
      tools: new Set(Array.isArray(body.tools) ? body.tools.slice(0, 500).map((t) => clean(t)) : []),
    };
    link.stream = res;
    link.since = Date.now();
    link.heard = Date.now();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    // What it was still doing when the line dropped. It answers for those it
    // never heard of, so that nobody waits for them.
    this._send(link, { type: 'welcome', name, pending: [...link.pending.keys()] });
    this.store.updateState((s) => { for (const m of s.machines) if (m.name === name) Object.assign(m, { lastSeenAt: Date.now(), platform: link.info.platform }); });
    this.log(`${name} is connected (${link.info.platform})`);
    this.note(name, 'connected');

    res.on('close', () => {
      if (link.stream !== res) return;
      link.stream = null;
      this.log(`${name} is no longer connected`);
      this.note(name, 'disconnected');
      this.store.updateState((s) => { for (const m of s.machines) if (m.name === name) m.lastSeenAt = Date.now(); });
      link.grace = setTimeout(() => {
        this._failAll(link, `${name} lost its connection while this was running. It may or may not have finished: check before repeating it.`);
        if (this.links.get(name) === link) this.links.delete(name);
      }, this.graceMs);
      link.grace.unref?.();
    });
  }

  async _reply(req, res) {
    const { name } = this._machineOf(req);
    const body = await this._body(req, this.maxBodyBytes, 5 * 60 * 1000);
    const link = this.links.get(name);
    if (!link || link.instance !== body.instance) throw new HttpProblem(409, 'Not connected.');
    link.heard = Date.now();
    // Only ever its own calls: the ids of the others are not in this list.
    const waiting = typeof body.id === 'string' ? link.pending.get(body.id) : undefined;
    if (waiting) {
      link.pending.delete(body.id);
      if (body.lost) waiting.reject(new Error(`${name} lost its connection and never received this call. It did not run.`));
      else waiting.resolve(contentOf(body.result));
    }
    this._json(res, 200, {});
  }

  _body(req, max, ms) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      const timer = setTimeout(() => req.destroy(), ms);
      req.on('data', (c) => {
        size += c.length;
        if (size > max) { req.pause(); reject(new HttpProblem(413, 'Too large.')); return; }
        chunks.push(c);
      });
      req.on('error', reject);
      req.on('close', () => { clearTimeout(timer); reject(new HttpProblem(400, 'Cut short.')); });
      req.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
          resolve(value);
        } catch {
          reject(new HttpProblem(400, 'The body must be a JSON object.'));
        }
      });
    });
  }

  _json(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
    res.end(text);
  }
}

/** What a machine sent back, reduced to what a tool may return. */
function contentOf(result) {
  const content = [];
  for (const c of Array.isArray(result?.content) ? result.content : []) {
    if (c?.type === 'text' && typeof c.text === 'string') content.push({ type: 'text', text: c.text });
    if (c?.type === 'image' && typeof c.data === 'string' && typeof c.mimeType === 'string') content.push({ type: 'image', data: c.data, mimeType: c.mimeType });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return { content, ...(result?.isError ? { isError: true } : {}) };
}

// ------------------------------------------------------- the server in front

const MACHINE = { type: 'string', description: 'Name of the machine to run on (see "machines"). May be left out when there is only one.' };

const MACHINES_TOOL = {
  name: 'machines',
  description:
    'List the machines of this hub: name, whether it is online, system, working folder and what you may do on it. ' +
    'Call it before the first other tool, and pass the name as "machine" from then on.',
  inputSchema: { type: 'object', properties: {} },
};

const withMachine = (tool) => ({
  ...tool,
  inputSchema: { ...tool.inputSchema, properties: { machine: MACHINE, ...tool.inputSchema.properties } },
});

/** The hub as one caller sees it. The same shape as a ToolView. */
class HubView {
  constructor(hub, principal) {
    this.hub = hub;
    this.principal = principal;
    this.levels = principal.levels;
    this.tools = [MACHINES_TOOL, ...filterTools(hub.tools, this.levels).map(withMachine)];
  }

  /** The machines this caller may use. */
  machines() {
    return this.hub.machines.list().filter((m) => mayUse(this.principal.machines, m.name));
  }

  /** Never a guess: a command on the wrong computer is worse than an error. */
  pick(asked) {
    const mine = this.machines();
    const names = () => mine.map((m) => `${m.name} (${m.online ? 'online' : 'offline'}${m.platform ? `, ${m.platform}` : ''})`).join(', ') || 'none yet';
    if (asked === undefined || asked === null || asked === '') {
      if (mine.length === 1) return mine[0].name;
      throw new Error(`Say on which machine, with "machine". There are: ${names()}.`);
    }
    const found = mine.find((m) => m.name.toLowerCase() === String(asked).toLowerCase());
    if (!found) throw new Error(`There is no machine called ${JSON.stringify(String(asked).slice(0, 64))} that you may use. There are: ${names()}.`);
    return found.name;
  }

  describe() {
    const mine = this.machines();
    if (!mine.length) return 'No machine has joined this hub yet, or none that you may use. Its owner adds one in the panel, or with "terminalmcp hub invite".';
    const has = new Set(this.levels);
    return mine
      .map((m) => {
        const may = m.levels ? LEVELS.filter((l) => has.has(l) && m.levels.includes(l)) : null;
        return m.online
          ? `${m.name}  online  ${m.platform}  in ${m.cwd}  you may: ${may.join(', ') || 'nothing'}${m.busy ? `  (${m.busy} call(s) running)` : ''}`
          : `${m.name}  OFFLINE${m.lastSeenAt ? `, last seen ${ago(m.lastSeenAt)}` : ''}${m.platform ? `  ${m.platform}` : ''}`;
      })
      .join('\n');
  }

  async call(name, given) {
    const own = name === MACHINES_TOOL.name;
    if (!own && !this.hub.schemas.has(name)) return null;
    const { machine: asked, ...args } = given && typeof given === 'object' && !Array.isArray(given) ? given : {};
    const startedAt = Date.now();
    // The variables are on the machine, so whether one is secret is not known
    // here. Then all of them count as secret.
    const logged = redact(args, () => name === 'vars' || name === 'tool_bulk');
    let where = null;
    const record = (fields) => this.hub.local.audit({ tool: name, ...(where ? { machine: where } : {}), ...fields, ms: Date.now() - startedAt, args: logged }, this.principal);

    try {
      const reply = await this.hub.monitor.follow({ who: this.principal, tool: name, describe: () => logged }, async () => {
        if (own) return { content: [{ type: 'text', text: this.describe() }] };
        assertAllowed(this.levels, name, args);
        where = this.pick(asked);
        currentCall().shown.machine = where;
        const { id, user, client, levels } = this.principal;
        const out = await this.hub.machines.call(where, { tool: name, args: oneMachine(args, where), who: { id, user, client, levels } });
        if (!out.isError) return out;
        // So that it counts as what it was, here as well.
        const text = String(out.content[0]?.text ?? '');
        const failure = text.startsWith('Policy: ') ? new PolicyError(text.slice(8)) : new Error(text.replace(/^Error: /, ''));
        throw Object.assign(failure, { reply: out });
      });
      record({ ok: true });
      return reply;
    } catch (err) {
      record({ ok: false, error: String(err.message).slice(0, 500) });
      if (err.reply) return err.reply;
      return { content: [{ type: 'text', text: `${err instanceof PolicyError ? 'Policy' : 'Error'}: ${err.message}` }], isError: true };
    }
  }
}

/** A bulk run goes to one machine as a whole. A step that names another would silently run on this one. */
function oneMachine(args, where) {
  if (!Array.isArray(args.steps)) return args;
  return {
    ...args,
    steps: args.steps.map((step, i) => {
      if (!step || typeof step !== 'object') return step;
      const { machine, ...rest } = step;
      const { machine: inner, ...stepArgs } = rest.args && typeof rest.args === 'object' ? rest.args : {};
      for (const other of [machine, inner]) {
        if (other !== undefined && String(other).toLowerCase() !== where.toLowerCase()) {
          throw new Error(`steps[${i}] is for ${JSON.stringify(other)}, but a bulk run happens on one machine (${where}). Make a call for each.`);
        }
      }
      return rest.args && typeof rest.args === 'object' ? { ...rest, args: stepArgs } : rest;
    }),
  };
}

export class HubServer extends Server {
  constructor(cfg, plugins, { store, log }) {
    super(cfg, plugins);
    this.schemas = new Map(this.tools.map((t) => [t.name, t.inputSchema]));
    this.instructions = INSTRUCTIONS + this.instructions;
    this.machines = new Machines({
      store, log, maxBodyBytes: cfg.http.maxBodyBytes,
      note: (machine, summary) => this.monitor.note({ user: '', client: machine, tool: null, summary, ok: true }),
    });
  }

  viewFor(principal) {
    // There is no local user here, and nothing for one to use.
    if (!principal) throw new PolicyError('A hub only answers people who have signed in.');
    return new HubView(this, principal);
  }

  stopEverything(options) {
    this.machines.cancelAll(options?.before);
    return super.stopEverything(options);
  }
}

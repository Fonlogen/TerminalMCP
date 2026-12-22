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
//   POST /machines/connect   the stream: welcome, call, cancel, halt, ping, removed…
//   POST /machines/reply     a result, or a sign of life. Which one is said in
//                            headers, so that nobody has to read it to find out
//   POST /machines/leave
//
// The machine has the last word. It says when it connects what it lets a hub
// do at most, and applies that itself.

import { randomUUID } from 'node:crypto';
import { LEVELS, assertAllowed, filterTools, levelsOn } from '../access.js';
import { asWritten, oneLine } from '../approvals.js';
import { KINDS } from '../danger.js';
import { sha256 } from '../auth/store.js';
import { blockedMessage, lastBlock } from '../block.js';
import { PolicyError } from '../policy.js';
import { STOPPED_MESSAGE, currentCall } from '../running.js';
import { Server } from '../server.js';
import { redact } from '../view.js';

export const HUB_PORT = 8790;
/** Raised when the two sides would misunderstand each other. */
export const HUB_PROTOCOL = 3;

const PING_MS = 20 * 1000;
const SILENCE_MS = 60 * 1000;
/** How long a call waits for a machine that has dropped off to come back. */
const GRACE_MS = 30 * 1000;
const JOIN_BODY = 16 * 1024;
/** What a question may come to, how many of them one call may have, and how long one request waits. */
const ASK_BODY = 1024 * 1024;
const MAX_ASKS = 200;
const ASKS_AT_ONCE = 8;
const ASK_MS = 20000;
/** On one machine at a time. The machine holds on to a hub that sends more for a bad one. */
export const MAX_CALLS = 64;
/** Connecting is cheap for a machine and not for a hub: so many at once, then one in a while. */
const CONNECT_BURST = 12;
const CONNECT_EVERY_MS = 2000;

const INSTRUCTIONS =
  'This is a hub for several machines. Every tool takes "machine": the name of the one to run on. ' +
  'Call "machines" first to see which there are, whether they are online and what they run. Files, ' +
  'variables and jobs belong to one machine; nothing is shared between them. What is in quotes in that ' +
  'list is what a machine says about itself. ';

/** Somebody else's words, on one line and without anything a terminal acts on. */
export const clean = (value, max = 100) => String(value ?? '').slice(0, max * 4).replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim().slice(0, max);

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
  constructor({ store, log = () => {}, note = () => {}, approvals = null, maxBodyBytes = 32 * 1024 * 1024, graceMs = GRACE_MS, pingMs = PING_MS }) {
    this.store = store;
    this.log = log;
    this.note = note;
    this.approvals = approvals;
    this.maxBodyBytes = maxBodyBytes;
    this.graceMs = graceMs;
    // By name; but what a connection belongs to is the token it came with. The
    // name may be another machine's by tomorrow.
    this.links = new Map();
    this.connects = new Map();
    // Whom the log has last been told about, so that a bad line is not a book.
    this.told = new Map();
    this.checked = null;
    this.timers = [
      setInterval(() => this._ping(), pingMs),
      // "terminalmcp hub remove" is another process.
      setInterval(() => this._forgetRemoved(), 1000),
    ];
    for (const t of this.timers) t.unref();
  }

  /** Every machine that has joined, connected or not. */
  list() {
    this._forgetRemoved();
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

  /**
   * Run a tool on a machine. Resolves to { out, logged }: MCP content, and for
   * a failure what may be written down about it.
   */
  call(name, { tool, args, who, rules = null }) {
    this._forgetRemoved();
    const link = this.links.get(name);
    if (!link?.stream) {
      const seen = this.store.state().machines.find((m) => m.name === name)?.lastSeenAt;
      return Promise.reject(new Error(`${name} is offline${seen ? ` (last seen ${ago(seen)})` : ''}.`));
    }
    if (link.pending.size >= MAX_CALLS) return Promise.reject(new Error(`${name} has ${MAX_CALLS} calls running already. Wait for some of them.`));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const call = currentCall();
      link.pending.set(id, { resolve, reject, since: Date.now(), call, rules, tool, asks: new Map() });
      if (call) {
        call.abort = () => this._cancel(link, id, new PolicyError(STOPPED_MESSAGE));
        call.hangUp = () => { if (link.pending.has(id)) this._send(link, { type: 'gone', id }); };
      }
      if (this._send(link, { type: 'call', id, tool, args, who, ...(rules ? { rules } : {}) })) return;
      this._take(link, id);
      reject(new Error(`${name} does not keep up with what it is sent. The call did not run.`));
    });
  }

  /** Take a call off the list, and with it whatever its owner is still being asked because of it. */
  _take(link, id) {
    const waiting = link.pending.get(id);
    link.pending.delete(id);
    for (const ask of waiting?.asks.values() ?? []) ask.signal.over ??= 'ended';
    return waiting;
  }

  _cancel(link, id, why) {
    const waiting = this._take(link, id);
    if (!waiting) return;
    waiting.arriving?.destroy();
    this._send(link, { type: 'cancel', id });
    waiting.reject(why);
  }

  cancelAll(why, before = Infinity) {
    for (const link of this.links.values()) {
      for (const [id, waiting] of [...link.pending]) if (waiting.since <= before) this._cancel(link, id, why);
    }
  }

  /**
   * The stop button: everything this hub has started on the machines, also what
   * nobody is waiting for. Those that are away hear of it when they are back.
   */
  halt(at) {
    this.cancelAll(new PolicyError(blockedMessage()), at);
    // How long ago and not when: every machine has a clock of its own.
    for (const link of this.links.values()) this._send(link, { type: 'halt', age: Math.max(0, Date.now() - at) });
  }

  /** False when it did not go out. */
  _send(link, message) {
    const { stream } = link;
    if (!stream) return false;
    // It has stopped reading. What is not taken stays in this process.
    if (stream.writableLength > this.maxBodyBytes) { stream.destroy(); return false; }
    stream.write(`data: ${JSON.stringify(message)}\n\n`);
    return true;
  }

  _failAll(link, why) {
    for (const id of [...link.pending.keys()]) this._take(link, id).reject(new Error(why));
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
    this._forgetRemoved();
    return true;
  }

  /**
   * Let go of whoever is not in the file any more. Asked before anything is
   * sent or accepted: a machine that was taken out must not get what is meant
   * for the next one of its name.
   */
  _forgetRemoved() {
    let machines;
    // Unreadable for a moment: then nothing has been decided.
    try { ({ machines } = this.store.state()); } catch { return; }
    if (machines === this.checked) return;
    this.checked = machines;
    const hashes = new Set(machines.map((m) => m.hash));
    for (const link of [...this.links.values()]) if (!hashes.has(link.hash)) this._dismiss(link, 'removed', `${link.name} was removed from the hub.`);
    for (const [hash, { name }] of this.told) if (!hashes.has(hash)) { this.told.delete(hash); this.log(`${name} was removed`); }
    for (const hash of this.connects.keys()) if (!hashes.has(hash)) this.connects.delete(hash);
  }

  /** Say that a machine came or went — once, however often its line drops. */
  _tell(link, online) {
    if (Boolean(this.told.get(link.hash)?.online) === online) return;
    this.told.set(link.hash, { name: link.name, online });
    this.log(online ? `${link.name} is connected (${link.info.platform})` : `${link.name} is no longer connected`);
    this.note(link.name, online ? 'connected' : 'disconnected');
  }

  /** Whether this machine may connect again already. */
  _mayConnect(hash) {
    const now = Date.now();
    const c = this.connects.get(hash) ?? { left: CONNECT_BURST, at: now };
    c.left = Math.min(CONNECT_BURST, c.left + (now - c.at) / CONNECT_EVERY_MS);
    c.at = now;
    this.connects.set(hash, c);
    if (c.left < 1) return false;
    c.left--;
    return true;
  }

  close() {
    for (const t of this.timers) clearInterval(t);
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
      else if (path === '/machines/ask') await this._ask(req, res);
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
    this._forgetRemoved();
    return machine;
  }

  async _join(req, res) {
    const body = await this._body(req, JOIN_BODY, 10000);
    if (body.protocol !== HUB_PROTOCOL) throw new HttpProblem(400, 'The hub and this machine run versions of TerminalMCP that do not understand each other. Update the older one.');
    const joined = this.store.redeemInvite(String(body.code ?? ''), { name: clean(body.name, 64), platform: clean(body.platform, 60) });
    if (!joined) throw new HttpProblem(403, 'That code is wrong, was already used, or has expired. Ask the hub for a new one.');
    this.log(`${joined.name} has joined`);
    this.note(joined.name, 'joined the hub');
    this._json(res, 200, joined);
  }

  async _connect(req, res) {
    if (!this._mayConnect(this._machineOf(req).hash)) throw new HttpProblem(429, 'Too many connections in a short time.');
    const body = await this._body(req, JOIN_BODY, 10000);
    const { name, hash } = this._machineOf(req);
    if (body.protocol !== HUB_PROTOCOL) throw new HttpProblem(400, 'The hub and this machine run versions of TerminalMCP that do not understand each other. Update the older one.');
    const instance = clean(body.instance, 64);
    if (!instance) throw new HttpProblem(400, 'Which one is this?');

    let link = this.links.get(name);
    if (link && link.instance !== instance) {
      // Also when the line of the other has just dropped: it gets its time to
      // come back.
      if (body.ifFree) throw new HttpProblem(409, 'Another TerminalMCP of this machine is connected.');
      this._dismiss(link, 'replaced', `TerminalMCP on ${name} was started again in the meantime. Whether the call finished is not known.`);
      link = null;
    }
    if (!link) {
      link = { name, hash, instance, pending: new Map(), stream: null, grace: null, arriving: 0 };
      this.links.set(name, link);
    }
    clearTimeout(link.grace);
    link.stream?.end();
    link.info = {
      version: clean(body.version, 20),
      platform: clean(body.platform, 60),
      cwd: clean(body.cwd, 200),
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
    const stopped = lastBlock();
    this._send(link, { type: 'welcome', name, pending: [...link.pending.keys()], ...(stopped ? { halt: Math.max(0, Date.now() - stopped) } : {}) });
    this.store.updateState((s) => { for (const m of s.machines) if (m.hash === hash) Object.assign(m, { lastSeenAt: Date.now(), platform: link.info.platform }); });
    this._tell(link, true);

    res.on('close', () => {
      if (link.stream !== res) return;
      link.stream = null;
      try {
        this.store.updateState((s) => { for (const m of s.machines) if (m.hash === hash) m.lastSeenAt = Date.now(); });
      } catch (err) { this.log(`${name}: ${err.message}`); }
      link.grace = setTimeout(() => {
        this._tell(link, false);
        this._failAll(link, `${name} lost its connection while this was running. It may or may not have finished: check before repeating it.`);
        if (this.links.get(name) === link) this.links.delete(name);
      }, this.graceMs);
      link.grace.unref?.();
    });
  }

  async _reply(req, res) {
    const { name, hash } = this._machineOf(req);
    const link = this.links.get(name);
    if (!link || link.hash !== hash || link.instance !== req.headers['x-terminalmcp-instance']) throw new HttpProblem(409, 'Not connected.');
    link.heard = Date.now();
    const id = req.headers['x-terminalmcp-call'];
    if (id === undefined) { this._json(res, 200, {}); return; }

    // Only ever its own calls: the ids of the others are not in this list.
    const waiting = link.pending.get(id);
    if (!waiting) throw new HttpProblem(404, 'Nobody is waiting for that.');
    // It counts before it is here. Without a length it counts as the most.
    const length = Number(req.headers['content-length'] ?? NaN);
    const size = Number.isFinite(length) ? length : this.maxBodyBytes;
    if (size > this.maxBodyBytes) throw new HttpProblem(413, 'Too large.');
    // Sent again because the line dropped halfway: the first will not end.
    waiting.arriving?.destroy();
    if (link.arriving && link.arriving + size > this.maxBodyBytes * 2) throw new HttpProblem(429, 'One at a time.');
    waiting.arriving = req;
    link.arriving += size;
    let body;
    try {
      body = await this._body(req, this.maxBodyBytes, 5 * 60 * 1000);
    } finally {
      link.arriving -= size;
      if (waiting.arriving === req) waiting.arriving = null;
    }
    // Stopped, or taken out of the hub, while this was on its way.
    this._machineOf(req);
    if (link.pending.get(id) !== waiting) throw new HttpProblem(404, 'Nobody is waiting for that.');
    this._take(link, id);
    if (body.lost) waiting.reject(new Error(`${name} lost its connection and never received this call. It did not run.`));
    else waiting.resolve({ out: contentOf(body.result), logged: typeof body.logged === 'string' ? clean(body.logged, 500) : null });
    this._json(res, 200, {});
  }

  /**
   * A machine has found something in a call of this hub that its owner wants to
   * be asked about. Only there it is known what will run: the variables are on
   * the machine, and so are the shells and the folders. It asks again until
   * there is an answer, since no request may stay open for as long as that takes.
   */
  async _ask(req, res) {
    const { name, hash } = this._machineOf(req);
    const link = this.links.get(name);
    if (!link || link.hash !== hash || link.instance !== req.headers['x-terminalmcp-instance']) throw new HttpProblem(409, 'Not connected.');
    link.heard = Date.now();
    const id = req.headers['x-terminalmcp-call'];
    const waiting = link.pending.get(id);
    if (!waiting?.rules) throw new HttpProblem(404, 'Nobody is waiting for that.');
    // It counts before it is here, as an answer does.
    const length = Number(req.headers['content-length'] ?? NaN);
    const size = Number.isFinite(length) ? length : ASK_BODY;
    if (size > ASK_BODY) throw new HttpProblem(413, 'Too large.');
    if (waiting.asking >= ASKS_AT_ONCE || link.arriving + size > this.maxBodyBytes * 2) throw new HttpProblem(429, 'One at a time.');
    waiting.asking = (waiting.asking ?? 0) + 1;
    link.arriving += size;
    let body;
    try {
      body = await this._body(req, ASK_BODY, 60000);
    } finally {
      link.arriving -= size;
      waiting.asking--;
    }
    // It may be over by now.
    this._machineOf(req);
    if (link.pending.get(id) !== waiting) throw new HttpProblem(404, 'Nobody is waiting for that.');

    const n = String(body.n ?? '').slice(0, 64);
    let ask = waiting.asks.get(n);
    if (!ask) {
      if (waiting.asks.size >= MAX_ASKS) throw new HttpProblem(429, 'Too many questions in one call.');
      const question = questionOf(body, waiting.tool);
      if (!question) throw new HttpProblem(400, 'That is not a question.');
      const signal = { over: null };
      const no = (err) => {
        if (!(err instanceof PolicyError)) this.log(`${name}: ${err.stack || err.message}`);
        return { no: err instanceof PolicyError ? err.message : 'The hub could not ask its owner.', refused: err.refused === true };
      };
      ask = { signal, no };
      // Whose call it is, is known here; what the machine says does not matter.
      ask.answer = this.approvals.decide(question, { call: waiting.call, machine: name, signal }).then((yes) => { ask.yes = yes; return { ready: true }; }, no);
      waiting.asks.set(n, ask);
    }
    // On the machine somebody else had to agree and has not, or it was stopped.
    if (body.over) { ask.signal.over ??= body.over === 'refused' ? 'refused' : 'left'; this._json(res, 200, {}); return; }
    const answer = await Promise.race([ask.answer, new Promise((r) => { setTimeout(r, ASK_MS, null).unref(); })]);
    if (!answer?.ready || !body.take) { this._json(res, 200, answer ?? { waiting: true }); return; }
    // Now it is used. Asked twice, because the line dropped, it is once.
    if (link.pending.get(id) !== waiting) throw new HttpProblem(404, 'Nobody is waiting for that.');
    if (!ask.taken) {
      try { ask.yes?.take(); ask.taken = { ok: true }; } catch (err) { ask.taken = ask.no(err); }
    }
    this._json(res, 200, ask.taken);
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

/** A question as a machine has put it, reduced to what one consists of. */
function questionOf(body, tool) {
  if (!Array.isArray(body.commands) || !body.commands.length || body.commands.length > 1000 || !Array.isArray(body.ids) || body.ids.length !== body.commands.length) return null;
  const text = (v, how) => (typeof v === 'string' && v ? how(v) : null);
  const kinds = Object.keys(KINDS).filter((k) => Array.isArray(body.kinds) && body.kinds.includes(k));
  const commands = body.commands.map((c) => ({
    text: text(c?.text, asWritten) ?? '',
    why: (Array.isArray(c?.why) ? c.why : []).slice(0, 20).map((w) => clean(w, 200)),
    times: Number.isInteger(c?.times) && c.times > 0 ? c.times : 1,
    cwd: text(c?.cwd, oneLine),
    shell: text(c?.shell, oneLine),
    env: text(c?.env, asWritten),
    uses: text(c?.uses, asWritten),
    input: text(c?.input, asWritten),
    ...(c?.inputIs === 'With' ? { inputIs: 'With' } : {}),
    into: text(c?.into, oneLine),
  }));
  if (!commands.every((c) => c.why.length)) return null;
  return { ids: body.ids.map((x) => clean(x, 100)), kinds, own: body.own === true || !kinds.length, commands, tool };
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
    // Together, for the list of tools. On one machine it can be less.
    this.levels = principal.levels;
    this.tools = [MACHINES_TOOL, ...filterTools(hub.tools, this.levels).map(withMachine)];
  }

  /** What this caller may do there, as far as the hub is concerned. */
  on(name) {
    return levelsOn(this.principal.rights ?? [], name);
  }

  /** The machines this caller may use. */
  machines() {
    return this.hub.machines.list().filter((m) => this.on(m.name).length);
  }

  /** Never a guess: a command on the wrong computer is worse than an error. */
  pick(asked) {
    const mine = this.machines();
    const names = () => mine.map((m) => `${m.name} (${m.online ? 'online' : 'offline'}${m.platform ? `, ${JSON.stringify(m.platform)}` : ''})`).join(', ') || 'none yet';
    if (asked === undefined || asked === null || asked === '') {
      if (mine.length === 1) return mine[0].name;
      throw new Error(`Say on which machine, with "machine". There are: ${names()}.`);
    }
    const found = typeof asked === 'string' && mine.find((m) => m.name.toLowerCase() === asked.toLowerCase());
    if (!found) throw new Error(`There is no machine called ${clean(JSON.stringify(asked), 70)} that you may use. There are: ${names()}.`);
    return found.name;
  }

  describe() {
    const mine = this.machines();
    if (!mine.length) return 'No machine has joined this hub yet, or none that you may use. Its owner adds one in the panel, or with "terminalmcp hub invite".';
    return mine
      .map((m) => {
        const may = m.levels ? this.on(m.name).filter((l) => m.levels.includes(l)) : null;
        return m.online
          // In quotes: these two are what the machine says about itself.
          ? `${m.name}  online  ${JSON.stringify(m.platform)}  in ${JSON.stringify(m.cwd)}  you may: ${may.join(', ') || 'nothing'}${m.busy ? `  (${m.busy} call(s) running)` : ''}`
          : `${m.name}  OFFLINE${m.lastSeenAt ? `, last seen ${ago(m.lastSeenAt)}` : ''}${m.platform ? `  ${JSON.stringify(m.platform)}` : ''}`;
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
        const levels = this.on(where);
        assertAllowed(levels, name, args);
        const { id, user, client } = this.principal;
        const { out, logged: told } = await this.hub.machines.call(where, { tool: name, args: oneMachine(args, where), who: { id, user, client, levels }, rules: this.hub.approvals.rules() });
        if (!out.isError) return out;
        // So that it counts as what it was, here as well.
        const text = String(out.content[0]?.text ?? '');
        const failure = text.startsWith('Policy: ') ? new PolicyError(text.slice(8)) : new Error(text.replace(/^Error: /, ''));
        // An error can quote a secret, and only the machine knows which those are.
        throw Object.assign(failure, { reply: out, logged: told ?? 'failed (the machine did not say more)' });
      });
      record({ ok: true });
      return reply;
    } catch (err) {
      record({ ok: false, error: String(err.logged ?? err.message).slice(0, 500) });
      if (err.reply) return err.reply;
      return { content: [{ type: 'text', text: `${err instanceof PolicyError ? 'Policy' : 'Error'}: ${err.message}` }], isError: true };
    }
  }
}

/**
 * A bulk run goes to one machine as a whole. A step that names another, at any
 * depth, would silently run on this one.
 */
function oneMachine(args, where, path = '') {
  if (!args || typeof args !== 'object' || !Array.isArray(args.steps)) return args;
  const strip = (value, at) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const { machine: other, ...rest } = value;
    if (other !== undefined && String(other).toLowerCase() !== where.toLowerCase()) {
      throw new Error(`${at} is for ${JSON.stringify(other)}, but a bulk run happens on one machine (${where}). Make a call for each.`);
    }
    return rest;
  };
  return {
    ...args,
    steps: args.steps.map((given, i) => {
      const at = `${path}steps[${i}]`;
      const step = strip(given, at);
      return step?.args ? { ...step, args: oneMachine(strip(step.args, at), where, `${at}.`) } : step;
    }),
  };
}

export class HubServer extends Server {
  constructor(cfg, plugins, { store, log }) {
    // No variables are kept here, so there is no file for them either: it would
    // be the one of the server next door.
    super({ ...cfg, varsFile: null, undo: { enabled: false } }, plugins);
    this.schemas = new Map(this.tools.map((t) => [t.name, t.inputSchema]));
    this.instructions = INSTRUCTIONS + this.instructions;
    this.machines = new Machines({
      store, log, maxBodyBytes: cfg.http.maxBodyBytes, approvals: this.approvals,
      note: (machine, summary) => this.monitor.note({ user: '', client: machine, tool: null, summary, ok: true }),
    });
  }

  viewFor(principal) {
    // There is no local user here, and nothing for one to use.
    if (!principal) throw new PolicyError('A hub only answers people who have signed in.');
    return new HubView(this, principal);
  }

  stopEverything({ leftover = false, before = Date.now() } = {}) {
    if (leftover) this.machines.halt(before);
    else this.machines.cancelAll(new Error('The hub is shutting down.'));
    return super.stopEverything({ leftover, before });
  }
}

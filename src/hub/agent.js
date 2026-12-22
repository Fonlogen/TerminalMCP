// This machine's side of a hub: it connects outwards, waits for calls, and
// answers them. Nothing here listens, so there is no port to open and nothing
// for a firewall to let in.
//
// Whoever runs the hub decides who may call — but not how far that goes. The
// owner of this machine said so when it joined, and that is applied here, by
// the same code that restricts any other client: a hub that was taken over is
// one more caller with those permissions.

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, release, type } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { LEVELS, expandLevels, grantableFolders, intersectLevels, normaliseLevels } from '../access.js';
import { parsePublicUrl } from '../auth/store.js';
import { viaHub } from '../server.js';
import { Allowed, judge, present, topOf } from '../approvals.js';
import { PolicyError } from '../policy.js';
import { expectCall, hangUp, haltReason } from '../running.js';
import { HUB_PROTOCOL, MAX_CALLS, clean } from './server.js';

/** The hub says something every 20 seconds. After this long it is not there. */
const SILENCE_MS = 65 * 1000;
/** How long the hub may take to answer at all. A dead network says nothing. */
const ANSWER_MS = 10 * 1000;
const RETRY_MAX_MS = 60 * 1000;
/** The hub keeps a call for half a minute after the line drops, so be quick at first. */
const EAGER_MS = 60 * 1000;
const RETRY_EAGER_MS = 4000;
/** How often to look whether "terminalmcp leave" or "join" was run. */
const LOOK_MS = 500;
const POST_TIMEOUT_MS = 2 * 60 * 1000;
/** More than any call can be: what a hub accepts from a client is 32 MB. */
const MESSAGE_MAX = 64 * 1024 * 1024;
/** Of all calls that are running, together. */
const CALLS_MAX_BYTES = 128 * 1024 * 1024;

const linkFile = (home) => join(home, 'joined.json');
const platform = () => `${{ win32: 'Windows', darwin: 'macOS' }[process.platform] ?? type()} ${release()}`;

/** The hub this machine has joined, or null. */
export function readLink(home) {
  let raw;
  try {
    raw = readFileSync(linkFile(home), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  const link = JSON.parse(raw);
  if (typeof link?.url !== 'string' || typeof link.token !== 'string' || !Array.isArray(link.levels)) throw new Error(`${linkFile(home)} is damaged. Run "terminalmcp leave" and join again.`);
  return { ...link, levels: normaliseLevels(link.levels), folders: Array.isArray(link.folders) ? link.folders : [] };
}

const send = (link, path, body, signal, headers = {}) => fetch(`${link.url}/machines/${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(link.token ? { Authorization: `Bearer ${link.token}` } : {}), ...headers },
  body: JSON.stringify(body),
  // Its token goes to the hub it joined, not to wherever that points.
  redirect: 'error',
  signal,
});

/**
 * Something to wait with that can be told to stop waiting.
 *
 * An AbortController is not enough. It ends the request, but whoever waits for
 * the answer only hears of it through fetch() — and that can be lost: when
 * memory has been collected in the meantime, a pending read is never told; on
 * Node 18 a request whose connection is cut may never end at all. An agent
 * would then sit on a dead line for good. So the waiting is ended here, and the
 * request besides.
 */
function patience() {
  const controller = new AbortController();
  let over = null;
  let reject = null;
  return {
    signal: controller.signal,
    wait: (promise) => new Promise((resolve, fail) => {
      if (over) { promise.catch(() => {}); fail(over); return; }
      reject = fail;
      promise.then(resolve, fail);
    }),
    end(why) {
      over ??= new Error(why);
      reject?.(over);
      controller.abort();
    },
  };
}

/** Ask, and have the whole answer. */
async function post(link, path, body, { timeout = 20000, headers } = {}) {
  const line = patience();
  // An ordinary timer, which also keeps the program alive until there is an
  // answer or none is coming.
  const timer = setTimeout(() => line.end('it did not answer in time'), timeout);
  try {
    const res = await line.wait(send(link, path, body, line.signal, headers));
    const text = await line.wait(res.text());
    let data = null;
    try { data = JSON.parse(text); } catch { /* not a hub, perhaps */ }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

const reasonOf = ({ status, data }) => (typeof data?.error === 'string' ? clean(data.error, 300) : `it answered ${status}. Is there a TerminalMCP hub at that address?`);
const whyNot = (err) => err.cause?.code ?? err.cause?.message ?? err.message;

/** Join a hub with a code from its owner. Returns what was stored. */
export async function joinHub({ home, url, code, name, levels = LEVELS, folders = [] }) {
  const before = readLink(home);
  if (before) throw new Error(`This machine has already joined ${before.url}, as "${before.name}". Run "terminalmcp leave" first.`);
  let origin;
  try {
    origin = parsePublicUrl(url);
  } catch (err) {
    throw new Error(err.message.replace('public address', 'address of the hub'));
  }
  if (!origin) throw new Error('Which hub? terminalmcp join https://hub.example.com <code>');
  let res;
  try {
    res = await post({ url: origin }, 'join', { protocol: HUB_PROTOCOL, code, name: name ?? hostname().split('.')[0], platform: platform() });
  } catch (err) {
    throw new Error(`${origin} could not be reached: ${whyNot(err)}`);
  }
  if (!res.ok) throw new Error(`The hub said no: ${reasonOf(res)}`);
  const joined = res.data;
  if (typeof joined?.token !== 'string' || typeof joined.name !== 'string') throw new Error(`${origin} did not answer like a TerminalMCP hub.`);
  const link = { url: origin, name: clean(joined.name, 64), token: joined.token, levels: normaliseLevels(levels), folders };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(linkFile(home), `${JSON.stringify(link, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(linkFile(home), 0o600); } catch { /* Windows */ }
  return link;
}

/** Leave it. `told` is whether the hub knows: this side is done either way. */
export async function leaveHub(home) {
  let link = null;
  try { link = readLink(home); } catch { /* damaged: all the more reason */ }
  // First of all here: whatever becomes of the rest, this machine is out.
  rmSync(linkFile(home), { force: true });
  let told = false;
  if (link) {
    try { told = (await post(link, 'leave', {}, { timeout: 8000 })).ok; } catch { /* not there */ }
  }
  return link && { ...link, told };
}

/**
 * The owner of a hub, as somebody to be asked. What is dangerous is found here,
 * where it is known what will run; the hub has it decided.
 */
class HubAsks {
  constructor({ agent, link, id, rules }) {
    this.agent = agent;
    this.link = link;
    this.id = id;
    const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    this.rules = { kinds: list(rules.kinds), ask: list(rules.ask), allow: list(rules.allow) };
    this.home = agent.home;
    this.allowed = new Allowed(agent.home);
    this.asked = 0;
  }

  isOn() { return true; }

  /** Like Approvals.ask(), with the owner of the hub. */
  async ask(things, { call, scrub, ahead = false, signal }) {
    const from = this.agent.server.cfg.cwd;
    const top = topOf(call);
    const found = judge(things, this.rules, { home: this.home, from });
    const dangers = ahead ? found : this.allowed.spend(top, found);
    if (!dangers.length) return null;
    const n = `${++this.asked}`;
    await this._until(n, {
      ids: dangers.map((d) => `${d.id} ${d.times}`), kinds: [...new Set(dangers.flatMap((d) => d.kinds))], own: dangers.some((d) => d.own), commands: present(dangers, { scrub, from }),
    }, 'ready', call, signal);
    return {
      take: async () => {
        await this._until(n, { take: true }, 'ok', call);
        this.allowed.add(top, dangers, ahead ? 0 : 1);
      },
    };
  }

  /** Say `body` until the hub answers with `wanted`. Throws when that is not coming. */
  async _until(n, body, wanted, call, signal) {
    let say = { n, ...body };
    let failures = 0;
    /** Not wanted any more, here: whoever is asked there should know. */
    const leave = (over, message) => {
      post(this.link, 'ask', { n, over }, { timeout: 10000, headers: this.agent._headers(this.id) }).catch(() => {});
      throw new PolicyError(message);
    };
    for (;;) {
      const request = post(this.link, 'ask', say, { timeout: 45000, headers: this.agent._headers(this.id) }).catch(() => null);
      let res;
      // The request can take long, and the stop button must not.
      for (let done = false; !done;) {
        const halted = haltReason(call);
        if (halted) leave('refused', halted);
        if (signal?.over) leave(signal.over, 'This is over.');
        [done, res] = await Promise.race([request.then((r) => [true, r]), new Promise((r) => { setTimeout(r, 200, [false]); })]);
      }
      if (res?.ok && res.data?.[wanted] === true) return;
      if (res?.ok && typeof res.data?.no === 'string') throw Object.assign(new PolicyError(clean(res.data.no, 2000)), { refused: res.data.refused === true });
      // It has the rest of it already.
      if (res?.ok && res.data?.waiting) { say = { n }; failures = 0; continue; }
      if (res?.status === 413) throw new PolicyError('The owner of the hub has to approve this, and it is too large to be shown to them. Make it smaller. Nothing was run.');
      if ([400, 404, 409].includes(res?.status) || ++failures > 20) throw new PolicyError('The owner of the hub has to approve this, and could not be asked. Nothing was run.');
      await new Promise((r) => { setTimeout(r, 1000); });
    }
  }
}

export class Agent {
  constructor({
    server, home, version, log = () => {}, silenceMs = SILENCE_MS, retryMaxMs = RETRY_MAX_MS, lookMs = LOOK_MS,
  }) {
    this.server = server;
    this.home = home;
    this.version = version;
    this.log = log;
    this.silenceMs = silenceMs;
    this.retryMaxMs = retryMaxMs;
    this.lookMs = lookMs;
    // Which run of the program this is. The hub tells a dropped line from a
    // restart by it.
    this.instance = randomBytes(12).toString('hex');
    this.running = new Map();
    // Answers that could not be delivered yet.
    this.outbox = new Map();
    this.state = 'off';
    this.detail = null;
    this.link = null;
    this.mark = JSON.stringify(null);
    this.stopped = false;
    this.failures = 0;
    this.lostAt = null;
  }

  /** For the panel. */
  status() {
    return this.link ? { url: this.link.url, name: this.link.name, levels: this.link.levels, state: this.state, detail: this.detail } : null;
  }

  start() {
    this.watching = setInterval(() => this._current(), this.lookMs);
    this.watching.unref?.();
    this._loop().catch((err) => this.log(`hub: ${err.stack || err.message}`));
  }

  stop() {
    this.stopped = true;
    clearInterval(this.watching);
    this.line?.end('stopped');
    this.wake?.();
  }

  /** Until the time is up, or something has changed. Without a time: until then. */
  async _pause(ms) {
    if (this.stopped) return;
    await new Promise((resolve) => {
      const timer = ms === undefined ? null : setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
    this.wake = null;
  }

  /**
   * Whether the file still says what this process goes by. Asked before every
   * call and twice a second besides: what the owner has decided about the hub
   * must not wait for the hub.
   */
  _current() {
    let link = null;
    try {
      link = readLink(this.home);
    } catch (err) {
      if (this.trouble !== err.message) this.log(`hub: ${err.message}`);
      this.trouble = err.message;
    }
    const mark = JSON.stringify(link);
    if (mark === this.mark) return true;
    const before = this.link;
    this.mark = mark;
    this.link = link;
    this.failures = 0;
    this.lostAt = null;
    this.detail = null;
    if (before) {
      this.log(link ? 'hub: joined anew; what was running for it has been stopped' : `hub: left ${before.url}; what was running for it has been stopped`);
      this._endAll();
    }
    if (link && !expandLevels(link.levels).includes('shell') && !grantableFolders(this._foldersOf(link), this.server.privateDirs).length) {
      this.log(`hub: it can open nothing here: ${this._foldersOf(link).join(', ')} contains the credentials of TerminalMCP. Join with --folder, or start this in another folder.`);
    }
    this.line?.end('the hub was changed');
    this.wake?.();
    return false;
  }

  _foldersOf(link) {
    return link.folders.length ? link.folders : [this.server.cfg.cwd];
  }

  async _loop() {
    let ifFree = false;
    while (!this.stopped) {
      if (!this._current()) ifFree = false;
      if (!this.link) {
        this.state = 'off';
        await this._pause();
        continue;
      }

      const { mark } = this;
      this.state = 'connecting';
      const end = await this._connect(ifFree);
      if (this.stopped) return;
      // Left, or joined again, in the meantime.
      if (mark !== this.mark) { ifFree = false; continue; }

      if (end === 'removed') {
        this.state = 'refused';
        this.detail = 'This machine is no longer part of the hub.';
        this.log(`hub: ${this.link.url} does not know this machine any more. To come back, "terminalmcp leave" and join again.`);
        this._endAll();
        await this._pause();
        continue;
      }
      if (end === 'replaced') {
        // Two of them would take turns throwing each other out.
        this.state = 'replaced';
        this.detail = 'Another TerminalMCP on this machine is connected instead.';
        if (!ifFree) this.log('hub: another TerminalMCP on this machine has connected; this one waits until it is gone');
        ifFree = true;
        // From here on the hub could not stop it any more.
        this._endAll();
        await this._pause(this.retryMaxMs);
        continue;
      }
      ifFree = false;
      this.lostAt ??= Date.now();
      const most = Date.now() - this.lostAt < EAGER_MS ? Math.min(RETRY_EAGER_MS, this.retryMaxMs) : this.retryMaxMs;
      const wait = Math.min(most, 1000 * 2 ** Math.min(6, this.failures++));
      // Not all at the same moment when it is the hub that comes back.
      await this._pause(wait * (0.5 + Math.random() / 2));
    }
  }

  /** End what the hub has started here, up to `before`: also what goes on without a call. */
  _endAll(before = Infinity) {
    for (const [id, entry] of [...this.running]) if (entry.since <= before) this._cancel(id);
    if (before === Infinity) this.outbox.clear();
    this.server.stopEverything({ leftover: true, before, whose: viaHub });
  }

  /** One connection, from start to end. Returns why it ended. */
  async _connect(ifFree) {
    const { link } = this;
    const line = patience();
    this.line = line;
    let quiet = null;
    const alive = (ms) => {
      clearTimeout(quiet);
      quiet = setTimeout(() => line.end('it does not answer'), ms);
    };
    let end = 'lost';
    let reader = null;
    try {
      alive(Math.min(ANSWER_MS, this.silenceMs));
      const res = await line.wait(send(link, 'connect', {
        protocol: HUB_PROTOCOL,
        instance: this.instance,
        version: this.version,
        platform: platform(),
        cwd: this.server.cfg.cwd,
        levels: expandLevels(link.levels),
        tools: this.server.tools.map((t) => t.name),
        ifFree,
      }, line.signal));
      if (!res.ok) {
        if (res.status === 401) return 'removed';
        if (res.status === 409) return 'replaced';
        throw new Error(reasonOf({ status: res.status, data: await line.wait(res.json().catch(() => null)) }));
      }
      alive(this.silenceMs);
      reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      // A message is one line. Its pieces are put together once, at the end of
      // it: a large one comes in thousands.
      let pieces = [];
      let size = 0;
      for (;;) {
        const { value, done } = await line.wait(reader.read());
        if (done) break;
        alive(this.silenceMs);
        let from = 0;
        for (let nl; (nl = value.indexOf('\n', from)) !== -1; from = nl + 1) {
          pieces.push(value.slice(from, nl));
          const text = pieces.join('');
          pieces = [];
          size = 0;
          if (!text.startsWith('data: ')) continue;
          const type = this._take(link, JSON.parse(text.slice(6)), text.length);
          if (type === 'removed' || type === 'replaced') end = type;
        }
        if (from < value.length) {
          pieces.push(value.slice(from));
          size += value.length - from;
          if (size > MESSAGE_MAX) throw new Error('it sent a message without an end');
        }
      }
      if (end === 'lost') this._lost(link, 'the connection was closed');
    } catch (err) {
      if (!this.stopped && link === this.link) this._lost(link, whyNot(err));
    } finally {
      clearTimeout(quiet);
      // Also when it was us who had enough: not to be left half open.
      line.end('done');
      reader?.cancel().catch(() => {});
    }
    return end;
  }

  _lost(link, why) {
    this.detail = why;
    // Once per outage, not once per attempt.
    if (this.state === 'connected' || this.failures === 0) this.log(`hub: not connected to ${link.url} (${clean(why, 300)}); trying again`);
    this.state = 'connecting';
  }

  _take(link, message, size) {
    if (!message || typeof message !== 'object') throw new Error('it sent something that is not a message');
    switch (message.type) {
      case 'welcome':
        this.state = 'connected';
        this.detail = null;
        this.failures = 0;
        this.lostAt = null;
        this.log(`hub: connected to ${link.url} as "${clean(message.name, 64)}"`);
        // The stop button was pressed while the line was down, perhaps.
        if (Number.isFinite(message.halt)) this._endAll(Date.now() - message.halt);
        this._catchUp(new Set(Array.isArray(message.pending) ? message.pending : []));
        break;
      case 'call': this._accept(link, message, size); break;
      case 'cancel': this._cancel(message.id); break;
      case 'gone': { const call = this.running.get(message.id)?.call; if (call) hangUp(call); break; }
      case 'halt':
        if (Number.isFinite(message.age)) this._endAll(Date.now() - message.age);
        break;
      case 'ping': this._pong(link); break;
      default: break;
    }
    return message.type;
  }

  /** One at a time: a hub that asks faster than it takes answers has no answer coming. */
  _pong(link) {
    if (this.ponging) return;
    this.ponging = true;
    post(link, 'reply', {}, { headers: this._headers() }).catch(() => {}).finally(() => { this.ponging = false; });
  }

  _headers(id) {
    return { 'X-TerminalMCP-Instance': this.instance, ...(id === undefined ? {} : { 'X-TerminalMCP-Call': id }) };
  }

  /** After a dropped line: deliver what is ready, and own up to what never arrived. */
  _catchUp(pending) {
    for (const [id, body] of [...this.outbox]) {
      if (pending.has(id)) this._deliver(id, body);
      else this.outbox.delete(id);
    }
    for (const id of [...pending].slice(0, MAX_CALLS)) if (typeof id === 'string' && !this.running.has(id) && !this.outbox.has(id)) this._deliver(id, { lost: true });
    // And the other way round: given up on over there.
    for (const id of [...this.running.keys()]) if (!pending.has(id)) this._cancel(id);
  }

  _accept(link, message, size) {
    // Says the file on this machine, not the hub.
    if (!this._current()) return;
    const { id } = message;
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || this.running.has(id) || this.outbox.has(id)) return;
    // A hub keeps to the first of these by itself. What was cancelled counts
    // less: it is on its way out.
    let live = this.outbox.size;
    let bytes = size;
    for (const e of this.running.values()) { live += e.cancelled ? 0 : 1; bytes += e.size; }
    if (live >= MAX_CALLS * 1.5 || this.running.size >= MAX_CALLS * 4 || bytes > CALLS_MAX_BYTES) throw new Error('it asks for more at a time than any hub does');
    this._run(link, message, size);
  }

  async _run(link, { id, tool, args, who, rules }, size) {
    const { server } = this;
    const entry = { call: null, cancelled: false, since: Date.now(), size };
    this.running.set(id, entry);
    let body;
    try {
      const principal = {
        // Not to be mistaken for somebody of the same name in this machine's own list.
        id: `hub:${clean(who?.id, 64)}`,
        user: `hub:${clean(who?.user, 100)}`,
        client: clean(who?.client ?? 'unknown client', 80),
        via: 'hub',
        // The "anna" of one hub is not the "anna" of the next.
        realm: createHash('sha256').update(link.token).digest('hex').slice(0, 8),
        levels: intersectLevels(Array.isArray(who?.levels) ? who.levels : [], link.levels),
        folders: this._foldersOf(link),
      };
      const view = server.viewFor(principal);
      const result = await expectCall((call) => {
        entry.call = call;
        if (rules) call.asker = new HubAsks({ agent: this, link, id, rules });
        // Told to stop before it had started.
        if (entry.cancelled) call.stopped = true;
      }, () => view.call(tool, args ?? {}, principal))
        ?? { content: [{ type: 'text', text: `Error: TerminalMCP on ${link.name} does not have the tool "${clean(tool, 64)}".` }], isError: true };
      // An error quotes what went wrong, and that can be a secret kept here.
      // The hub writes things down, so it is told what of it may be.
      body = { result, ...(result.isError ? { logged: view.vars.scrub(result.content[0]?.text).slice(0, 2000) } : {}) };
    } catch (err) {
      const text = `Error: ${err.message}`;
      body = { result: { content: [{ type: 'text', text }], isError: true }, logged: text };
    }
    this.running.delete(id);
    if (!entry.cancelled) this._deliver(id, body);
  }

  _cancel(id) {
    const entry = this.running.get(id);
    if (!entry || entry.cancelled) return;
    entry.cancelled = true;
    if (entry.call) this.server.monitor.stop(entry.call.id);
  }

  async _deliver(id, body) {
    const { link } = this;
    this.outbox.set(id, body);
    const wanted = () => this.outbox.get(id) === body && this.link === link && !this.stopped;
    // Until it is taken, or until the line drops: then _catchUp() sees to it.
    for (let wait = 500; wanted(); wait = Math.min(30000, wait * 2)) {
      try {
        const res = await post(link, 'reply', body, { timeout: POST_TIMEOUT_MS, headers: this._headers(id) });
        if (!wanted()) return;
        // 404: nobody is waiting for it any more.
        if (res.ok || res.status === 404) { this.outbox.delete(id); return; }
        if (res.status === 413) {
          const text = 'Error: the result is too large to pass on. Ask for less of it.';
          this._deliver(id, { result: { content: [{ type: 'text', text }], isError: true }, logged: text });
          return;
        }
        if (res.status === 401 || res.status === 409) return;
      } catch { /* the network; try again */ }
      if (this.state !== 'connected') return;
      await new Promise((r) => { setTimeout(r, wait).unref(); });
    }
  }
}

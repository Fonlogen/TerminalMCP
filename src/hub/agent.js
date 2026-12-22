// This machine's side of a hub: it connects outwards, waits for calls, and
// answers them. Nothing here listens, so there is no port to open and nothing
// for a firewall to let in.
//
// Whoever runs the hub decides who may call — but not how far that goes. The
// owner of this machine said so when it joined, and that is applied here, by
// the same code that restricts any other client: a hub that was taken over is
// one more caller with those permissions.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, release, type } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { LEVELS, expandLevels, intersectLevels, normaliseLevels } from '../access.js';
import { parsePublicUrl } from '../auth/store.js';
import { expectCall } from '../running.js';
import { HUB_PROTOCOL } from './server.js';

/** The hub says something every 20 seconds. After this long it is not there. */
const SILENCE_MS = 65 * 1000;
const RETRY_MAX_MS = 60 * 1000;
const POST_TIMEOUT_MS = 2 * 60 * 1000;
/** More than any call can be: what a hub accepts from a client is 32 MB. */
const MESSAGE_MAX = 64 * 1024 * 1024;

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

const send = (link, path, body, signal) => fetch(`${link.url}/machines/${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(link.token ? { Authorization: `Bearer ${link.token}` } : {}) },
  body: JSON.stringify(body),
  // Its token goes to the hub it joined, not to wherever that points.
  redirect: 'error',
  signal,
});

/** Ask, and have the whole answer. */
async function post(link, path, body, { timeout = 20000 } = {}) {
  const control = new AbortController();
  // Not AbortSignal.timeout(): that does not keep the program alive, and on
  // Node 18 a request whose connection is cut may never end by itself. Then
  // there would be nothing left to wait for, and "terminalmcp leave" would
  // stop half way without a word.
  const timer = setTimeout(() => control.abort(new Error('it did not answer in time')), timeout);
  try {
    const res = await send(link, path, body, control.signal);
    let data = null;
    try { data = JSON.parse(await res.text()); } catch (err) { if (control.signal.aborted) throw err; }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

const reasonOf = ({ status, data }) => (typeof data?.error === 'string' ? data.error : `it answered ${status}. Is there a TerminalMCP hub at that address?`);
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
  const link = { url: origin, name: joined.name, token: joined.token, levels: normaliseLevels(levels), folders };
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

export class Agent {
  constructor({ server, home, version, log = () => {}, silenceMs = SILENCE_MS, retryMaxMs = RETRY_MAX_MS }) {
    this.server = server;
    this.home = home;
    this.version = version;
    this.log = log;
    this.silenceMs = silenceMs;
    this.retryMaxMs = retryMaxMs;
    // Which run of the program this is. The hub tells a dropped line from a
    // restart by it.
    this.instance = randomBytes(12).toString('hex');
    this.running = new Map();
    // Answers that could not be delivered yet.
    this.outbox = new Map();
    this.state = 'off';
    this.detail = null;
    this.link = null;
    this.stopped = false;
    this.failures = 0;
  }

  /** For the panel. */
  status() {
    return this.link ? { url: this.link.url, name: this.link.name, levels: this.link.levels, state: this.state, detail: this.detail } : null;
  }

  start() {
    this._loop().catch((err) => this.log(`hub: ${err.stack || err.message}`));
  }

  stop() {
    this.stopped = true;
    this.controller?.abort();
    this.wake?.();
  }

  async _pause(ms) {
    if (this.stopped) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  async _loop() {
    let ifFree = false;
    while (!this.stopped) {
      try {
        // Again every time: it is how "terminalmcp leave" reaches this process.
        this.link = readLink(this.home);
      } catch (err) {
        this.log(`hub: ${err.message}`);
        this.link = null;
      }
      if (!this.link) { this.state = 'off'; this._abandon(); return; }

      this.state = 'connecting';
      const end = await this._connect(ifFree);
      if (this.stopped) return;
      if (end === 'removed') {
        this.state = 'refused';
        this.detail = 'This machine is no longer part of the hub.';
        this.log(`hub: ${this.link.url} does not know this machine any more. To come back, "terminalmcp leave" and join again.`);
        this._abandon();
        return;
      }
      if (end === 'replaced') {
        // Two of them would take turns throwing each other out.
        this.state = 'replaced';
        this.detail = 'Another TerminalMCP on this machine is connected instead.';
        if (!ifFree) this.log('hub: another TerminalMCP on this machine has connected; this one waits until it is gone');
        ifFree = true;
        this._abandon();
        await this._pause(this.retryMaxMs);
        continue;
      }
      ifFree = false;
      const wait = Math.min(this.retryMaxMs, 1000 * 2 ** Math.min(6, this.failures++));
      // Not all at the same moment when it is the hub that comes back.
      await this._pause(wait * (0.5 + Math.random() / 2));
    }
  }

  /** What nobody is waiting for any more ends here. */
  _abandon() {
    for (const id of [...this.running.keys()]) this._cancel(id);
    this.outbox.clear();
  }

  /** One connection, from start to end. Returns why it ended. */
  async _connect(ifFree) {
    const { link } = this;
    this.controller = new AbortController();
    let quiet = null;
    const alive = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => this.controller.abort(), this.silenceMs);
    };
    let end = 'lost';
    try {
      alive();
      const res = await send(link, 'connect', {
        protocol: HUB_PROTOCOL,
        instance: this.instance,
        version: this.version,
        platform: platform(),
        cwd: this.server.cfg.cwd,
        levels: expandLevels(link.levels),
        tools: this.server.tools.map((t) => t.name),
        ifFree,
      }, this.controller.signal);
      if (!res.ok) {
        if (res.status === 401) return 'removed';
        if (res.status === 409) return 'replaced';
        throw new Error(reasonOf({ status: res.status, data: await res.json().catch(() => null) }));
      }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        alive();
        const parts = (rest + value).split('\n\n');
        rest = parts.pop();
        if (rest.length > MESSAGE_MAX) throw new Error('it sent a message without an end');
        for (const part of parts) {
          if (!part.startsWith('data: ')) continue;
          const type = this._take(JSON.parse(part.slice(6)));
          if (type === 'removed' || type === 'replaced') end = type;
        }
      }
      if (end === 'lost') this._lost('the connection was closed');
    } catch (err) {
      if (!this.stopped) this._lost(err.name === 'AbortError' ? 'it went quiet' : whyNot(err));
    } finally {
      clearTimeout(quiet);
      // Also when it was us who had enough: not to be left half open.
      this.controller.abort();
    }
    return end;
  }

  _lost(why) {
    this.detail = why;
    // Once per outage, not once per attempt.
    if (this.state === 'connected' || this.failures === 0) this.log(`hub: not connected to ${this.link.url} (${why}); trying again`);
    this.state = 'connecting';
  }

  _take(message) {
    switch (message.type) {
      case 'welcome':
        this.state = 'connected';
        this.detail = null;
        this.failures = 0;
        this.log(`hub: connected to ${this.link.url} as "${message.name}"`);
        this._catchUp(new Set(message.pending));
        break;
      case 'call': this._run(message); break;
      case 'cancel': this._cancel(message.id); break;
      case 'ping': post(this.link, 'reply', { instance: this.instance }).catch(() => {}); break;
      default: break;
    }
    return message.type;
  }

  /** After a dropped line: deliver what is ready, and own up to what never arrived. */
  _catchUp(pending) {
    for (const [id, body] of [...this.outbox]) {
      if (pending.has(id)) this._deliver(id, body);
      else this.outbox.delete(id);
    }
    for (const id of pending) if (!this.running.has(id) && !this.outbox.has(id)) this._deliver(id, { lost: true });
    // And the other way round: given up on over there.
    for (const id of [...this.running.keys()]) if (!pending.has(id)) this._cancel(id);
  }

  async _run({ id, tool, args, who }) {
    const { link, server } = this;
    const principal = {
      // Not to be mistaken for somebody of the same name in this machine's own list.
      id: `hub:${String(who?.id)}`,
      user: `hub:${String(who?.user)}`,
      client: String(who?.client ?? 'unknown client').slice(0, 80),
      via: 'hub',
      levels: intersectLevels(Array.isArray(who?.levels) ? who.levels : [], link.levels),
      folders: link.folders.length ? link.folders : [server.cfg.cwd],
    };
    const entry = { call: null, cancelled: false };
    this.running.set(id, entry);
    let result;
    try {
      result = await expectCall((call) => {
        entry.call = call;
        // Told to stop before it had started.
        if (entry.cancelled) call.stopped = true;
      }, () => server.viewFor(principal).call(tool, args ?? {}, principal));
      result ??= { content: [{ type: 'text', text: `Error: TerminalMCP on ${link.name} does not have the tool "${String(tool).slice(0, 64)}".` }], isError: true };
    } catch (err) {
      result = { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
    this.running.delete(id);
    if (!entry.cancelled) this._deliver(id, { result });
  }

  _cancel(id) {
    const entry = this.running.get(id);
    if (!entry) return;
    entry.cancelled = true;
    if (entry.call) this.server.monitor.stop(entry.call.id);
  }

  async _deliver(id, body) {
    this.outbox.set(id, body);
    // Until it is taken, or until the line drops: then _catchUp() sees to it.
    for (let wait = 1000; this.outbox.get(id) === body && !this.stopped; wait = Math.min(30000, wait * 2)) {
      try {
        const res = await post(this.link, 'reply', { instance: this.instance, id, ...body }, { timeout: POST_TIMEOUT_MS });
        if (res.ok) { this.outbox.delete(id); return; }
        if (res.status === 413) {
          this._deliver(id, { result: { content: [{ type: 'text', text: 'Error: the result is too large to pass on. Ask for less of it.' }], isError: true } });
          return;
        }
        if (res.status === 401 || res.status === 409) return;
      } catch { /* the network; try again */ }
      if (this.state !== 'connected') return;
      await new Promise((r) => { setTimeout(r, wait).unref(); });
    }
  }
}

// What is going on right now, and what just did.
//
// Every tool call passes through begin() and end(). That is what lets the
// panel say who is doing what, and stop one thing without stopping the rest:
// the call a process belongs to is carried along by AsyncLocalStorage, so the
// handlers do not have to know about any of this.

import { AsyncLocalStorage } from 'node:async_hooks';
import { BLOCKED_MESSAGE, blockedSince } from './block.js';
import { PolicyError } from './guards.js';

const KEEP_EVENTS = 500;
const KEEP_CLIENTS = 200;
const MAX_ARGS = 4000;
const MAX_SUMMARY = 300;

export const STOPPED_MESSAGE =
  'The owner of this machine stopped this call. Do not repeat it unless they ask for it.';

const context = new AsyncLocalStorage();
const runs = new Set();

/** The call the current code runs for, if any. */
export const currentCall = () => context.getStore() ?? null;

const isPartOf = (call, id) => {
  for (let c = call; c; c = c.parent) if (c.id === id) return true;
  return false;
};
const isStopped = (call) => {
  for (let c = call; c; c = c.parent) if (c.stopped) return true;
  return false;
};

/** Asked before a process starts, so that a sequence ends at the step it was stopped at. */
export function assertMayStart() {
  if (blockedSince() !== null) throw new PolicyError(BLOCKED_MESSAGE);
  if (isStopped(currentCall())) throw new PolicyError(STOPPED_MESSAGE);
}

/** Keep hold of a process for as long as it lives. */
export function trackRun(run) {
  run.call = currentCall();
  runs.add(run);
  const forget = () => runs.delete(run);
  run.done.then(forget, forget);
  return run;
}

function killRuns(which) {
  const hit = [...runs].filter((r) => r.running && which(r));
  for (const r of hit) r.kill('SIGTERM');
  if (hit.length) {
    // Some programs take SIGTERM as a suggestion.
    setTimeout(() => { for (const r of hit) if (r.running) r.kill('SIGKILL'); }, 2000).unref();
  }
  return hit.length;
}

export const killAllRuns = () => killRuns(() => true);

/** One line that says what a call is about. */
export function summarise(args) {
  if (!args || typeof args !== 'object') return '';
  const steps = Array.isArray(args.steps)
    ? `${args.steps.length} step(s): ${args.steps.slice(0, 6).map((s) => (typeof s === 'string' ? s : s?.command ?? s?.tool ?? s?.action ?? '?')).join('; ')}`
    : null;
  const main = args.command ?? args.url ?? args.path ?? args.pattern ?? args.name ?? args.job_id ?? args.text ?? args.selector ?? steps
    ?? (Array.isArray(args.args) ? args.args.join(' ') : null);
  const to = args.to ? `-> ${args.to}` : null;
  const line = [args.action, main, to].filter((x) => x !== undefined && x !== null && typeof x !== 'object').join(' ').replace(/\s+/g, ' ').trim();
  return line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY)}…` : line;
}

/**
 * How a command ended, when it did not end well. The call did what it was asked
 * to, so it is not a failed call, but whoever reads the log wants to know.
 */
function exitOf(tool, out) {
  if (tool !== 'shell_exec') return {};
  const m = /^exit=(-?\d+|killed)\b/.exec(typeof out === 'string' ? out : out?.text ?? '');
  return m && m[1] !== '0' ? { exit: m[1] } : {};
}

export class Monitor {
  constructor() {
    this.nextId = 1;
    this.calls = new Map();
    this.clients = new Map();
    this.events = [];
    this.listeners = new Set();
  }

  /** `who` is a principal, or stands in for one: { id, user, client, via }. */
  seen(who) {
    const now = Date.now();
    let c = this.clients.get(who.id);
    if (!c) {
      if (this.clients.size >= KEEP_CLIENTS) this.clients.delete(this.clients.keys().next().value);
      c = { id: who.id, user: who.user, client: who.client, via: who.via, levels: who.levels ?? null, firstSeen: now, calls: 0, refused: 0 };
      this.clients.set(who.id, c);
    }
    c.lastSeen = now;
    // What it may do can change while it is connected.
    c.levels = who.levels ?? null;
    return c;
  }

  /**
   * Run `work` as a call. `describe` gives the arguments fit to be written
   * down; it is asked before the work starts.
   */
  async follow({ who, tool, via, describe }, work) {
    const parent = currentCall();
    const caller = who ?? parent?.who ?? { id: 'local', user: 'local', client: 'this machine', via: 'local' };
    const args = describe();
    const call = {
      id: this.nextId++, parent, who: caller, tool, via: via ?? null, args, startedAt: Date.now(), stopped: false,
    };
    const client = this.seen(caller);
    if (!parent) client.calls++;
    this.calls.set(call.id, call);
    this._tell({ type: 'begin', call: this._public(call) });

    const finish = (fields) => {
      this.calls.delete(call.id);
      const event = { ...this._public(call), at: Date.now(), ms: Date.now() - call.startedAt, ...fields };
      if (event.refused && !parent) client.refused++;
      this.events.push(event);
      if (this.events.length > KEEP_EVENTS) this.events.shift();
      this._tell({ type: 'end', event });
    };
    try {
      const out = await context.run(call, async () => {
        assertMayStart();
        return work();
      });
      // Killed halfway, it returns whatever it had, as if that were a result.
      if (isStopped(call)) throw new PolicyError(STOPPED_MESSAGE);
      finish({ ok: true, ...exitOf(tool, out) });
      return out;
    } catch (err) {
      finish({ ok: false, refused: err instanceof PolicyError, error: String(err.logged ?? err.message).slice(0, 500) });
      throw err;
    }
  }

  /** Something other than a call: a sign-in, a refusal, a change made in the panel. */
  note(entry) {
    const event = { id: this.nextId++, at: Date.now(), ...entry };
    this.events.push(event);
    if (this.events.length > KEEP_EVENTS) this.events.shift();
    this._tell({ type: 'end', event });
  }

  /** Stop a call and everything it started. False when it is already over. */
  stop(id) {
    const call = this.calls.get(id);
    if (!call) return false;
    call.stopped = true;
    killRuns((r) => isPartOf(r.call, id));
    return true;
  }

  running() {
    return [...this.calls.values()].filter((c) => !c.parent).map((c) => this._public(c));
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _tell(message) {
    for (const l of this.listeners) {
      try { l(message); } catch { /* a listener that broke is its own problem */ }
    }
  }

  _public(call) {
    let args = null;
    try {
      args = JSON.stringify(call.args, null, 2) ?? null;
    } catch { /* nothing worth showing */ }
    return {
      id: call.id,
      parent: call.parent?.id ?? null,
      user: call.who.user,
      client: call.who.client,
      tool: call.tool,
      via: call.via,
      summary: summarise(call.args),
      args: args && args.length > MAX_ARGS ? `${args.slice(0, MAX_ARGS)}…` : args,
      startedAt: call.startedAt,
    };
  }
}

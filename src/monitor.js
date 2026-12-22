// What is going on right now, and what just did.
//
// Every tool call passes through begin() and end(). That is what lets the
// panel say who is doing what, and stop one thing without stopping the rest:
// the call a process belongs to is carried along by AsyncLocalStorage, so the
// handlers do not have to know about any of this.

import { PolicyError } from './policy.js';
import { announce, currentCall, haltReason, isPartOf, killRuns, withCall } from './running.js';

const KEEP_EVENTS = 500;
const KEEP_CLIENTS = 200;
const MAX_ARGS = 4000;
const MAX_SUMMARY = 300;

/**
 * The beginning of a string, as a string of its own. slice() alone gives a
 * view into the original, and keeping 300 characters would keep all 30 MB.
 */
function cut(text, max) {
  const s = String(text);
  return s.length > max ? `${Buffer.from(s.slice(0, max)).toString('utf8')}…` : s;
}

/** A copy small enough to keep, whatever was sent. */
function brief(value, depth = 0) {
  if (typeof value === 'string') return cut(value, 1000);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 5) return '…';
  if (Array.isArray(value)) return [...value.slice(0, 40).map((v) => brief(v, depth + 1)), ...(value.length > 40 ? ['…'] : [])];
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([k, v]) => [cut(k, 100), brief(v, depth + 1)]));
}

const plain = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** One line that says what a call is about. */
export function summarise(args) {
  if (!args || typeof args !== 'object') return '';
  const first = (...values) => values.find(plain);
  const steps = Array.isArray(args.steps)
    ? `${args.steps.length} step(s): ${args.steps.slice(0, 6).map((s) => first(s, s?.command, s?.tool, s?.action, '?')).join('; ')}`
    : undefined;
  const list = Array.isArray(args.args) ? args.args.filter(plain).join(' ') : undefined;
  const main = first(args.command, args.url, args.path, args.pattern, args.name, args.job_id, args.text, args.selector, steps, list);
  return cut([args.action, main, plain(args.to) ? `-> ${args.to}` : undefined].filter(plain).join(' ').replace(/\s+/g, ' ').trim(), MAX_SUMMARY);
}

/**
 * How a command ended, when it did not end well. The call did what it was asked
 * to, so it is not a failed call, but whoever reads the log wants to know.
 */
function exitOf(tool, out) {
  if (tool !== 'shell_exec') return {};
  const m = /^exit=(-?\d+|killed)\b/.exec(typeof out === 'string' ? out : out?.text ?? out?.content?.[0]?.text ?? '');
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
    // A step belongs to whoever made the call it is part of.
    const caller = parent?.who ?? who ?? { id: 'local', user: 'local', client: 'this machine', via: 'local' };
    const args = brief(describe());
    // All that is kept of it. Put together here, where it can fail this call
    // and nothing else.
    const shown = {
      id: this.nextId++,
      parent: parent?.id ?? null,
      user: cut(caller.user, 100),
      client: cut(caller.client, 100),
      tool,
      via: via ?? null,
      summary: summarise(args),
      args: cut(JSON.stringify(args, null, 2) ?? '', MAX_ARGS),
      startedAt: Date.now(),
    };
    const call = { id: shown.id, parent, who: caller, stopped: false, shown };
    const client = this.seen(caller);
    if (!parent) client.calls++;
    this.calls.set(call.id, call);
    if (!parent) announce(call);
    this._tell({ type: 'begin', call: shown });

    const finish = (fields) => {
      this.calls.delete(call.id);
      const event = { ...shown, at: Date.now(), ms: Date.now() - shown.startedAt, ...fields };
      if (event.refused && !parent) client.refused++;
      this._keep(event);
    };
    try {
      const out = await withCall(call, async () => {
        const reason = haltReason();
        if (reason) throw new PolicyError(reason);
        return work();
      });
      // Killed halfway, it returns whatever it had, as if that were a result.
      const reason = haltReason(call);
      if (reason) throw new PolicyError(reason);
      finish({ ok: true, ...exitOf(tool, out) });
      return out;
    } catch (err) {
      // Whatever broke when it was stopped, that is why.
      const reason = haltReason(call);
      const told = reason && !(err instanceof PolicyError) ? new PolicyError(reason) : err;
      finish({ ok: false, refused: told instanceof PolicyError, error: cut(told.logged ?? told.message, 500) });
      throw told;
    }
  }

  _keep(event) {
    this.events.push(event);
    if (this.events.length > KEEP_EVENTS) this.events.shift();
    this._tell({ type: 'end', event });
  }

  /** Something other than a call: a sign-in, a refusal, a change made in the panel. */
  note(entry) {
    this._keep({ id: this.nextId++, at: Date.now(), ...brief(entry) });
  }

  /** Stop a call and everything it started. False when it is already over. */
  stop(id) {
    const call = this.calls.get(id);
    if (!call) return false;
    call.stopped = true;
    // Something that is waiting for another machine rather than for a process.
    for (const c of this.calls.values()) if (isPartOf(c, id)) c.abort?.();
    killRuns((c) => isPartOf(c, id));
    return true;
  }

  running() {
    return [...this.calls.values()].filter((c) => !c.parent).map((c) => c.shown);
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
}

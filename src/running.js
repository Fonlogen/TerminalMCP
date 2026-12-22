// Everything this process has started, and how to stop it.
//
// Two halves that only work together. checkpoint() is asked before a process
// starts, before a file is written, before a message is sent — so that a loop
// ends at the step it was stopped at, however the loop is written. killRuns()
// is for what is already out there.

import { AsyncLocalStorage } from 'node:async_hooks';
import process from 'node:process';
import { blockedMessage, blockedSince } from './block.js';
import { PolicyError } from './policy.js';

const POSIX = process.platform !== 'win32';
const GRACE_MS = 2000;

export const STOPPED_MESSAGE =
  'The owner of this machine stopped this call. Do not repeat it unless they ask for it.';

const context = new AsyncLocalStorage();

/** The call the current code runs for, if any. It has an id and maybe a parent. */
export const currentCall = () => context.getStore() ?? null;
export const withCall = (call, work) => context.run(call, work);

const expecting = new AsyncLocalStorage();

/** Do `work`, and be told of the call it turns out to be. */
export const expectCall = (tell, work) => {
  const outer = expecting.getStore();
  return expecting.run((call) => { outer?.(call); tell(call); }, work);
};
export const announce = (call) => expecting.getStore()?.(call);

export const isPartOf = (call, id) => {
  for (let c = call; c; c = c.parent) if (c.id === id) return true;
  return false;
};

/**
 * What the owner has put in the way of this call: { check, isOn, keepsOut, letIn, home }.
 * See ToolView._ask(). Null for the program's own work.
 */
export function gateOf(call = currentCall()) {
  for (let c = call; c; c = c.parent) if (c.gate) return c.gate;
  return null;
}

/**
 * Whoever wanted this call is not waiting for it any more. What runs goes on;
 * what waits for the owner does not, since nobody would hear what came of it.
 */
export function hangUp(call) {
  if (call.gone) return;
  call.gone = true;
  // Where it is waiting for another machine, that should know.
  call.hangUp?.();
}

/** Whether the client has hung up, or taken the call back. */
export function isGone(call = currentCall()) {
  for (let c = call; c; c = c.parent) if (c.gone) return true;
  return false;
}

/** Why the current work has to end here, or null. */
export function haltReason(call = currentCall()) {
  if (blockedSince() !== null) return blockedMessage();
  for (let c = call; c; c = c.parent) if (c.stopped) return STOPPED_MESSAGE;
  return null;
}

export function checkpoint() {
  const reason = haltReason();
  if (reason) throw new PolicyError(reason);
}

/** Wait, but not after being stopped. */
export async function pause(ms) {
  const until = Date.now() + ms;
  checkpoint();
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, Math.min(250, until - Date.now())));
    checkpoint();
  }
}

// ----------------------------------------------------------------- processes

const runs = new Set();
/**
 * Process groups that outlived their command: `server &` in a shell, or a
 * child that closed its output. The command is over, they are not.
 */
const leftovers = new Map();
const others = new Set();
let sweeper = null;

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
const groupAlive = (pgid) => signalGroup(pgid, 0);

/** The number of a group is only ours while the group exists, so look often. */
function sweep() {
  for (const pgid of leftovers.keys()) if (!groupAlive(pgid)) leftovers.delete(pgid);
  if (!leftovers.size && sweeper) { clearInterval(sweeper); sweeper = null; }
}

/** Keep hold of a CommandRun for as long as anything of it lives. */
export function trackRun(run) {
  run.call = currentCall();
  runs.add(run);
  const over = () => {
    runs.delete(run);
    if (!POSIX || !run.pid || !groupAlive(run.pid)) return;
    leftovers.set(run.pid, run);
    sweeper ??= setInterval(sweep, 2000).unref();
  };
  run.done.then(over, over);
  return run;
}

/** Any other child process, which gets no chance to argue. */
export function trackChild(child) {
  const entry = { child, call: currentCall(), startedAt: Date.now() };
  others.add(entry);
  child.once('exit', () => others.delete(entry));
  return child;
}

const dying = new Set();
const isAlive = (target) => (POSIX && target.pgid ? groupAlive(target.pgid) : Boolean(target.run?.running));

function force(target) {
  if (POSIX && target.pgid) signalGroup(target.pgid, 'SIGKILL');
  else target.run?.kill('SIGKILL');
}

/**
 * Stop what `which(call)` picks: asked nicely first, then not. `leftover` also
 * takes what outlived its command, and `before` spares what started later.
 */
export function killRuns(which = () => true, { leftover = true, before = Infinity } = {}) {
  const targets = [];
  for (const run of runs) {
    if (!run.running || run.startedAt > before || !which(run.call)) continue;
    run.kill('SIGTERM');
    targets.push({ run, pgid: run.pid ?? null });
  }
  if (leftover) {
    sweep();
    for (const [pgid, run] of leftovers) {
      if (run.startedAt > before || !which(run.call)) continue;
      signalGroup(pgid, 'SIGTERM');
      targets.push({ pgid });
    }
  }
  for (const { child, call, startedAt } of others) if (startedAt <= before && which(call)) child.kill('SIGKILL');
  for (const t of targets) dying.add(t);
  if (targets.length) {
    setTimeout(() => {
      for (const t of targets) {
        if (isAlive(t)) force(t);
        dying.delete(t);
      }
    }, GRACE_MS).unref();
  }
  return targets.length;
}

/** Wait for what was told to stop, for a while; then make it. For the way out. */
export async function drain(ms = 1500) {
  const deadline = Date.now() + ms;
  while ([...dying].some(isAlive) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
  for (const t of dying) if (isAlive(t)) force(t);
}

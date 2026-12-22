// The place a command goes through on its way out.
//
// Here and not where a call comes in: by now the variables are in it, and the
// output of earlier steps. What is asked about is what is going to run.

import { resolve } from 'node:path';
import { assertCommandAllowed, isInside, realPathOf } from './guards.js';
import { currentCall } from './running.js';
import { resolveShell } from './shells.js';

/** The one who asks, for the call that is running. Null when nobody is to be asked. */
function gate() {
  let call = currentCall();
  while (call && !call.gate) call = call.parent;
  return call?.gate ?? null;
}

/** The shell a line goes to, as [program, ...flags]. Null when there is no such shell: then nothing runs either. */
function shellOf(cfg, spec) {
  try {
    const shell = resolveShell(spec ?? cfg.shell, cfg.shells);
    return [shell.command, ...shell.argFlags];
  } catch {
    return null;
  }
}

/** A command as it is asked about. Where it runs and what it reads are part of it. */
const lineFor = (cfg, { command, shell, cwd, stdin }) => ({ text: command, shell: cfg ? shellOf(cfg, shell) : null, shellName: shell, cwd, stdin });

/**
 * May this command run? By the rules first, then by the owner. With `argv` no
 * shell gets to see it, and `command` is only how it is written down.
 */
export async function mayRun(cfg, { command, argv = null, shell, cwd, stdin }) {
  assertCommandAllowed(cfg, command);
  await gate()?.check([argv ? { text: command, argv, cwd } : lineFor(cfg, { command, shell, cwd, stdin })]);
}

/** The same for what is typed into a program that is running already. */
export const mayType = async (text) => gate()?.check([{ text, typed: true }]);

/** Whether anybody would be asked at all, for what takes work to find out. */
export const isAsking = () => gate()?.isOn() ?? false;

/** Something that is not a command, and why it is worth asking about. */
export const mayDo = async (text, kind, why) => gate()?.check([{ text, why: { kind, why } }]);

/**
 * The commands in a call that can be read off its arguments, so that a bulk run
 * is asked about once and before its first step. What will only be known later
 * is asked about then. Without a `cfg` they are for another machine.
 */
export function commandsIn(tool, args, cfg = null) {
  if (!args || typeof args !== 'object') return [];
  const line = (a) => (typeof a?.command === 'string' && a.command ? [lineFor(cfg, a)] : []);
  switch (tool) {
    case 'shell_exec': return line(args);
    case 'shell_exec_async': return line({ ...args, stdin: undefined });
    case 'shell_job': return args.action === 'write' && args.data !== undefined ? [{ text: String(args.data), typed: true }] : [];
    case 'shell_bulk':
      return listOf(args.steps).flatMap((s) => (typeof s === 'string' ? line({ command: s, cwd: args.cwd, shell: args.shell }) : line({ ...s, cwd: s?.cwd ?? args.cwd, shell: s?.shell ?? args.shell })));
    case 'tool_bulk': return listOf(args.steps).flatMap((s) => commandsIn(s?.tool, s?.args, cfg));
    case 'git': return gitIn(args);
    // Which package manager it will be is for the machine to find out.
    case 'pkg': return !cfg && args.action === 'run' ? [{ text: `run ${args.script}`, argv: ['npm', 'run', String(args.script)], cwd: args.cwd }] : [];
    default: return [];
  }
}
const listOf = (value) => (Array.isArray(value) ? value : []);

/** What the git tool makes of these arguments, for what can throw work away. */
function gitIn(a) {
  const extra = listOf(a.args).map(String);
  const paths = listOf(a.paths).map(String);
  const words = {
    raw: extra,
    checkout: ['checkout', ...(a.ref ? [String(a.ref)] : []), ...(paths.length ? ['--', ...paths] : []), ...extra],
    restore: ['restore', ...(paths.length ? paths : ['.']), ...extra],
    reset: ['reset', a.hard ? '--hard' : '--mixed', String(a.ref || 'HEAD'), ...extra],
    branch_delete: ['branch', a.force ? '-D' : '-d', String(a.ref), ...extra],
    push: ['push', ...(a.force ? ['--force-with-lease'] : []), String(a.remote || 'origin'), ...(a.ref ? [String(a.ref)] : []), ...extra],
    clean: ['clean', a.force ? '-fd' : '-nd', ...extra],
  }[a.action];
  if (!words) return [];
  const argv = ['git', ...words];
  return [{ text: argv.join(' '), argv, cwd: a.cwd }];
}

// Which arguments of the other tools are places.
const PLACES = ['path', 'to', 'from', 'cwd', 'base', 'a', 'b', 'files', 'paths', 'user_data_dir'];

/** Whether a call goes for something in `dir`. */
export function goesFor(args, dir, from) {
  if (!args || typeof args !== 'object') return false;
  const real = realPathOf(dir);
  return PLACES.flatMap((k) => args[k]).some((p) => typeof p === 'string' && p && p.length < 4096 && isInside(real, realPathOf(resolve(from, p))));
}

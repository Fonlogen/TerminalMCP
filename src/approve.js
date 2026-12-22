// The place a command goes through on its way out.
//
// Here and not where a call comes in: by now the variables are in it, and the
// output of earlier steps. What is asked about is what is going to run.

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { assertCommandAllowed, isOwnFile, overlaps, realPathOf } from './guards.js';
import { gateOf } from './running.js';
import { resolveShell } from './shells.js';

/** The shell a line goes to, as [program, ...flags]. Null when there is no such shell: then nothing runs either. */
function shellOf(cfg, spec) {
  try {
    const shell = resolveShell(spec ?? cfg.shell, cfg.shells);
    return [shell.command, ...shell.argFlags];
  } catch {
    return null;
  }
}

/** A command as it is asked about: with everything that decides what it does. */
const lineFor = (cfg, { command, shell, cwd, env, stdin }) => ({ text: command, shell: shellOf(cfg, shell), shellName: shell, cwd, env, stdin });

/**
 * May this command run? By the rules first, then by the owner. With `argv` no
 * shell gets to see it, and `command` is only how it is written down.
 */
export async function mayRun(cfg, { command, argv = null, shell, cwd, env, stdin }) {
  assertCommandAllowed(cfg, command);
  await askAbout(cfg, argv ? { text: command, argv, cwd, stdin } : lineFor(cfg, { command, shell, cwd, env, stdin }));
}

/** Only the second half of that. */
export async function askAbout(cfg, thing) {
  const gate = gateOf();
  if (!gate?.isOn()) return;
  // Not a yes for something that then cannot start.
  const dir = resolve(cfg.cwd, thing.cwd ?? '.');
  if (!existsSync(dir)) throw new Error(`cwd does not exist: ${dir}`);
  await gate.check([thing]);
}

/** The same for what is typed into a program that is running already. */
export async function mayType(text, { id, run, startedAt }) {
  const gate = gateOf();
  if (gate?.isOn()) await gate.check([{ text, typed: true, job: { id: `${process.pid} ${id} ${startedAt}`, name: id, command: run.command, cwd: run.cwd } }]);
}

/** Whether anybody would be asked at all, for what takes work to find out. */
export const isAsking = () => gateOf()?.isOn() ?? false;

/** Something that is not a command, and why it is worth asking about. `args` is all there is to know about it. */
export async function mayDo(text, kind, why, args = null) {
  const gate = gateOf();
  if (!gate?.isOn()) return;
  await gate.check([{ text, given: { kind, why }, ...(args ? { stdin: JSON.stringify(args, null, 2), inputIs: 'With' } : {}) }]);
  if (kind === 'self') gate.letIn();
}

const listOf = (value) => (Array.isArray(value) ? value : []);

/**
 * The commands in a call that can be read off its arguments, so that a bulk run
 * is asked about once and before its first step. What will only be known later
 * is asked about then. They have to come out as they will at the start itself,
 * or they are asked about twice.
 */
export function commandsIn(tool, args, cfg) {
  if (!args || typeof args !== 'object') return [];
  const line = (a) => (typeof a?.command === 'string' && a.command ? [lineFor(cfg, a)] : []);
  switch (tool) {
    case 'shell_exec': return line(args);
    case 'shell_exec_async': return line({ ...args, stdin: undefined });
    case 'shell_bulk':
      return listOf(args.steps).flatMap((raw) => {
        const s = typeof raw === 'string' ? { command: raw } : raw ?? {};
        return line({ ...s, cwd: s.cwd !== undefined ? s.cwd : args.cwd, shell: s.shell ?? args.shell, env: { ...args.env, ...s.env } });
      });
    case 'tool_bulk': return listOf(args.steps).flatMap((s) => commandsIn(s?.tool, s?.args, cfg));
    case 'git': return gitIn(args);
    default: return [];
  }
}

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
// These do something with everything below the place as well. The ones that
// only look leave our folder out by themselves (walk.js), and whatever else
// comes across one of our files is refused when it does (guards.js).
const WHOLE = { fs_op: { copy: ['path', 'to'], move: ['path', 'to'], delete: ['path'] }, archive: { create: ['from'] } };

/** Whether a call goes for something in `dir`, the folder that is ours. */
export function goesFor(tool, args, dir, from) {
  if (!args || typeof args !== 'object') return false;
  const home = realPathOf(dir);
  const places = (keys) => keys.flatMap((k) => args[k]).filter((p) => typeof p === 'string' && p && p.length < 4096).map((p) => realPathOf(resolve(from, p)));
  if (places(PLACES).some((p) => isOwnFile(dir, p))) return true;
  if (places(WHOLE[tool]?.[args.action] ?? []).some((p) => p.length <= home.length && overlaps(p, home))) return true;
  // git applies this by itself.
  return typeof args.patch === 'string' && args.patch.includes(`${basename(dir)}/`);
}

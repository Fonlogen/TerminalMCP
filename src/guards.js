// Optional policy checks. All of these are no-ops unless the user opts in via
// config (allowedRoots / denyCommands / denyPaths / readOnly), because the
// server's whole point is unrestricted terminal access by default.

import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { PolicyError } from './policy.js';
import { checkpoint, gateOf } from './running.js';

export { PolicyError };

/** Resolve a user-supplied path against the base cwd and enforce allowedRoots. */
export function resolveSafePath(cfg, p, { forWrite = false } = {}) {
  if (typeof p !== 'string' || p === '') throw new PolicyError('path must be a non-empty string');
  // Every write comes through here, also each one of a long loop.
  if (forWrite) checkpoint();
  const abs = isAbsolute(p) ? resolve(p) : resolve(cfg.cwd, p);

  if (forWrite && cfg.readOnly) {
    throw new PolicyError('Server is in readOnly mode; writes are disabled.');
  }
  if (forWrite && cfg.denyPaths.length) {
    // The real path too: a link named "notes" that points at ".git" must not
    // be a way to write what a rule about ".git" was meant to protect.
    const real = realPathOf(abs);
    for (const re of cfg.denyPaths) {
      if (re.test(abs) || re.test(real)) throw new PolicyError(`Path denied by denyPaths policy: ${abs}`);
    }
  }
  assertInRoots(cfg, abs);
  assertNotOwn(abs);
  if (forWrite && cfg.writeRoots) {
    const target = realPathOf(abs);
    if (!cfg.writeRoots.some((root) => isInside(root, target))) throw new PolicyError(`This account may look at ${abs}, but not change it.`);
  }
  return abs;
}

export function assertInRoots(cfg, abs) {
  if (!cfg.allowedRoots.length) {
    // For a restricted caller an empty list means "nowhere", never "anywhere".
    if (cfg.restricted) throw new PolicyError('No folder has been granted to this account, so there is nothing it can open.');
    return;
  }
  // Compare real paths so symlinks cannot escape a root.
  const target = realPathOf(abs);
  if (!cfg.allowedRoots.some((root) => isInside(realPathOf(root), target))) {
    throw new PolicyError(
      `Path is outside allowedRoots: ${abs}\nallowedRoots: ${cfg.allowedRoots.join(', ')}`,
    );
  }
}

// Below a home folder as the working folder, these two are for everybody.
const FOR_ALL = ['shots', 'downloads'];
const spelled = (path) => (process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path);

/** Whether a (real) path is one of our own: settings, keys, approvals, copies. */
export function isOwnFile(home, path, root = realPathOf(home)) {
  const [own, target] = [spelled(root), spelled(path)];
  return isInside(own, target) && !FOR_ALL.some((d) => isInside(join(own, d), target));
}

/** The same for many paths that were found in a text, as they are written there: whole ones, or with * and ?. */
export function ownFileFinder(home) {
  const root = realPathOf(home);
  // Looking at the disk is what takes time. Whoever writes more than this has not hidden a link among them.
  let looks = 300;
  return (path) => {
    if (/[*?[{]/.test(path)) return [root, resolve(home)].some((r) => reaches(path, r));
    if (isOwnFile(home, path, root) || isInside(spelled(resolve(home)), spelled(path)) && isOwnFile(home, realPathOf(path), root)) return true;
    return looks-- > 0 && isOwnFile(home, realPathOf(path), root);
  };
}

/** Whether a pattern with * and ? can stand for `root` or something in it. */
function reaches(pattern, root) {
  const [want, have] = [pattern, root].map((p) => spelled(p).split(/[\\/]/));
  if (want.length < have.length || FOR_ALL.includes(want[have.length])) return false;
  return have.every((name, i) => {
    // A star does not find what begins with a dot.
    if (name.startsWith('.') && /^[*?[]/.test(want[i])) return false;
    return new RegExp(`^${want[i].replace(/[.+^$()|\\]/g, '\\$&').replace(/\{([^{}]*)\}/g, (_, x) => `(?:${x.replaceAll(',', '|')})`).replace(/[{}]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`).test(name);
  });
}

/**
 * The backstop for our own files while the owner wants to be asked about them.
 * Calls that name them have been asked about by now. One that comes across them
 * — a path inside an archive, a file in an undo — is told to name them.
 */
function assertNotOwn(abs) {
  if (gateOf()?.keepsOut(abs)) throw new PolicyError(`${abs} belongs to TerminalMCP itself, and its owner wants to be asked about that. Make a call for just this path.`);
}

/** Whether `target` is `root` or below it. Both must already be real paths. */
export function isInside(root, target) {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Whether one folder contains the other, on file systems that do not tell
 * C:\Users from c:\users as well. For deciding what to keep apart: when in
 * doubt it says yes, which is the wrong way round for granting access.
 */
export function overlaps(a, b, platform = process.platform) {
  const canonical = (p) => {
    let real;
    // The native call also undoes short names (PROGRA~1) and fixes the case.
    try { real = realpathSync.native(p); } catch { real = realPathOf(p); }
    return platform === 'win32' || platform === 'darwin' ? real.toLowerCase() : real;
  };
  const x = canonical(a);
  const y = canonical(b);
  return isInside(x, y) || isInside(y, x);
}

/**
 * The real location of a path that may not exist yet.
 *
 * realpath() alone refuses a file about to be created, and falling back to the
 * path as written is exactly wrong: "root/link/new.txt" looks inside the root
 * while the write lands wherever "link" points. So resolve the deepest part
 * that does exist, and follow a dangling link by hand, since writing to one
 * creates its target.
 */
export function realPathOf(p, hops = 0) {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    /* some part of it does not exist */
  }
  if (hops > 40) throw new PolicyError(`Too many levels of symbolic links: ${abs}`);
  const parent = dirname(abs);
  if (parent === abs) return abs;

  let link = null;
  try {
    if (lstatSync(abs).isSymbolicLink()) link = readlinkSync(abs);
  } catch {
    /* not there at all: only its parent can be resolved */
  }
  if (link !== null) return realPathOf(resolve(realPathOf(parent, hops + 1), link), hops + 1);
  return join(realPathOf(parent, hops + 1), basename(abs));
}

export function assertCommandAllowed(cfg, command) {
  if (cfg.readOnly) {
    throw new PolicyError('Server is in readOnly mode; command execution is disabled.');
  }
  for (const re of cfg.denyCommands) {
    if (re.test(command)) {
      throw new PolicyError(`Command refused by denyCommands policy (matched ${re}).`);
    }
  }
}

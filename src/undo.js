// Undo, for what the file tools do.
//
// Before a tool overwrites, moves or deletes something, it says so here, and a
// copy goes into a folder of the owner's. Everything one call does is one
// change, however many files it touches, and can be taken back as one.
//
// Three rules:
//   - Nothing is overwritten blindly. What a change left behind is written down
//     too, and if a file is not that any more, taking it back stops there.
//   - Taking back is a change like any other, so it can be taken back as well.
//   - Not being able to keep a copy is no reason to fail, but it is said.
//
// It cannot know what a command does. A shell, git and package managers are
// not covered, and neither is a file that something else has written.
//
//   <home>/undo/<id>/log          while a call is running: one line per step
//                    change.json  afterwards: what it did
//                    0, 1, 2 …    the copies
//                    undone       the id of the change that took it back

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, constants, createReadStream, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { chmod, copyFile, lchown, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink, utimes } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { diffStats, toLines, unifiedDiff } from './diff.js';
import { PolicyError, isInside, overlaps, realPathOf, resolveSafePath } from './guards.js';

/** Files up to this size are compared by content, larger ones by size and time. */
const HASH_MAX = 64 * 1024 * 1024;
/** More than this many files in one call are not compared by content either. */
const HASH_FILES = 500;
/** The same for what is in a folder that was made in one go… */
const TREE_MAX = 256 * 1024 * 1024;
const TREE_FILES = 20000;
/** …and for one that was moved, which is otherwise done in no time. */
const MOVED_MAX = 32 * 1024 * 1024;
const MOVED_FILES = 2000;
const MAX_FILES = 50000;
const MAX_CHANGES = 1000;
const ID_RE = /^[a-z0-9]{6,12}$/;
const DAY = 86400000;

const recording = new AsyncLocalStorage();
const recorder = () => recording.getStore() ?? null;

/**
 * Where a path really is: every folder on the way without links, the last part
 * as it is, since that may be a link itself. Everything is written down like
 * this. Otherwise one file has two names when the working folder is below a
 * link, as everything in /tmp is on a Mac.
 */
function canon(path) {
  const abs = resolve(path);
  const dir = dirname(abs);
  return dir === abs ? abs : join(realPathOf(dir), basename(abs));
}

/** A name fit to be shown: a line break in it must not start a line of its own. */
export const visible = (text) => String(text).replace(/[\p{C}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

// --------------------------------------------------------- for the file tools

/** About to write into this file, or to create it. */
export const willWrite = (abs) => recorder()?.willWrite(abs);

/** About to put something at this path itself: if there is a link, it goes, and what it points at stays. */
export const willPut = (abs) => recorder()?.willPut(abs);

/** The same for something that is only worth keeping when it replaces a file: a screenshot. */
export async function willReplace(abs) {
  if (recorder() && await lstat(abs).catch(() => null)) await recorder().willWrite(abs);
}

/** About to create a whole folder at a place where there is nothing. */
export const willCreateTree = (abs) => recorder()?.willCreateTree(abs);

export const willChangeMode = (abs) => recorder()?.willChangeMode(abs);

/** Has been moved. */
export const didMove = (from, to) => recorder()?.didMove(from, to);

/** `mkdir -p`. */
export const makeDir = (abs, options = {}) => (recorder() ? recorder().makeDir(abs, options) : mkdir(abs, { ...options, recursive: true }));

/**
 * Delete a file or a folder with everything in it. Says whether a copy is kept.
 * With `mustKeep`, nothing is deleted when none can be: that is a CannotKeep.
 */
export async function discard(abs, { mustKeep = false } = {}) {
  const r = recorder();
  if (r) {
    const before = r.mustKeep;
    r.mustKeep ||= mustKeep;
    try { return await r.discard(abs); } finally { r.mustKeep = before; }
  }
  if (mustKeep) throw new CannotKeep('undo is switched off');
  await rm(abs, { recursive: true, force: true });
  return false;
}

/**
 * Write a file, and keep what was there.
 *
 * Between the moment a path was found to be allowed and the moment it is
 * written to, somebody can have put a link in the place of a folder on the way.
 * So the file is opened first, without changing anything, then it is made sure
 * that it is the one at the allowed place, and only then is it written.
 */
export async function save(cfg, abs, data, { append = false } = {}) {
  await willWrite(abs);
  const file = await open(abs, constants.O_WRONLY | constants.O_CREAT | (append ? constants.O_APPEND : 0), 0o666);
  try {
    if (cfg.allowedRoots.length) await assertSame(file, () => realPathOf(resolveSafePath(cfg, abs, { forWrite: true })));
    if (!append && (await file.stat()).isFile()) await file.truncate(0);
    await file.writeFile(data);
  } finally {
    await file.close();
  }
}

/** Throw unless this open file is the one at the path that `where` finds — which may throw as well. */
async function assertSame(file, where) {
  const path = where();
  const [a, b] = await Promise.all([file.stat({ bigint: true }), stat(path, { bigint: true }).catch(() => null)]);
  if (!b || a.ino !== b.ino || a.dev !== b.dev) throw new PolicyError(`${path} was exchanged for something else while it was being written. Nothing was written.`);
}

/** Whether two names are one thing with its name in another case, where that is no difference. */
export async function isCaseChange(from, to) {
  if (from === to || from.toLowerCase() !== to.toLowerCase()) return false;
  const [a, b] = await Promise.all([from, to].map((p) => lstat(p, { bigint: true }).catch(() => null)));
  return Boolean(a && b && a.ino === b.ino && a.dev === b.dev);
}

// ------------------------------------------------------------ looking at files

const MISSING = new Set(['ENOENT', 'ENOTDIR']);
async function statOf(path) {
  try {
    return await lstat(path);
  } catch (err) {
    if (MISSING.has(err.code)) return null;
    throw err;
  }
}

function hashFile(path) {
  return new Promise((resolve_, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve_(h.digest('hex')));
  });
}

/** What a file takes on the disk, more or less: a thousand tiny ones are not nothing. */
const cost = (size) => Math.ceil(Math.max(size, 1) / 4096) * 4096;

/** How big a folder is, and a mark that changes when anything in it does. Null when it is too much. */
async function measure(root) {
  const lines = [];
  const out = { files: 0, bytes: 0, cost: 0, names: 0, linked: [] };
  const walk = async (dir, prefix) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (lines.length >= MAX_FILES) return false;
      const rel = `${prefix}${e.name}`;
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        lines.push(`${rel}/`);
        if (!await walk(path, `${rel}/`)) return false;
        continue;
      }
      const st = await lstat(path);
      out.files++;
      out.cost += cost(st.isFile() ? st.size : 0);
      if (st.isFile()) {
        out.bytes += st.size;
        if (st.nlink > 1) out.linked.push(path);
      }
      lines.push(`${rel}\0${st.isFile() ? 'f' : 'o'}\0${st.size}\0${Math.round(st.mtimeMs)}`);
    }
    return true;
  };
  if (!await walk(root, '')) return null;
  return { ...out, names: lines.length, mark: createHash('sha256').update(lines.sort().join('\n')).digest('hex') };
}

/** What is in a folder, whenever it was written. */
async function contentOf(root) {
  const lines = [];
  const walk = async (dir, prefix) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      const rel = `${prefix}${e.name}`;
      if (e.isDirectory()) { lines.push(`${rel}/`); await walk(path, `${rel}/`); } else lines.push(`${rel}\0${e.isFile() ? await hashFile(path) : e.isSymbolicLink() ? await readlink(path) : ''}`);
    }
  };
  await walk(root, '');
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

async function lookAtTree(path, { hash, maxBytes, maxFiles }) {
  const size = await measure(path);
  if (!size) return { kind: 'tree', mark: null };
  return { kind: 'tree', mark: size.mark, ...(hash && size.bytes <= maxBytes && size.files <= maxFiles ? { content: await contentOf(path) } : {}) };
}

/** What is at a path now, in the terms a change is written down in. `as` is what it is compared to. */
async function look(path, as, hash = true) {
  const st = await statOf(path);
  if (!st) return { kind: 'none' };
  if (as === 'mode') return { kind: 'mode', mode: st.mode & 0o7777 };
  if (st.isSymbolicLink()) return { kind: 'link', target: await readlink(path) };
  if (st.isDirectory()) return as === 'tree' ? lookAtTree(path, { hash, maxBytes: TREE_MAX, maxFiles: TREE_FILES }) : { kind: 'dir' };
  if (!st.isFile()) return { kind: 'other' };
  return { kind: 'file', size: st.size, mtimeMs: st.mtimeMs, mode: st.mode & 0o7777, ...(hash && st.size <= HASH_MAX ? { hash: await hashFile(path) } : {}) };
}

/** Whether a path is still what it was left as. `modeToo` when the change was about the mode as well. */
async function isStill(path, was, modeToo = false) {
  const now = await look(path, was.kind, false);
  if (now.kind !== was.kind) return false;
  switch (was.kind) {
    case 'file':
      if (now.size !== was.size || (modeToo && was.mode !== undefined && now.mode !== was.mode)) return false;
      // Rewritten with the same content is the same, and the same size and
      // time are not enough to say so.
      return was.hash ? was.hash === await hashFile(path) : now.mtimeMs === was.mtimeMs;
    case 'link': return now.target === was.target;
    case 'tree': return was.content ? now.mark !== null && was.content === await contentOf(path) : was.mark !== null && now.mark === was.mark;
    case 'mode': return now.mode === was.mode;
    default: return true;
  }
}

/** What has been moved somewhere: the very thing, and in case it is replaced by a copy of itself, what it looks like. */
async function lookAtMoved(path) {
  const st = await statOf(path);
  if (!st) return { kind: 'none' };
  const like = st.isDirectory() ? await lookAtTree(path, { hash: true, maxBytes: MOVED_MAX, maxFiles: MOVED_FILES }) : await look(path);
  return { ...like, self: selfOf(st) };
}
// The number of a file is given to the next one once it is gone. When it was made is not.
const selfOf = (st) => `${st.dev}:${st.ino}:${st.birthtimeMs}`;

const same = (a, b) => a.kind === b.kind && (a.kind === 'none' || a.kind === 'dir'
  || (a.kind === 'file' && Boolean(a.hash) && a.hash === b.hash && a.mode === b.mode)
  || (a.kind === 'link' && a.target === b.target) || (a.kind === 'mode' && a.mode === b.mode));

const kindAt = async (path) => {
  const st = await statOf(path);
  return !st ? 'none' : st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file';
};

/** In a word, what happened to a path. */
function verbOf(e) {
  if (e.move) return 'moved';
  if (e.as === 'dir' || (e.before.kind === 'none' && e.as !== 'mode')) return 'created';
  return e.after?.kind === 'none' && e.as !== 'mode' ? 'deleted' : 'changed';
}

const megabytes = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${Math.round(n / 1024 / 1024)} MB`);

// ------------------------------------------------------------- copying folders

const isRoot = () => process.getuid?.() === 0;

/** Give a copy what the original has besides its content. The owner first: changing that takes away some modes. */
async function dress(path, st) {
  if (isRoot()) await lchown(path, st.uid, st.gid).catch(() => {});
  if (st.isSymbolicLink()) return;
  await chmod(path, st.mode & 0o7777).catch(() => {});
  await utimes(path, st.atimeMs / 1000, st.mtimeMs / 1000).catch(() => {});
}

/**
 * Copy a folder with everything a copy can be made of. Not `cp` of Node: that
 * one stops at the first socket or pipe, and what would have come after it is
 * missing. Resolves to the names of what was left out. With `merge`, into a
 * folder that is there already.
 */
async function copyTree(from, to, { merge = false } = {}) {
  const left = [];
  const walk = async (a, b, rel) => {
    const st = await lstat(a);
    if (st.isDirectory()) {
      // Writable until everything is in it.
      await mkdir(b, { mode: 0o700 }).catch((err) => { if (!merge || err.code !== 'EEXIST') throw err; });
      for (const name of await readdir(a)) await walk(join(a, name), join(b, name), rel ? `${rel}/${name}` : name);
    } else if (st.isFile() || st.isSymbolicLink()) {
      if (merge && await statOf(b)) await rm(b, { force: true });
      if (st.isFile()) await copyFile(a, b, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      else await symlink(await readlink(a), b);
    } else {
      left.push(rel);
      return;
    }
    await dress(b, st);
  };
  await walk(from, to, '');
  return left;
}

/** Delete a folder of ours, also one with folders in it that may not be written to. */
function removeHard(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch { /* once more, with a key */ }
  const unlock = (d) => {
    try { chmodSync(d, 0o700); } catch { /* then rm says why */ }
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) unlock(join(d, e.name));
  };
  unlock(dir);
  rmSync(dir, { recursive: true, force: true });
}

// ------------------------------------------------------------------ one call

/** While undoing: what is there now cannot be kept, so it stays. */
export class CannotKeep extends Error {
  constructor(why, path = null) {
    super(path === null ? why : `${visible(path)} cannot be kept (${why}), so it was left as it is.`);
    this.why = why;
  }
}

class Recorder {
  constructor(history, meta, limit) {
    this.history = history;
    this.meta = meta;
    this.limit = limit;
    this.entries = [];
    // What has been seen already in this call. A path can stand for something
    // else after a move, so then it starts again.
    this.known = new Set();
    this.reverts = [];
    this.notes = [];
    this.cost = 0;
    this.blobs = 0;
    this.id = null;
    // Whether it does anything besides taking other changes back.
    this.own = false;
    this.reverting = false;
    // Whether losing something is worse than not doing it.
    this.mustKeep = false;
  }

  _open() {
    if (this.id) return;
    mkdirSync(this.history.dir, { recursive: true, mode: 0o700 });
    // The time, so that they sort: always after the last one, also when the
    // clock was put back or another process was as fast.
    const last = parseInt(this.history._ids().at(-1) ?? '0', 36);
    let at = Math.max(Date.now(), last + 1);
    for (; ; at++) {
      try {
        mkdirSync(join(this.history.dir, at.toString(36)), { mode: 0o700 });
        this.id = at.toString(36);
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
    this.dir = join(this.history.dir, this.id);
    this.history.open.add(this.id);
    this._line({ id: this.id, at, pid: process.pid, ...this.meta });
  }

  _line(value) {
    appendFileSync(join(this.dir, 'log'), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  }

  _add(entry) {
    this._open();
    this.entries.push(entry);
    this._line(entry);
  }

  /** Also for a path that has been seen before: by an undo, a step earlier. */
  _mine() {
    if (!this.reverting) this.own = true;
  }

  /** Do the bookkeeping, and go on without if it cannot be done. */
  async _try(path, work) {
    this._mine();
    try {
      if (this._isStore(path)) return false;
      return await work();
    } catch (err) {
      if (err instanceof CannotKeep) throw err;
      this._lose(path, err.code ?? err.message);
      return false;
    }
  }

  /** Its own folder is not something it can keep a copy of. */
  _isStore(path) {
    const store = realPathOf(this.history.dir);
    let near = false;
    try { near = overlaps(path, store); } catch { /* a link that leads nowhere is not it */ }
    if (near && !isInside(store, path)) this._lose(path, 'the copies themselves are in it', false);
    return near;
  }

  _lose(path, why, write = true) {
    if (this.mustKeep) throw new CannotKeep(why, path);
    this.notes.push(`${visible(path)} (${why})`);
    if (!write) return;
    try {
      this._add({ path, before: { kind: 'lost', why } });
    } catch { /* then there is no place for any of it, and that is what the note says */ }
  }

  _fits(path, size, bytes = size) {
    if (this.cost + size <= this.limit) return true;
    this._lose(path, `${megabytes(bytes)}, more than is kept for one change`);
    return false;
  }

  async willWrite(abs) {
    // Writing goes through a link, to what it points at.
    const path = realPathOf(abs);
    this._mine();
    if (this.known.has(path)) return;
    this.known.add(path);
    await this._try(path, async () => {
      const st = await statOf(path);
      if (!st) { this._add({ path, before: { kind: 'none' } }); return; }
      if (!st.isFile() || !this._fits(path, cost(st.size), st.size)) return;
      const { blob, kept } = this._blob();
      await copyFile(path, kept, constants.COPYFILE_FICLONE);
      await chmod(kept, 0o600);
      this.cost += cost(st.size);
      this._add({ path, before: await this._fileState(kept, st, blob) });
    });
  }

  async willPut(abs) {
    const path = canon(abs);
    this._mine();
    if (this.known.has(path)) return;
    const st = await statOf(path);
    if (st && !st.isSymbolicLink()) { await this.willWrite(path); return; }
    this.known.add(path);
    await this._try(path, async () => this._add({ path, before: st ? { kind: 'link', target: await readlink(path) } : { kind: 'none' } }));
  }

  _blob() {
    this._open();
    const blob = String(this.blobs++);
    return { blob, kept: join(this.dir, blob) };
  }

  async _fileState(kept, st, blob) {
    return { kind: 'file', blob, size: st.size, mode: st.mode & 0o7777, uid: st.uid, gid: st.gid, ...(st.size <= HASH_MAX ? { hash: await hashFile(kept) } : {}) };
  }

  async willCreateTree(abs) {
    const path = canon(abs);
    await this._try(path, async () => this._add({ path, before: { kind: 'none' }, as: 'tree' }));
  }

  async willChangeMode(abs) {
    const path = realPathOf(abs);
    await this._try(path, async () => {
      const st = await statOf(path);
      if (st) this._add({ path, before: { kind: 'mode', mode: st.mode & 0o7777 }, as: 'mode' });
    });
  }

  async didMove(from, to) {
    this.known.clear();
    // Where it was is as gone as it gets, so the folders on the way are asked.
    await this._try(to, async () => this._add({ move: [canon(from), canon(to)] }));
  }

  async makeDir(abs, options) {
    const missing = [];
    for (let d = realPathOf(abs); !await statOf(d); d = dirname(d)) {
      missing.unshift(d);
      if (dirname(d) === d) break;
    }
    await mkdir(abs, { ...options, recursive: true });
    for (const path of missing) await this._try(path, async () => this._add({ path, before: { kind: 'none' }, as: 'dir' }));
  }

  /** Delete by putting it away, which for a large folder is also the quicker way. */
  async discard(abs) {
    let path = abs;
    try { path = canon(abs); } catch { /* it will not be there either */ }
    const st = await statOf(path);
    if (!st) return false;
    this.known.clear();
    let gone = false;
    const kept = await this._try(path, async () => {
      if (st.isSymbolicLink()) { this._add({ path, before: { kind: 'link', target: await readlink(path) } }); return true; }
      if (!st.isDirectory() && !st.isFile()) { this._lose(path, 'not an ordinary file'); return false; }
      const size = st.isDirectory() ? await measure(path) : { files: 1, bytes: st.size, cost: cost(st.size), names: 1, linked: [] };
      if (!size) { this._lose(path, `more than ${MAX_FILES} files`); return false; }
      const owner = { mode: st.mode & 0o7777, uid: st.uid, gid: st.gid };
      if (!size.names) { this._add({ path, before: { kind: 'dir', ...owner } }); return true; }
      if (!this._fits(path, size.cost, size.bytes)) return false;
      const { blob, kept: away } = this._blob();
      const state = st.isDirectory()
        ? { kind: 'tree', blob, size: size.bytes, files: size.files, ...owner }
        : await this._fileState(path, st, blob);
      this.cost += size.cost;
      // Said first: if this is interrupted, it is known where it went.
      this._add({ path, before: state });
      // Under its other names it would go on changing, here as well.
      gone = !(st.isFile() && st.nlink > 1) && await rename(path, away).then(() => true, () => false);
      if (gone) {
        for (const file of size.linked) await this._separate(join(away, relative(path, file)));
        return true;
      }
      // Another file system, or something in it is open.
      this._line({ copying: blob });
      try {
        if (st.isFile()) await copyFile(path, away);
        else {
          const left = await copyTree(path, away);
          for (const name of left) this.notes.push(`${visible(join(path, name))} (not an ordinary file)`);
        }
      } catch (err) {
        // Half a copy is none.
        state.kind = 'lost';
        state.why = err.code ?? err.message;
        delete state.blob;
        removeHard(away);
        if (this.mustKeep) {
          // Then nothing is done about it, and so nothing has been.
          this.entries.splice(this.entries.findLastIndex((e) => e.before === state), 1);
          this.cost -= size.cost;
          this._line({ dropped: path });
          throw new CannotKeep(state.why, path);
        }
        this.notes.push(`${visible(path)} (${state.why})`);
        return false;
      }
      this._line({ copied: blob });
      return true;
    });
    // Not what somebody has put there since it was moved away.
    if (!gone) await rm(path, { recursive: true, force: true });
    return kept === true;
  }

  async _separate(file) {
    const alone = `${file}.${randomBytes(4).toString('hex')}`;
    try {
      const st = await lstat(file);
      await copyFile(file, alone, constants.COPYFILE_FICLONE);
      await dress(alone, st);
      await rename(alone, file);
    } catch {
      await rm(alone, { force: true }).catch(() => {});
    }
  }

  /** The end of the call: write down what it has left behind. */
  async finish() {
    if (!this.id) return null;
    let list = this.entries;
    // Several steps on one path come to one, from what was there first to what
    // is there now. Not when a whole folder came, went or was moved: it takes
    // along what is in it, and then only every single step leads back.
    const simple = !list.some((e) => e.move || e.as === 'tree' || e.before.kind === 'tree');
    if (simple) {
      const first = new Map();
      for (const e of list) {
        const had = first.get(e.path);
        if (!had) first.set(e.path, { ...e, times: 1 });
        else if (had.as === 'mode' && e.as !== 'mode') {
          // First its mode, then what is in it: the mode it had was the first one.
          const before = e.before.mode === undefined ? e.before : { ...e.before, mode: had.before.mode };
          first.set(e.path, { ...e, before, times: had.times + 1 });
        } else had.times++;
      }
      list = [...first.values()];
    }
    const hash = list.length <= HASH_FILES;
    const entries = [];
    for (const e of list) {
      // Later steps may have put something in either place.
      if (e.move) { entries.push({ ...e, after: { from: await kindAt(e.move[0]), to: await lookAtMoved(e.move[1]) } }); continue; }
      // A folder that stands where one was deleted counts with what is in it.
      const after = await look(e.path, e.as ?? (e.before.kind === 'tree' ? 'tree' : undefined), hash).catch(() => ({ kind: 'other' }));
      const { times, ...entry } = { ...e, after };
      // A change of what is in a file, and nothing about its mode.
      if (times === 1 && e.before.kind === 'file' && after.kind === 'file' && e.before.mode === after.mode) entry.modeAside = true;
      // A folder first, and something else in the end.
      if (simple && e.as === 'dir' && after.kind !== 'dir') delete entry.as;
      if (!simple || !same(e.before, after)) entries.push(entry);
    }
    // Folders alone are a change if that is all it did, and nothing if it came to nothing.
    if (!entries.length && !this.reverts.length) {
      removeHard(this.dir);
      return null;
    }
    const { id } = this;
    const [head] = readFileSync(join(this.dir, 'log'), 'utf8').split('\n', 1);
    writeFileSync(join(this.dir, 'change.json'), JSON.stringify({ ...JSON.parse(head), reverts: this.reverts, own: this.own, bytes: this.cost, entries }), { mode: 0o600 });
    rmSync(join(this.dir, 'log'), { force: true });
    return id;
  }
}

// ----------------------------------------------------------------- all of them

/** Why something was not taken back. `problems` is a list of { path, why, hopeless }. */
export class UndoConflict extends Error {
  constructor(change, problems) {
    const lines = problems.slice(0, 20).map((p) => `  ${visible(p.path)}: ${p.why}`);
    if (problems.length > 20) lines.push(`  … and ${problems.length - 20} more`);
    super(`Change ${change.id} (${change.tool}) cannot simply be undone:\n${lines.join('\n')}`);
    this.problems = problems;
    this.change = change.id;
  }
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/** An undo and nothing else. A bulk run can hold one next to other things. */
export const isPureUndo = (c) => c.reverts.length > 0 && !c.own;

const everything = () => true;

export class History {
  constructor({ dir, maxBytes = 500 * 1024 * 1024, maxChangeBytes = 100 * 1024 * 1024, days = 7, log = () => {} }) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.maxChangeBytes = maxChangeBytes;
    this.days = days;
    this.log = log;
    // Which run of the program: two sessions of one client have the same name.
    this.process = randomBytes(4).toString('hex');
    // Being recorded by this process.
    this.open = new Set();
    // By id, what a list needs. A finished change does not change any more.
    this.seen = new Map();
    this.pruned = 0;
    this.added = 0;
    this.turn = Promise.resolve();
  }

  /** What was promised to be gone after a while is gone, also when nothing else happens. */
  start() {
    const tidy = () => { try { this.prune(); } catch (err) { this.log(`undo: ${err.message}`); } };
    setTimeout(tidy, 2000).unref();
    this.timer = setInterval(tidy, 3600000);
    this.timer.unref();
  }

  /**
   * Run `work`, and keep what it takes to undo it. `meta` is { user, owner,
   * realm, by, client, tool, summary }. Within a call that is being recorded,
   * it is part of that one. `told(id, notes)` hears what came of it, also when
   * it failed.
   */
  async record(meta, work, { told = () => {} } = {}) {
    if (recorder()) return work(recorder());
    const r = new Recorder(this, meta, this.maxChangeBytes);
    try {
      return await recording.run(r, () => work(r));
    } finally {
      let id = null;
      try {
        id = await r.finish();
        this.added += r.cost;
      } catch (err) {
        this.log(`undo: ${err.message}`);
      }
      this.open.delete(r.id);
      if (id && (Date.now() - this.pruned > 60000 || this.added > this.maxBytes / 20)) {
        try { this.prune(); } catch (err) { this.log(`undo: ${err.message}`); }
        if (!this._ids().includes(id)) {
          id = null;
          r.notes.push('all of it (there is no room for more copies)');
        }
      }
      told(id, r.notes);
    }
  }

  // ------------------------------------------------------------------ reading

  _ids() {
    try {
      return readdirSync(this.dir).filter((n) => ID_RE.test(n)).sort();
    } catch {
      return [];
    }
  }

  /** The whole of one. Null when there is no such change. */
  get(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const dir = join(this.dir, id);
    try {
      return { ...JSON.parse(readFileSync(join(dir, 'change.json'), 'utf8')), complete: true, undone: this._undone(id) };
    } catch { /* not finished, or not there */ }
    try {
      const [head, ...lines] = readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      if (!head?.id) return null;
      const entries = [];
      for (const e of lines) {
        if (e.dropped !== undefined) entries.splice(entries.findLastIndex((x) => x.path === e.dropped), 1);
        else if (e.path !== undefined || e.move) entries.push(e);
      }
      // A copy that was being made when the end came is half a copy.
      const half = new Set(lines.filter((l) => l.copying !== undefined).map((l) => l.copying));
      for (const l of lines) half.delete(l.copied);
      for (const e of entries) if (half.has(e.before?.blob)) e.before = { kind: 'lost', why: 'interrupted while the copy was being made' };
      return { reverts: [], own: true, bytes: entries.reduce((n, e) => n + cost(e.before?.size ?? 0), 0), ...head, entries, complete: false, undone: this._undone(id) };
    } catch {
      return null;
    }
  }

  _undone(id) {
    try {
      return readFileSync(join(this.dir, id, 'undone'), 'utf8') || null;
    } catch {
      return null;
    }
  }

  /** Whether somebody is at it, here or in another process. After a day the number is somebody else's. */
  _busy(c) {
    return this.open.has(c.id) || (!c.complete && c.pid !== process.pid && c.at > Date.now() - DAY && isAlive(c.pid));
  }

  /** Newest first. Without the entries: `files` is how many, `paths` the first few. */
  list(sees = everything) {
    const out = [];
    const ids = this._ids();
    for (const id of ids) {
      let c = this.seen.get(id);
      if (!c) {
        const whole = this.get(id);
        if (!whole || this._busy(whole)) continue;
        const { entries, ...rest } = whole;
        const counted = entries.filter((e) => e.as !== 'dir');
        const shown = counted.length ? counted : entries;
        const verbs = new Set(shown.map(verbOf));
        c = { ...rest, did: verbs.size === 1 ? [...verbs][0] : 'changed', files: shown.length, paths: shown.slice(0, 5).map((e) => (e.move ? `${e.move[0]} -> ${e.move[1]}` : e.path)) };
        if (c.complete) this.seen.set(id, c);
      }
      if (sees(c)) out.push({ ...c, undone: this._undone(id) });
    }
    const there = new Set(ids);
    for (const id of this.seen.keys()) if (!there.has(id)) this.seen.delete(id);
    return out.reverse();
  }

  // ------------------------------------------------------------------- undoing

  /** Which change touched a path after this one, or null. Put together when it is first asked for, and once. */
  _later(change) {
    let index = null;
    const build = () => {
      index = new Map();
      // The oldest last, so that it is the next one that is named.
      for (const c of this.list().filter((x) => x.id > change.id && !x.undone)) {
        for (const e of this.get(c.id)?.entries ?? []) for (const p of e.move ?? [e.path]) index.set(p, c);
      }
    };
    return (path, inside = false) => {
      if (!index) build();
      let c = null;
      // Or a folder it is in.
      for (let p = path; !c; p = dirname(p)) { c = index.get(p) ?? null; if (dirname(p) === p) break; }
      if (!c && inside) for (const [p, x] of index) if (isInside(path, p)) { c = x; break; }
      return c;
    };
  }

  /** What stands in the way of taking this change back. `sees` says which others may be named. */
  async check(change, { sees = everything } = {}) {
    const problems = [];
    const later = this._later(change);
    const by = (path, inside) => {
      const c = later(path, inside);
      if (!c) return 'changed since, not by these tools';
      return sees(c) ? `changed again since, by ${c.id} (${c.tool})` : 'changed again since';
    };
    const own = change.entries.flatMap((e) => e.move ?? [e.path]);
    const elsewhere = (path) => {
      let is;
      try { is = canon(path) === path; } catch { is = false; }
      // A folder on the way may itself be part of this change, and then it is
      // put right first.
      return !is && !own.some((p) => p !== path && isInside(p, path));
    };
    for (const e of change.entries) {
      const astray = (e.move ?? [e.path]).find(elsewhere);
      if (astray) { problems.push({ path: astray, why: 'a folder on the way to it is a link now, to somewhere else', hopeless: true }); continue; }
      if (e.move) {
        const [from, to] = e.move;
        const was = e.after ?? { from: 'none', to: null };
        const there = await statOf(to);
        // What was done to it by hand goes back with it; what was done with
        // these tools can be taken back first.
        if (!there) { if (was.to?.kind !== 'none') problems.push({ path: to, why: 'is not there any more, so it cannot be moved back', hopeless: true }); } else if (was.to && (was.to.self !== selfOf(there) || later(to, true)) && !await isStill(to, was.to, true)) problems.push({ path: to, why: by(to, true) });
        if (await kindAt(from) !== was.from) problems.push({ path: from, why: was.from === 'none' ? 'there is something at its old place' : by(from) });
        continue;
      }
      if (e.before.kind === 'lost') { problems.push({ path: e.path, why: `no copy was kept: ${e.before.why}`, hopeless: true }); continue; }
      if (e.before.blob !== undefined && !await statOf(join(this.dir, change.id, e.before.blob))) { problems.push({ path: e.path, why: 'the copy is gone', hopeless: true }); continue; }
      if (e.as === 'dir') continue;
      if (!e.after) problems.push({ path: e.path, why: 'the call was interrupted, so what it left behind is not known' });
      else if (!await isStill(e.path, e.after, e.before.kind === 'file' && !e.modeAside)) problems.push({ path: e.path, why: by(e.path, e.after.kind === 'tree') });
    }
    return problems;
  }

  /** Whose turn it is, to undo everything from `id` on: newest first. */
  since(id, sees = everything) {
    const range = this.list(sees).filter((c) => c.id >= id);
    if (!range.some((c) => c.id === id)) return null;
    const all = this.list();
    const inRange = new Set(range.map((c) => c.id));
    const undone = new Set(all.filter((c) => c.undone).map((c) => c.id));
    const known = new Map(all.map((c) => [c.id, c]));
    // The same as _activate() and _deactivate(), on paper.
    const activate = (x) => { undone.delete(x); for (const r of known.get(x)?.reverts ?? []) deactivate(r); };
    const deactivate = (x) => { undone.add(x); for (const r of [...(known.get(x)?.reverts ?? [])].reverse()) activate(r); };
    const plan = [];
    for (const c of range) {
      if (undone.has(c.id)) continue;
      // One that was undone within that time, and the undoing, cancel out.
      if (isPureUndo(c) && c.reverts.every((r) => inRange.has(r))) continue;
      plan.push(c);
      // What that one had taken back is there again after this, and is next.
      deactivate(c.id);
    }
    return plan;
  }

  /**
   * Take changes back, in the order given. Each is taken back as a whole or not
   * at all; the first one that is in the way ends it. `guard(path)` throws for
   * a path the caller may not write to. Resolves to { id, undone, left, notes }:
   * the change that this is, what it took back, which paths it left alone, and
   * what could not be kept of what it replaced.
   */
  revert(ids, options = {}) {
    // One after the other: between looking and doing there must be nobody else.
    const run = this.turn.then(() => this._revert(ids, options));
    this.turn = run.catch(() => {});
    return run;
  }

  async _revert(ids, { force = false, guard = () => {}, sees = everything, meta = {} }) {
    const undone = [];
    const left = [];
    let by = null;
    let notes = [];
    let failure = null;
    await this.record({ ...meta, tool: 'undo', summary: `undo ${ids.join(', ')}`.slice(0, 300) }, async (r) => {
      // Room for several changes at once, but not for everybody's.
      r.limit = Math.max(r.limit, this.maxBytes / 2);
      notes = r.notes;
      r.reverting = true;
      try {
        for (const id of ids) {
          left.push(...await this._revertOne(id, r, { force, guard, sees }));
          by = r.id;
          undone.push(id);
        }
      } catch (err) {
        failure = err;
        by = r.id;
      } finally {
        r.reverting = false;
        r.mustKeep = false;
      }
    });
    if (failure) throw Object.assign(failure, { done: undone, by });
    return { id: by, undone, left, notes };
  }

  async _revertOne(id, r, { force, guard, sees }) {
    const change = this.get(id);
    if (!change) throw new Error(`There is no change ${visible(id)}, or it was too long ago.`);
    const already = (x) => new Error(`Change ${id} was undone already, by ${x}. To have it back, undo ${x}.`);
    if (change.undone) throw already(change.undone);
    for (const e of change.entries) for (const path of e.move ?? [e.path]) guard(path);
    const problems = await this.check(change, { sees });
    if (problems.length && !force) throw new UndoConflict(change, problems);
    const hopeless = new Set(problems.filter((p) => p.hopeless).map((p) => p.path));
    const steps = [...change.entries].reverse().filter((e) => !(e.move ?? [e.path]).some((p) => hopeless.has(p)));

    // What is there now is not what this change left there, so it is all there
    // is of it. It is kept, or it stays.
    if (problems.length) {
      let need = r.cost;
      for (const path of new Set(steps.map((e) => (e.move ? e.move[0] : e.path)))) {
        const st = await statOf(path);
        const size = !st ? 0 : st.isDirectory() ? (await measure(path))?.cost ?? Infinity : cost(st.size);
        need += size;
        if (need > r.limit) throw new Error(`What is at ${visible(path)} now is too large to be kept, so undoing this would lose it for good. Nothing of it was touched. Move it out of the way first.`);
      }
    }

    // From here on it leaves a trace, so that it has a name.
    r._open();
    const mark = join(this.dir, id, 'undone');
    try {
      // Another process may have come to the same point.
      writeFileSync(mark, r.id, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') throw already(this._undone(id));
      throw err;
    }
    r.mustKeep = problems.length > 0;
    const until = r.entries.length;
    try {
      for (const e of steps) await this._put(id, e, guard, r);
    } catch (err) {
      rmSync(mark, { force: true });
      if (r.entries.length === until) throw new Error(`Change ${id} could not be undone, and nothing of it was touched: ${err.message}`);
      throw new Error(`Undoing ${id} stopped halfway: ${err.message}\nTo go back to before the undo, undo ${r.id}.`);
    }
    r.mustKeep = false;
    r.reverts.push(id);
    // At once: if this was an undo, what it had taken back is next.
    this._deactivate(id, r.id);
    return hopeless;
  }

  /** Make one path what it was. */
  async _put(id, e, guard, r) {
    // Again, and right before it is done: looking at everything took a while.
    const allowed = (path) => {
      guard(path);
      if (canon(path) !== path) throw new Error(`a folder on the way to ${visible(path)} is a link now, to somewhere else`);
      return path;
    };
    for (const path of e.move ?? [e.path]) allowed(path);

    if (e.move) {
      const [from, to] = e.move;
      if (!await isCaseChange(to, from) && await statOf(from)) await discard(from);
      await makeDir(dirname(from));
      try {
        await rename(to, from);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        this._tell(r, from, await copyTree(to, from));
        await rm(to, { recursive: true, force: true });
      }
      await didMove(to, from);
      return;
    }

    const { path, before } = e;
    const now = await statOf(path);
    if (before.kind === 'mode') {
      if (!now) return;
      await willChangeMode(path);
      await chmod(path, before.mode);
      return;
    }
    if (e.as === 'dir') {
      // Only a folder of its own making, and only if nothing else has moved in.
      if (now?.isDirectory() && !(await readdir(path)).length) await discard(path);
      return;
    }
    if (before.kind === 'none') { if (now) await discard(path); return; }
    const kept = before.blob === undefined ? null : join(this.dir, id, before.blob);
    if (before.kind === 'file') { await this._putFile(kept, e, now, () => realPathOf(allowed(path))); return; }

    if (before.kind === 'tree') await assertRoom(dirname(path), before.size);
    let merge = false;
    if (now) {
      try {
        await discard(path);
      } catch (err) {
        // Something in it cannot be deleted; it could not be then, either.
        if (err instanceof CannotKeep || before.kind !== 'tree' || !(await statOf(path))?.isDirectory()) throw err;
        merge = true;
      }
    }
    await makeDir(dirname(path));
    allowed(path);
    switch (before.kind) {
      case 'link':
        await willCreateTree(path);
        await symlink(before.target, path);
        break;
      case 'dir':
        await makeDir(path, { mode: 0o700 });
        if (isRoot() && before.uid !== undefined) await lchown(path, before.uid, before.gid).catch(() => {});
        await chmod(path, before.mode).catch(() => {});
        break;
      case 'tree':
        await willCreateTree(path);
        this._tell(r, path, await copyTree(kept, path, { merge }));
        break;
      default: break;
    }
  }

  _tell(r, path, left) {
    for (const name of left) r.notes.push(`${visible(join(path, name))} (not an ordinary file, so it is not back)`);
  }

  /**
   * Put a file back into the file that is there, if there is one: it keeps its
   * owner and its other names. It is emptied only when it is certain that it
   * can be written, that it is the right one, and that there is room.
   */
  async _putFile(kept, e, now, where) {
    const { path, before } = e;
    await assertRoom(dirname(path), before.size - (now?.isFile() ? now.size : 0));
    if (now?.isFile()) await willWrite(path);
    else if (now) await discard(path);
    const isNew = !now?.isFile();
    if (isNew) {
      await makeDir(dirname(path));
      await willWrite(path);
    }
    const flags = constants.O_WRONLY | constants.O_CREAT;
    const file = await open(path, flags, 0o600).catch(async (err) => {
      // Read-only, but ours.
      if (isNew || (err.code !== 'EACCES' && err.code !== 'EPERM')) throw err;
      await chmod(path, (now.mode & 0o7777) | 0o200);
      return open(path, flags);
    });
    try {
      await assertSame(file, where);
      await file.truncate(0);
      for await (const chunk of createReadStream(kept)) await file.writeFile(chunk);
      if (isNew && isRoot()) await file.chown(before.uid, before.gid).catch(() => {});
      // Its mode was not what the change was about: then it stays as it is now.
      const mode = isNew || !e.modeAside ? before.mode : now.mode & 0o7777;
      await file.chmod(mode).catch(() => {});
    } finally {
      await file.close();
    }
  }

  // What an undo has taken back is in force again once the undo is undone. In
  // the opposite order, as with the files: it may have taken back both another
  // undo and what that one had undone.
  _deactivate(id, by) {
    try { writeFileSync(join(this.dir, id, 'undone'), by, { mode: 0o600 }); } catch { return; }
    for (const r of [...(this.get(id)?.reverts ?? [])].reverse()) this._activate(r);
  }

  _activate(id) {
    rmSync(join(this.dir, id, 'undone'), { force: true });
    for (const r of this.get(id)?.reverts ?? []) this._deactivate(r, id);
  }

  // ------------------------------------------------------------------- showing

  /**
   * What a change did, as text: a diff where there is one to show. The new side
   * is the file as it is now. `guard(path)` throws for a path that may not be read.
   */
  async describe(change, { cwd = null, guard = () => {}, maxFiles = 50 } = {}) {
    const name = (p) => { const rel = cwd ? relative(cwd, p) : p; return visible(rel && !rel.startsWith('..') ? rel : p); };
    const out = [];
    for (const e of change.entries.slice(0, maxFiles)) {
      if (e.move) { out.push(`moved ${name(e.move[0])} -> ${name(e.move[1])}`); continue; }
      guard(e.path);
      const { before, after } = e;
      if (e.as === 'dir') { out.push(`created folder ${name(e.path)}`); continue; }
      if (before.kind === 'lost') { out.push(`changed ${name(e.path)}; no copy was kept: ${before.why}`); continue; }
      if (before.kind === 'mode') { out.push(`mode of ${name(e.path)}: ${before.mode.toString(8)} -> ${after?.mode?.toString(8) ?? '?'}`); continue; }
      if (before.kind === 'tree') { out.push(`deleted folder ${name(e.path)} (${before.files} file(s), ${megabytes(before.size)})`); continue; }
      if (before.kind === 'dir') { out.push(`deleted empty folder ${name(e.path)}`); continue; }
      if (e.as === 'tree') { out.push(`created folder ${name(e.path)}`); continue; }
      const verb = verbOf(e);
      if (before.kind === 'link' || after?.kind === 'link') { out.push(`${verb} link ${name(e.path)} -> ${visible(before.target ?? after.target)}`); continue; }
      const again = after && !await isStill(e.path, after).catch(() => false) ? ' (it was changed again since; shown as it is now)' : '';
      const [a, b] = await Promise.all([
        before.kind === 'none' ? '' : text(join(this.dir, change.id, before.blob)),
        verb === 'deleted' ? '' : text(e.path),
      ]);
      if (a === null || b === null) { out.push(`${verb} ${name(e.path)}${before.size !== undefined ? `, ${megabytes(before.size)} before` : ''}: not text, or too long to compare${again}`); continue; }
      if (!a || !b) {
        // Next to nothing at all, every line is new, or gone.
        const lines = toLines(a || b).filter((l, i, all) => l || i < all.length - 1);
        const sign = a ? '-' : '+';
        out.push(`${verb} ${name(e.path)}: ${lines.length} line(s)${again}\n${lines.slice(0, 200).map((l) => sign + l).join('\n')}${lines.length > 200 ? `\n… ${lines.length - 200} more` : ''}`.trimEnd());
        continue;
      }
      const s = diffStats(a, b);
      const mode = before.mode !== undefined && after?.mode !== undefined && before.mode !== after.mode ? `, mode ${before.mode.toString(8)} -> ${after.mode.toString(8)}` : '';
      out.push(`${verb} ${name(e.path)}: +${s.added} -${s.removed}${mode}${again}\n${unifiedDiff(a, b, { aName: name(e.path), bName: name(e.path), context: 2 })}`.trimEnd());
    }
    if (change.entries.length > maxFiles) out.push(`… and ${change.entries.length - maxFiles} more`);
    return out.join('\n');
  }

  // -------------------------------------------------------------------- room

  _drop(id) {
    try {
      removeHard(join(this.dir, id));
      this.seen.delete(id);
      return true;
    } catch (err) {
      this.log(`undo: the copies of ${id} could not be deleted: ${err.message}`);
      return false;
    }
  }

  /** Drop what is too old, then what is too much — of whoever has the most, so that nobody pushes out somebody else's. */
  prune() {
    this.pruned = Date.now();
    this.added = 0;
    const old = Date.now() - this.days * DAY;
    // What cannot be read cannot be undone either. A day, in case it is being written.
    for (const id of this._ids()) {
      const at = parseInt(id, 36);
      if (at < Math.max(old, Date.now() - DAY) && !this.open.has(id) && (at < old || !(this.seen.has(id) || this.get(id)))) this._drop(id);
    }
    const left = this.list().filter((c) => c.at >= old || !this._drop(c.id)).reverse();
    const total = () => left.reduce((n, c) => n + c.bytes, 0);
    while (left.length > 1 && (total() > this.maxBytes || left.length > MAX_CHANGES)) {
      const by = new Map();
      for (const c of left) by.set(c.user, (by.get(c.user) ?? 0) + (left.length > MAX_CHANGES ? 1 : c.bytes));
      const [most] = [...by].sort((x, y) => y[1] - x[1])[0];
      const [c] = left.splice(left.findIndex((x) => x.user === most), 1);
      this._drop(c.id);
    }
  }

  /** Forget all of it, but for what is being recorded right now. */
  clear() {
    let n = 0;
    for (const id of this._ids()) {
      const c = this.get(id);
      if (this.open.has(id) || (c && this._busy(c))) continue;
      if (this._drop(id)) n++;
    }
    return n;
  }

  usage() {
    const all = this.list();
    return { changes: all.length, bytes: all.reduce((n, c) => n + c.bytes, 0) };
  }
}

/** Throw when there is no room for this much more. Where that cannot be asked, there is. */
async function assertRoom(dir, bytes) {
  if (bytes <= 0 || !fsp.statfs) return;
  let at = dir;
  while (!await statOf(at) && dirname(at) !== at) at = dirname(at);
  const fs = await fsp.statfs(at).catch(() => null);
  if (fs && fs.bavail * fs.bsize < bytes) throw new Error(`there is no room for it on the disk (${megabytes(bytes)})`);
}

/** A file as text, or null when it is not, or too long to be compared line by line. */
async function text(path) {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const buf = await readFile(path);
    return buf.includes(0) ? null : buf.toString('utf8');
  } catch {
    return null;
  }
}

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
import { createHash } from 'node:crypto';
import { appendFileSync, constants, createReadStream, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, chown, copyFile, cp, lchown, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, symlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { diffStats, unifiedDiff } from './diff.js';
import { overlaps, realPathOf } from './guards.js';

/** Files up to this size are compared by content, larger ones by size and time. */
const HASH_MAX = 64 * 1024 * 1024;
/** More than this many files in one call are not compared by content either. */
const HASH_FILES = 500;
/** The same for what is in a folder that was made in one go. */
const TREE_MAX = 256 * 1024 * 1024;
const TREE_FILES = 20000;
const MAX_FILES = 50000;
const MAX_CHANGES = 1000;
const ID_RE = /^[a-z0-9]{6,12}$/;
const DAY = 86400000;

const recording = new AsyncLocalStorage();
const recorder = () => recording.getStore() ?? null;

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

/** Delete a file or a folder with everything in it. Says whether a copy is kept. */
export async function discard(abs) {
  if (recorder()) return recorder().discard(abs);
  await rm(abs, { recursive: true, force: true });
  return false;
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
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('error', reject).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex')));
  });
}

/** How big a folder is, and a mark that changes when anything in it does. Null when it is too much. */
async function measure(root) {
  const lines = [];
  let bytes = 0;
  let files = 0;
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
      files++;
      bytes += st.isFile() ? st.size : 0;
      lines.push(`${rel}\0${st.isFile() ? 'f' : 'o'}\0${st.size}\0${Math.floor(st.mtimeMs / 1000)}`);
    }
    return true;
  };
  if (!await walk(root, '')) return null;
  return { files, bytes, mark: createHash('sha256').update(lines.sort().join('\n')).digest('hex') };
}

const kindAt = async (path) => {
  const st = await statOf(path);
  return !st ? 'none' : st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'link' : 'file';
};

/** What is at a path now, in the terms a change is written down in. `as` is what it is compared to. */
async function look(path, as, withHash = true) {
  const st = await statOf(path);
  if (as === 'mode') return st ? { kind: 'mode', mode: st.mode & 0o7777 } : { kind: 'none' };
  if (!st) return { kind: 'none' };
  if (st.isSymbolicLink()) return { kind: 'link', target: await readlink(path) };
  if (st.isDirectory()) {
    if (as !== 'tree') return { kind: 'dir' };
    return { kind: 'tree', mark: (await measure(path))?.mark ?? null, ...(withHash ? { content: await contentOf(path) } : {}) };
  }
  if (!st.isFile()) return { kind: 'other' };
  return { kind: 'file', size: st.size, mtimeMs: st.mtimeMs, ...(withHash && st.size <= HASH_MAX ? { hash: await hashFile(path) } : {}) };
}

/** What is in a folder, whenever it was written. Null when that is too much to read. */
async function contentOf(root) {
  const size = await measure(root);
  if (!size || size.bytes > TREE_MAX || size.files > TREE_FILES) return null;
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

/** Whether a path is still what it was left as. */
async function isStill(path, was) {
  const now = await look(path, was.kind, false);
  if (now.kind !== was.kind) return false;
  switch (was.kind) {
    case 'file':
      if (now.size !== was.size) return false;
      // Rewritten with the same content is the same.
      return now.mtimeMs === was.mtimeMs || (Boolean(was.hash) && was.hash === await hashFile(path));
    case 'link': return now.target === was.target;
    case 'tree': return (was.mark !== null && now.mark === was.mark) || (Boolean(was.content) && was.content === await contentOf(path));
    case 'mode': return now.mode === was.mode;
    default: return true;
  }
}

const same = (a, b) => a.kind === b.kind && (a.kind === 'none' || a.kind === 'dir'
  || (a.kind === 'file' && Boolean(a.hash) && a.hash === b.hash)
  || (a.kind === 'link' && a.target === b.target) || (a.kind === 'mode' && a.mode === b.mode));

/** Copy a folder, or move it where rename() cannot. Made by root, everything would be root's. */
async function copyTree(from, to) {
  await cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  if (process.getuid?.() !== 0) return;
  const own = async (a, b) => {
    const st = await lstat(a);
    await lchown(b, st.uid, st.gid).catch(() => {});
    if (st.isDirectory()) for (const name of await readdir(a)) await own(join(a, name), join(b, name));
  };
  await own(from, to);
}

/** In a word, what happened to a path. */
function verbOf(e) {
  if (e.move) return 'moved';
  if (e.as === 'dir' || (e.before.kind === 'none' && e.as !== 'mode')) return 'created';
  return e.after?.kind === 'none' && e.as !== 'mode' ? 'deleted' : 'changed';
}

const megabytes = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${Math.round(n / 1024 / 1024)} MB`);

// ------------------------------------------------------------------ one call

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
    this.bytes = 0;
    this.blobs = 0;
    this.id = null;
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

  /** Do the bookkeeping, and go on without if it cannot be done. */
  async _try(path, work) {
    // Its own folder is not something it can keep a copy of.
    if (overlaps(path, this.history.dir)) {
      if (!realPathOf(path).startsWith(realPathOf(this.history.dir))) this.notes.push(`${path} (the copies themselves are in it)`);
      return false;
    }
    try {
      return await work();
    } catch (err) {
      this._lose(path, err.code ?? err.message);
      return false;
    }
  }

  _lose(path, why) {
    this.notes.push(`${path} (${why})`);
    try {
      this._add({ path, before: { kind: 'lost', why } });
    } catch { /* then there is no place for any of it, and that is what the note says */ }
  }

  _fits(path, size) {
    if (this.bytes + size <= this.limit) return true;
    this._lose(path, `${megabytes(size)}, more than is kept for one change`);
    return false;
  }

  async willWrite(abs) {
    // Writing goes through a link, to what it points at.
    const path = realPathOf(abs);
    if (this.known.has(path)) return;
    this.known.add(path);
    await this._try(path, async () => {
      const st = await statOf(path);
      if (!st) { this._add({ path, before: { kind: 'none' } }); return; }
      if (!st.isFile() || !this._fits(path, st.size)) return;
      this._open();
      const blob = String(this.blobs++);
      const kept = join(this.dir, blob);
      await copyFile(path, kept, constants.COPYFILE_FICLONE);
      await chmod(kept, 0o600);
      this.bytes += st.size;
      this._add({ path, before: await this._fileState(kept, st, blob) });
    });
  }

  async willPut(path) {
    if (this.known.has(path)) return;
    this.known.add(path);
    await this._try(path, async () => {
      const st = await statOf(path);
      if (!st) this._add({ path, before: { kind: 'none' } });
      else if (st.isSymbolicLink()) this._add({ path, before: { kind: 'link', target: await readlink(path) } });
      else { this.known.delete(path); await this.willWrite(path); }
    });
  }

  async _fileState(kept, st, blob) {
    return { kind: 'file', blob, size: st.size, mode: st.mode & 0o7777, uid: st.uid, gid: st.gid, ...(st.size <= HASH_MAX ? { hash: await hashFile(kept) } : {}) };
  }

  async willCreateTree(abs) {
    const path = realPathOf(abs);
    await this._try(path, () => this._add({ path, before: { kind: 'none' }, as: 'tree' }));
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
    await this._try(to, () => this._add({ move: [from, to] }));
  }

  async makeDir(abs, options) {
    const missing = [];
    for (let d = abs; !await statOf(d); d = dirname(d)) {
      missing.unshift(d);
      if (dirname(d) === d) break;
    }
    await mkdir(abs, { ...options, recursive: true });
    for (const path of missing) await this._try(path, () => this._add({ path, before: { kind: 'none' }, as: 'dir' }));
  }

  /** Delete by putting it away, which for a large folder is also the quicker way. */
  async discard(path) {
    const st = await statOf(path);
    if (!st) return false;
    this.known.clear();
    const kept = await this._try(path, async () => {
      if (st.isSymbolicLink()) { this._add({ path, before: { kind: 'link', target: await readlink(path) } }); return true; }
      const size = st.isDirectory() ? await measure(path) : { files: 1, bytes: st.size };
      if (st.isDirectory() && size && !size.files && !(await readdir(path)).length) { this._add({ path, before: { kind: 'dir', mode: st.mode & 0o7777 } }); return true; }
      if (!st.isDirectory() && !st.isFile()) return false;
      if (!size) { this._lose(path, `more than ${MAX_FILES} files`); return false; }
      if (!this._fits(path, size.bytes)) return false;
      this._open();
      const blob = String(this.blobs++);
      const away = join(this.dir, blob);
      const state = st.isDirectory()
        ? { kind: 'tree', blob, size: size.bytes, files: size.files, mode: st.mode & 0o7777 }
        : await this._fileState(path, st, blob);
      this.bytes += size.bytes;
      // Said first: if this is interrupted, it is known where it went.
      this._add({ path, before: state });
      try {
        await rename(path, away);
      } catch {
        // Another file system, or something in it is open.
        try {
          await copyTree(path, away);
        } catch (err) {
          // Half a copy is none.
          state.kind = 'lost';
          state.why = err.code ?? err.message;
          this.notes.push(`${path} (${state.why})`);
          return false;
        }
      }
      return true;
    });
    await rm(path, { recursive: true, force: true });
    return kept === true;
  }

  /** The end of the call: write down what it has left behind. */
  async finish() {
    if (!this.id) return null;
    this.history.open.delete(this.id);
    let list = this.entries;
    // Several steps on one path come to one, from what was there first to what
    // is there now. Not when a whole folder came, went or was moved: it takes
    // along what is in it, and then only every single step leads back.
    if (!list.some((e) => e.move || e.as === 'tree' || e.before.kind === 'tree')) {
      const first = new Map();
      for (const e of list) {
        const key = `${e.as === 'mode' ? 'mode' : 'content'} ${e.path}`;
        if (!first.has(key)) first.set(key, e);
      }
      list = [...first.values()];
    }
    const withHash = list.length <= HASH_FILES;
    const entries = [];
    for (const e of list) {
      // Later steps may have put something in either place.
      if (e.move) { entries.push({ ...e, after: { from: await kindAt(e.move[0]), to: await kindAt(e.move[1]) } }); continue; }
      // A folder that stands where one was deleted counts with what is in it.
      const after = await look(e.path, e.as ?? (e.before.kind === 'tree' ? 'tree' : undefined), withHash).catch(() => ({ kind: 'other' }));
      if (list === this.entries || !same(e.before, after)) entries.push({ ...e, after });
    }
    // Folders alone are a change if that is all it did, and nothing if it came to nothing.
    if (!entries.length && !this.reverts.length) {
      rmSync(this.dir, { recursive: true, force: true });
      return null;
    }
    const { id } = this;
    const [head] = readFileSync(join(this.dir, 'log'), 'utf8').split('\n', 1);
    writeFileSync(join(this.dir, 'change.json'), JSON.stringify({ ...JSON.parse(head), reverts: this.reverts, bytes: this.bytes, entries }), { mode: 0o600 });
    rmSync(join(this.dir, 'log'), { force: true });
    return id;
  }
}

// ----------------------------------------------------------------- all of them

/** Why something was not taken back. `problems` is a list of { path, why }. */
export class UndoConflict extends Error {
  constructor(change, problems, done = []) {
    const lines = problems.slice(0, 20).map((p) => `  ${p.path}: ${p.why}`);
    if (problems.length > 20) lines.push(`  … and ${problems.length - 20} more`);
    super(`Change ${change.id} (${change.tool}) cannot simply be undone:\n${lines.join('\n')}`);
    this.problems = problems;
    this.change = change.id;
    this.done = done;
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

export class History {
  constructor({ dir, maxBytes = 500 * 1024 * 1024, maxChangeBytes = 100 * 1024 * 1024, days = 7, log = () => {} }) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.maxChangeBytes = maxChangeBytes;
    this.days = days;
    this.log = log;
    // Being recorded by this process.
    this.open = new Set();
    // By id, what a list needs. A finished change does not change any more.
    this.seen = new Map();
    this.pruned = 0;
    this.added = 0;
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
   * client, tool, summary }. Within a call that is being recorded, it is part
   * of that one. `told(id, notes)` hears what came of it, also when it failed.
   */
  async record(meta, work, { told = () => {}, limit = this.maxChangeBytes } = {}) {
    if (recorder()) return work(recorder());
    const r = new Recorder(this, meta, limit);
    try {
      return await recording.run(r, () => work(r));
    } finally {
      let id = null;
      try {
        id = await r.finish();
        this.added += r.bytes;
        if (id && (Date.now() - this.pruned > 60000 || this.added > this.maxBytes / 20)) this.prune();
      } catch (err) {
        this.log(`undo: ${err.message}`);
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
    if (!ID_RE.test(String(id))) return null;
    const dir = join(this.dir, id);
    try {
      return { ...JSON.parse(readFileSync(join(dir, 'change.json'), 'utf8')), complete: true, undone: this._undone(id) };
    } catch { /* not finished, or not there */ }
    try {
      const [head, ...entries] = readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      if (!head?.id) return null;
      return { reverts: [], bytes: entries.reduce((n, e) => n + (e.before?.size ?? 0), 0), ...head, entries, complete: false, undone: this._undone(id) };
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

  /** Newest first. Without the entries: `files` is how many, `paths` the first few. */
  list(visible = () => true) {
    const out = [];
    const ids = this._ids();
    for (const id of ids) {
      let c = this.seen.get(id);
      if (!c) {
        const whole = this.get(id);
        if (!whole) continue;
        const { entries, ...rest } = whole;
        const counted = entries.filter((e) => e.as !== 'dir');
        const shown = counted.length ? counted : entries;
        const verbs = new Set(shown.map(verbOf));
        c = { ...rest, did: verbs.size === 1 ? [...verbs][0] : 'changed', files: shown.length, paths: shown.slice(0, 5).map((e) => (e.move ? `${e.move[0]} -> ${e.move[1]}` : e.path)) };
        if (c.complete) this.seen.set(id, c);
        // Somebody is at it, here or in another process.
        // After a day the number is somebody else's.
        else if (this.open.has(id) || (c.pid !== process.pid && c.at > Date.now() - DAY && isAlive(c.pid))) continue;
      }
      if (visible(c)) out.push({ ...c, undone: this._undone(id) });
    }
    const there = new Set(ids);
    for (const id of this.seen.keys()) if (!there.has(id)) this.seen.delete(id);
    return out.reverse();
  }

  // ------------------------------------------------------------------- undoing

  /** What stands in the way of taking this change back. */
  async check(change) {
    const problems = [];
    const later = this.list().filter((c) => c.id > change.id && !c.undone);
    const by = (path) => {
      const c = later.find((x) => this.get(x.id)?.entries.some((e) => (e.move ? e.move.includes(path) : e.path === path)));
      return c ? `changed again since, by ${c.id} (${c.tool})` : 'changed since, not by these tools';
    };
    for (const e of change.entries) {
      if (e.move) {
        const [from, to] = e.move;
        const was = e.after ?? { from: 'none', to: null };
        const now = { from: await kindAt(from), to: await kindAt(to) };
        if (now.to === 'none' && was.to !== 'none') problems.push({ path: to, why: 'is not there any more, so it cannot be moved back', hopeless: true });
        else if (was.to && now.to !== was.to) problems.push({ path: to, why: 'there is something else there now' });
        if (now.from !== was.from) problems.push({ path: from, why: was.from === 'none' ? 'there is something at its old place' : by(from) });
        continue;
      }
      if (e.before.kind === 'lost') { problems.push({ path: e.path, why: `no copy was kept: ${e.before.why}`, hopeless: true }); continue; }
      if (e.before.blob !== undefined && !await statOf(join(this.dir, change.id, e.before.blob))) { problems.push({ path: e.path, why: 'the copy is gone', hopeless: true }); continue; }
      if (e.as === 'dir') continue;
      if (!e.after) problems.push({ path: e.path, why: 'the call was interrupted, so what it left behind is not known' });
      else if (!await isStill(e.path, e.after)) problems.push({ path: e.path, why: by(e.path) });
    }
    return problems;
  }

  /** Whose turn it is, to undo everything from `id` on: newest first. */
  since(id, visible = () => true) {
    const all = this.list(visible);
    const from = all.find((c) => c.id === id);
    if (!from) return null;
    const range = all.filter((c) => c.id >= from.id);
    const inRange = new Set(range.map((c) => c.id));
    const undone = new Set(all.filter((c) => c.undone).map((c) => c.id));
    const known = new Map(all.map((c) => [c.id, c]));
    // The same as _activate() and _deactivate(), on paper.
    const activate = (id) => { undone.delete(id); for (const r of known.get(id)?.reverts ?? []) deactivate(r); };
    const deactivate = (id) => { undone.add(id); for (const r of [...(known.get(id)?.reverts ?? [])].reverse()) activate(r); };
    const plan = [];
    for (const c of range) {
      if (undone.has(c.id)) continue;
      // One that was undone within that time, and the undoing, cancel out.
      if (c.reverts.length && c.reverts.every((r) => inRange.has(r))) continue;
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
   * the change that this is, what it took back, and which paths it left alone.
   */
  async revert(ids, { force = false, guard = () => {}, meta }) {
    const undone = [];
    let by = null;
    let notes = [];
    const left = [];
    let failure = null;
    await this.record({ ...meta, tool: 'undo', summary: `undo ${ids.join(', ')}`.slice(0, 300) }, async (r) => {
      r.limit = this.maxBytes;
      notes = r.notes;
      for (const id of ids) {
        const change = this.get(id);
        try {
          if (!change) throw new Error(`There is no change ${id}, or it was too long ago.`);
          if (change.undone) throw new Error(`Change ${id} was undone already, by ${change.undone}. To have it back, undo ${change.undone}.`);
          for (const e of change.entries) for (const path of e.move ?? [e.path]) guard(path);
          const problems = await this.check(change);
          if (problems.length && !force) throw new UndoConflict(change, problems);
          const hopeless = new Set(problems.filter((p) => p.hopeless).map((p) => p.path));
          const skipped = [];
          // From here on it leaves a trace, so that it has a name.
          r._open();
          by = r.id;
          try {
            for (const e of [...change.entries].reverse()) {
              const path = e.move ? e.move[1] : e.path;
              if (hopeless.has(path)) skipped.push(path); else await this._put(change.id, e);
            }
          } catch (err) {
            throw new Error(`Undoing ${id} stopped halfway: ${err.message}. To go back to before the undo, undo ${by}.`);
          }
          for (const path of new Set(skipped)) left.push(path);
          r.reverts.push(id);
          undone.push(id);
          // At once: if this was an undo, what it had taken back is next.
          this._deactivate(id, by);
        } catch (err) {
          failure = err;
          break;
        }
      }
    });
    if (failure) throw Object.assign(failure, { done: undone, by });
    return { id: by, undone, left, notes };
  }

  /** Make one path what it was. */
  async _put(id, e) {
    if (e.move) {
      const [from, to] = e.move;
      if (await statOf(from)) await discard(from);
      await makeDir(dirname(from));
      try {
        await rename(to, from);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await copyTree(to, from);
        await rm(to, { recursive: true, force: true });
      }
      await didMove(to, from);
      return;
    }
    const { path, before } = e;
    if (before.kind === 'mode') { await willChangeMode(path); await chmod(path, before.mode); return; }
    if (e.as === 'dir') {
      // Only a folder of its own making, and only if nothing else has moved in.
      const st = await statOf(path);
      if (st?.isDirectory() && !(await readdir(path)).length) await discard(path);
      return;
    }
    const now = await statOf(path);
    if (before.kind === 'none') { if (now) await discard(path); return; }
    if (before.kind === 'file' && now?.isFile()) await willWrite(path);
    else if (now) await discard(path);
    await makeDir(dirname(path));
    const kept = before.blob === undefined ? null : join(this.dir, id, before.blob);
    switch (before.kind) {
      case 'file':
        await willWrite(path);
        try {
          await copyFile(kept, path, constants.COPYFILE_FICLONE);
        } catch (err) {
          if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
          // Read-only. It was kept a moment ago, so it can go.
          await rm(path, { force: true });
          await copyFile(kept, path);
        }
        await chmod(path, before.mode).catch(() => {});
        // A file that is made anew belongs to whoever makes it.
        if (!now && process.getuid?.() === 0) await chown(path, before.uid, before.gid).catch(() => {});
        break;
      case 'link':
        await willCreateTree(path);
        await symlink(before.target, path);
        break;
      case 'dir':
        await makeDir(path, { mode: before.mode });
        break;
      case 'tree':
        await willCreateTree(path);
        await copyTree(kept, path);
        break;
      default: break;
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
    const name = (p) => { const rel = cwd ? relative(cwd, p) : p; return rel && !rel.startsWith('..') ? rel : p; };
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
      if (before.kind === 'link' || after?.kind === 'link') { out.push(`${verb} link ${name(e.path)} -> ${before.target ?? after.target}`); continue; }
      const moved = after && !await isStill(e.path, after).catch(() => false) ? ' (it was changed again since; shown as it is now)' : '';
      const [a, b] = await Promise.all([
        before.kind === 'none' ? '' : text(join(this.dir, change.id, before.blob)),
        verb === 'deleted' ? '' : text(e.path),
      ]);
      if (a === null || b === null) { out.push(`${verb} ${name(e.path)}${before.size !== undefined ? `, ${megabytes(before.size)} before` : ''}: not text, or too long to compare${moved}`); continue; }
      const s = diffStats(a, b);
      out.push(`${verb} ${name(e.path)}: +${s.added} -${s.removed}${moved}\n${unifiedDiff(a, b, { aName: name(e.path), bName: name(e.path), context: 2 })}`.trimEnd());
    }
    if (change.entries.length > maxFiles) out.push(`… and ${change.entries.length - maxFiles} more`);
    return out.join('\n');
  }

  // -------------------------------------------------------------------- room

  /** Drop what is too old, then what is too much — of whoever has the most, so that nobody pushes out somebody else's. */
  prune() {
    const all = this.list().reverse();
    const drop = (c) => { rmSync(join(this.dir, c.id), { recursive: true, force: true }); this.seen.delete(c.id); };
    const left = [];
    for (const c of all) if (c.at < Date.now() - this.days * DAY) drop(c); else left.push(c);
    const total = () => left.reduce((n, c) => n + c.bytes, 0);
    this.pruned = Date.now();
    this.added = 0;
    while (left.length > 1 && (total() > this.maxBytes || left.length > MAX_CHANGES)) {
      const by = new Map();
      // The last one has only just been made.
      for (const c of left.slice(0, -1)) by.set(c.user, (by.get(c.user) ?? 0) + (left.length > MAX_CHANGES ? 1 : c.bytes));
      const [most] = [...by].sort((x, y) => y[1] - x[1])[0];
      drop(...left.splice(left.findIndex((c) => c.user === most), 1));
    }
  }

  /** Forget all of it. */
  clear() {
    const ids = this._ids().filter((id) => !this.open.has(id));
    for (const id of ids) rmSync(join(this.dir, id), { recursive: true, force: true });
    this.seen.clear();
    return ids.length;
  }

  usage() {
    const all = this.list();
    return { changes: all.length, bytes: all.reduce((n, c) => n + c.bytes, 0) };
  }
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

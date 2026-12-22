// Undo. The promise is simple to state, so it is tested as it is stated: do
// something with the file tools, take it back, and every path, byte, mode and
// link is what it was. For each tool, and for long random runs of them.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { History, UndoConflict, discard, makeDir, willWrite } from '../src/undo.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');
const PORT = 29000 + Math.floor(Math.random() * 300) * 3;
const POSIX = process.platform !== 'win32';

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { const d = String(detail).replaceAll('\n', ' ⏎ '); failures.push(`${name} — ${d}`); console.log(`  FAIL ${name} — ${d}`); }
}
const sleep = (n) => new Promise((r) => setTimeout(r, n));
async function until(test, ms = 8000) {
  for (let t = 0; t < ms; t += 40) { if (await test()) return true; await sleep(40); }
  return false;
}
const started = new Set();
process.on('exit', () => { for (const p of started) try { p.kill('SIGKILL'); } catch { /* gone */ } });

/** Everything there is to know about a folder, as lines. */
function picture(root) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const st = lstatSync(path);
      const mode = (st.mode & 0o777).toString(8);
      if (st.isSymbolicLink()) out.push(`${prefix}${name} -> ${readlinkSync(path)}`);
      else if (st.isDirectory()) { out.push(`${prefix}${name}/ ${mode}`); walk(path, `${prefix}${name}/`); } else out.push(`${prefix}${name} ${mode} ${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12)}`);
    }
  };
  walk(root, '');
  return out.join('\n');
}
const difference = (a, b) => {
  const [x, y] = [a.split('\n'), b.split('\n')];
  return [...x.filter((l) => !y.includes(l)).map((l) => `- ${l}`), ...y.filter((l) => !x.includes(l)).map((l) => `+ ${l}`)].join('; ');
};

function plant(work) {
  mkdirSync(join(work, 'src/lib'), { recursive: true });
  mkdirSync(join(work, 'empty'));
  writeFileSync(join(work, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(work, 'run.sh'), '#!/bin/sh\necho hi\n');
  writeFileSync(join(work, 'data.json'), '{ "name": "x", "list": [1, 2] }\n');
  writeFileSync(join(work, 'src/one.js'), 'const a = 1;\nlog(a);\n');
  writeFileSync(join(work, 'src/lib/two.js'), 'const b = 2;\nlog(b);\n');
  writeFileSync(join(work, 'raw.bin'), Buffer.from([0, 1, 2, 255, 0]));
  if (POSIX) {
    chmodSync(join(work, 'run.sh'), 0o750);
    symlinkSync('a.txt', join(work, 'link'));
    symlinkSync('../nowhere', join(work, 'src/dangling'));
  }
}

/** A server over stdio. */
class Client {
  constructor(home, cwd, args = [], env = {}) {
    this.proc = spawn(process.execPath, [ENTRY, '--cwd', cwd, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json', ...env } });
    started.add(this.proc);
    this.stderr = '';
    this.proc.stderr.on('data', (d) => { this.stderr += d; });
    this.waiting = new Map();
    this.n = 0;
    let rest = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const l of lines) if (l) { const m = JSON.parse(l); this.waiting.get(m.id)?.(m); }
    });
  }

  request(method, params) {
    const id = ++this.n;
    return new Promise((resolve) => { this.waiting.set(id, resolve); this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  }

  async call(name, args = {}) {
    const m = await this.request('tools/call', { name, arguments: args });
    return { text: m.result?.content?.[0]?.text ?? JSON.stringify(m.error), isError: Boolean(m.result?.isError ?? m.error) };
  }

  async end() {
    this.proc.stdin.end();
    await until(() => this.proc.exitCode !== null);
  }
}
const idsIn = (text) => [...text.matchAll(/^([a-z0-9]{8}) {2}/gm)].map((m) => m[1]);
const madeId = (text) => /\(as ([a-z0-9]+)\)/.exec(text)?.[1];

function cli(home, args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [ENTRY, ...args], { env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
}

function http(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, text, json }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
}

// ------------------------------------------------------------ tool by tool

async function everyTool(dir) {
  console.log('\n--- every tool, there and back ---');
  const work = join(dir, 'tools');
  mkdirSync(work);
  plant(work);
  const c = new Client(join(dir, 'tools-home'), work);
  await c.call('archive', { action: 'create', path: 'pack.zip', from: 'src' });
  await c.call('vars', { action: 'set', name: 'v', value: 'kept' });
  const steps = [
    ['file_write over a file', 'file_write', { path: 'a.txt', content: 'new' }],
    ['file_write of a new one, in new folders', 'file_write', { path: 'n/e/w.txt', content: 'x' }],
    ['file_write at the end', 'file_write', { path: 'a.txt', content: 'four', mode: 'append' }],
    ['file_write of bytes', 'file_write', { path: 'raw.bin', content: 'AAEC', encoding: 'base64' }],
    ['file_edit', 'file_edit', { path: 'src/one.js', ops: [{ type: 'replace_text', old: '1', new: '9' }] }],
    ['file_edit of a file that can be run', 'file_edit', { path: 'run.sh', ops: [{ type: 'append', content: 'exit 1' }] }],
    ['json_tool', 'json_tool', { action: 'set', path: 'data.json', json_path: 'name', value: 'y' }],
    ['diff apply', 'diff', { action: 'apply', path: 'a.txt', patch: '--- a\n+++ b\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three' }],
    ['a replacement across files', 'search_text', { pattern: 'const (\\w)', replace: 'let $1', path: 'src' }],
    ['vars save', 'vars', { action: 'save', name: 'v', path: 'a.txt' }],
    ['copying a file', 'fs_op', { action: 'copy', path: 'a.txt', to: 'copies/a.txt' }],
    ['copying over one', 'fs_op', { action: 'copy', path: 'a.txt', to: 'src/one.js', force: true }],
    ['copying a folder', 'fs_op', { action: 'copy', path: 'src', to: 'src2', recursive: true }],
    ['copying into a folder', 'fs_op', { action: 'copy', path: 'src', to: 'empty', recursive: true, force: true }],
    ['moving a file', 'fs_op', { action: 'move', path: 'a.txt', to: 'far/away/b.txt' }],
    ['moving a folder', 'fs_op', { action: 'move', path: 'src', to: 'source' }],
    ['moving over a file', 'fs_op', { action: 'move', path: 'a.txt', to: 'run.sh', force: true }],
    ['moving over a folder', 'fs_op', { action: 'move', path: 'src/lib', to: 'empty', force: true }],
    ['deleting a file', 'fs_op', { action: 'delete', path: 'run.sh' }],
    ['deleting a folder', 'fs_op', { action: 'delete', path: 'src', recursive: true }],
    ['deleting an empty one', 'fs_op', { action: 'delete', path: 'empty' }],
    ['mkdir', 'fs_op', { action: 'mkdir', path: 'x/y/z' }],
    ['touch', 'fs_op', { action: 'touch', path: 't/new' }],
    ['archive create', 'archive', { action: 'create', path: 'out/p.tar.gz', from: 'src' }],
    ['archive extract', 'archive', { action: 'extract', path: 'pack.zip', to: 'unpacked' }],
    ['archive extract over what is there', 'archive', { action: 'extract', path: 'pack.zip', to: '.', overwrite: true }],
    ['gzip', 'archive', { action: 'gzip', path: 'a.txt' }],
    ['a bulk run of all sorts', 'tool_bulk', { steps: [
      { tool: 'file_write', args: { path: 'a.txt', content: 'first' } }, { tool: 'fs_op', args: { action: 'move', path: 'a.txt', to: 'b.txt' } },
      { tool: 'file_write', args: { path: 'b.txt', content: 'second' } }, { tool: 'file_write', args: { path: 'a.txt', content: 'another' } },
      { tool: 'fs_op', args: { action: 'move', path: 'src', to: 'lib' } }, { tool: 'file_edit', args: { path: 'lib/one.js', ops: [{ type: 'append', content: '// x' }] } },
      { tool: 'fs_op', args: { action: 'delete', path: 'lib/lib', recursive: true } }, { tool: 'file_write', args: { path: 'lib/lib', content: 'now a file' } },
    ] }],
    ...(POSIX ? [
      ['chmod', 'fs_op', { action: 'chmod', path: 'run.sh', mode: '600' }],
      ['symlink', 'fs_op', { action: 'symlink', path: 'a.txt', to: 'l/ink' }],
      ['writing through a link', 'file_write', { path: 'link', content: 'through' }],
      ['deleting a link', 'fs_op', { action: 'delete', path: 'link' }],
      ['deleting a dangling one', 'fs_op', { action: 'delete', path: 'src/dangling' }],
    ] : []),
  ];
  for (const [name, tool, args] of steps) {
    const before = picture(work);
    const did = await c.call(tool, args);
    const after = picture(work);
    if (did.isError) { check(name, false, did.text); continue; }
    const back = await c.call('undo', { action: 'revert' });
    const restored = picture(work);
    const again = await c.call('undo', { action: 'revert', id: madeId(back.text) });
    const redone = picture(work);
    await c.call('undo', { action: 'revert', id: madeId(again.text) });
    check(name, !did.isError && !/FAIL/.test(did.text) && after !== before && restored === before && redone === after && picture(work) === before,
      `${did.text.slice(0, 160)} | undo: ${back.text.slice(0, 200)} ${difference(before, restored)} | redo: ${difference(after, redone)}`);
  }

  const before = picture(work);
  const last = (await c.call('undo', { limit: 1 })).text;
  await c.call('file_write', { path: 'a.txt', content: 'one\ntwo\nthree\n' });
  await c.call('file_edit', { path: 'a.txt', dry_run: true, ops: [{ type: 'append', content: 'x' }] });
  await c.call('file_edit', { path: 'a.txt', ops: [{ type: 'replace_text', old: 'not there', new: 'x' }] });
  await c.call('shell_exec', { command: 'echo by the shell > shell.txt' });
  check('what changes nothing, and what a command does, is not a change', (await c.call('undo', { limit: 1 })).text.slice(0, 8) === last.slice(0, 8));
  rmSync(join(work, 'shell.txt'));
  const r = await c.call('fs_op', { action: 'move', path: 'not-there', to: 'a.txt', force: true });
  check('moving nothing onto a file does not cost the file', r.isError && picture(work) === before, r.text);
  check('nor does moving a folder onto something in it', (await c.call('fs_op', { action: 'move', path: 'src', to: 'src/lib', force: true })).isError && picture(work) === before);
  await c.end();
}

/** Long random runs, taken back all at once and in the middle. */
async function atRandom(dir, seed) {
  let x = seed;
  const random = (n) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n); };
  const work = join(dir, `random-${seed}`);
  mkdirSync(work);
  plant(work);
  const c = new Client(join(dir, `random-home-${seed}`), work, ['--tools', 'core,fs,search,data,archive']);
  const names = ['a.txt', 'b.txt', 'src', 'src/one.js', 'src/lib', 'src/lib/two.js', 'empty', 'deep/er/file', 'run.sh', 'data.json', ...(POSIX ? ['link'] : [])];
  const name = () => names[random(names.length)];
  const one = () => [
    () => ['file_write', { path: name(), content: `text ${random(1000)}` }],
    () => ['file_write', { path: name(), content: `more ${random(1000)}`, mode: 'append' }],
    () => ['fs_op', { action: 'delete', path: name(), recursive: true }],
    () => ['fs_op', { action: 'move', path: name(), to: name(), force: random(2) === 1 }],
    () => ['fs_op', { action: 'copy', path: name(), to: name(), recursive: true, force: random(2) === 1 }],
    () => ['fs_op', { action: 'mkdir', path: name() }],
    () => ['fs_op', { action: 'touch', path: name() }],
    () => ['fs_op', { action: 'chmod', path: name(), mode: ['700', '755'][random(2)] }],
    () => ['search_text', { pattern: 'text|const', replace: `w${random(9)}` }],
  ][random(9)]();
  // What everything looked like before each change. Going back to any of them
  // must lead there, whatever has been undone and redone in the meantime.
  const seen = new Map();
  const newest = async () => idsIn((await c.call('undo', { limit: 1 })).text)[0];
  let wrong = '';
  for (let i = 0; i < 45 && !wrong; i++) {
    const before = picture(work);
    const last = await newest();
    const [tool, args] = random(5) ? one() : ['tool_bulk', { steps: Array.from({ length: 4 }, () => { const [t, a] = one(); return { tool: t, args: a, on_failure: 'continue' }; }) }];
    await c.call(tool, args);
    const id = await newest();
    if (id !== last) seen.set(id, before);
    else if (picture(work) !== before) wrong = `step ${i}: ${tool} ${JSON.stringify(args)} was not kept: ${difference(before, picture(work))}`;
    if (random(7) === 0 && seen.size && !wrong) {
      const since = [...seen.keys()][random(seen.size)];
      const pre = picture(work);
      const r = await c.call('undo', { action: 'revert', since });
      const now = picture(work);
      if (now !== seen.get(since)) wrong = `step ${i}, since ${since}: ${r.text.slice(0, 600)} ${difference(seen.get(since), now)}`;
      if (madeId(r.text)) seen.set(madeId(r.text), pre);
      if (wrong && process.env.UNDO_KEEP) console.log(work);
    }
  }
  await c.end();
  return wrong;
}

// ------------------------------------------------------------------ the rules

async function rules(dir) {
  console.log('\n--- not blindly ---');
  const work = join(dir, 'rules');
  mkdirSync(work);
  const at = (n) => join(work, n);
  const log = [];
  const h = new History({ dir: join(dir, 'rules-home', 'undo'), log: (m) => log.push(m) });
  const put = async (user, files, meta = {}) => {
    let made = null;
    let notes = [];
    await h.record({ user, owner: user, client: 'c', tool: 'file_write', summary: '', ...meta }, async () => {
      for (const [n, text] of Object.entries(files)) {
        if (text === null) { await discard(at(n)); continue; }
        await makeDir(dirname(at(n)));
        await willWrite(at(n));
        writeFileSync(at(n), text);
      }
    }, { told: (id, lost) => { made = id; notes = lost; } });
    return Object.assign(new String(made), { notes });
  };
  const problem = async (id, options) => { try { await h.revert([String(id)], { meta: {}, ...options }); return null; } catch (e) { return e; } };
  const read = (n) => (existsSync(at(n)) ? readFileSync(at(n), 'utf8') : null);

  const one = await put('u', { a: '1', b: '1' });
  writeFileSync(at('b'), 'by hand');
  let e = await problem(one);
  check('a file that was changed by hand stops it, before anything is touched', e instanceof UndoConflict && e.problems.length === 1 && /not by these tools/.test(e.message) && read('a') === '1');
  writeFileSync(at('b'), '1');
  check('...written again with the same content it does not', await problem(one) === null && read('a') === null && read('b') === null);

  const first = await put('u', { a: 'first' });
  const second = await put('u', { a: 'second' });
  e = await problem(first);
  check('one that was changed again by a later call says by which', e?.problems[0].why.includes(String(second)), e?.message);
  const forced = await h.revert([String(first)], { meta: {}, force: true });
  check('force does it all the same', read('a') === null);
  await h.revert([forced.id], { meta: {} });
  check('...and what it replaced was kept', read('a') === 'second');
  check('newest first, they go one after the other', (await h.revert(h.since(String(first)).map((c) => c.id), { meta: {} })).undone.length === 2 && read('a') === null);
  check('what is undone cannot be undone twice', /undone already/.test((await problem(first)).message));

  const c1 = await put('u', { x: '1' });
  const c2 = await put('u', { x: '2' });
  const c3 = await h.revert([String(c2)], { meta: { user: 'u' } });
  const c4 = await put('u', { y: '4' });
  check('undoing from a point on skips what cancels out', h.since(String(c1)).map((c) => c.id).join() === [c4, c1].join());
  check('...and undoes an undo that reaches further back', h.since(c3.id).map((c) => c.id).join() === [c4, c3.id].join());

  await put('u', { 'made/one': '1' });
  const folder = await put('u', { 'made/two': '2' });
  const [, inner] = h.list();
  check('a folder of its own making stays while others use it', await problem(inner.id) === null && read('made/one') === null && read('made/two') === '2');
  await h.revert([String(folder)], { meta: {} });
  check('and goes with the last of them', !existsSync(at('made/two')));

  mkdirSync(at('tree'));
  writeFileSync(at('tree/x'), 'x');
  const gone = await put('u', { tree: null });
  mkdirSync(at('tree'));
  writeFileSync(at('tree/new'), 'somebody else\u2019s');
  check('something new in the place of what was deleted is not swept away', (await problem(gone)) instanceof UndoConflict && read('tree/new') !== null);
  rmSync(at('tree'), { recursive: true });
  if (POSIX) {
    const inode = () => statSync(at('hard')).ino;
    writeFileSync(at('hard'), 'x', { mode: 0o444 });
    const was = inode();
    chmodSync(at('hard'), 0o644);
    const h1 = await put('u', { hard: 'y' });
    await h.revert([String(h1)], { meta: {} });
    check('a file is put back into the same file, not next to it', inode() === was && read('hard') === 'x');
  }

  console.log('\n--- when no copy can be kept ---');
  const small = new History({ dir: join(dir, 'rules-small'), maxChangeBytes: 1000, maxBytes: 5000 });
  const write = async (user, n, text) => { let id; let lost; await small.record({ user, owner: user, tool: 't' }, async () => { await willWrite(at(n)); writeFileSync(at(n), text); }, { told: (i, l) => { id = i; lost = l; } }); return { id, lost }; };
  writeFileSync(at('big'), 'b'.repeat(3000));
  const big = await write('u', 'big', 'small now');
  check('what is too big is changed all the same, and that is said', read('big') === 'small now' && /more than is kept/.test(big.lost[0]), big.lost.join());
  e = await small.revert([big.id], { meta: {} }).catch((x) => x);
  check('...and does not pretend to be undone', e instanceof UndoConflict && /no copy was kept/.test(e.message));
  for (let i = 0; i < 12; i++) await write('u', 'mid', `${i}${'m'.repeat(900)}`);
  await write('quiet', 'q', 'q');
  await write('quiet', 'q', 'r');
  for (let i = 0; i < 12; i++) await write('loud', 'mid', `${i}${'l'.repeat(900)}`);
  check('the room is not exceeded', small.usage().bytes <= 5000 * 1.06, String(small.usage().bytes));
  check('nobody pushes out what somebody else has', small.list((c) => c.user === 'quiet').length === 2 && small.list((c) => c.user === 'loud').length > 0);
  const old = small.list().at(-1);
  const file = join(dir, 'rules-small', old.id, 'change.json');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/"at":\d+/, `"at":${Date.now() - 8 * 86400000}`));
  const fresh = new History({ dir: join(dir, 'rules-small') });
  fresh.prune();
  check('and after a week it is gone', fresh.get(old.id) === null && fresh.list().length > 0);

  writeFileSync(join(dir, 'a-file'), '');
  const nowhere = new History({ dir: join(dir, 'a-file', 'undo') });
  let lost;
  await nowhere.record({ tool: 't' }, async () => { await willWrite(at('q')); writeFileSync(at('q'), 'written'); }, { told: (_, l) => { lost = l; } });
  check('without a place for copies the work still gets done', read('q') === 'written' && lost.length === 1, String(lost));

  console.log('\n--- odds and ends ---');
  // As it looks when the program is killed in the middle of a call.
  writeFileSync(at('cut'), 'before');
  const cut = await put('u', { cut: 'half' });
  const cutDir = join(h.dir, String(cut));
  const whole = JSON.parse(readFileSync(join(cutDir, 'change.json'), 'utf8'));
  rmSync(join(cutDir, 'change.json'));
  writeFileSync(join(cutDir, 'log'), `${JSON.stringify({ id: whole.id, at: whole.at, pid: 2 ** 22 + 1, user: 'u', owner: 'u', tool: 'file_write' })}\n${JSON.stringify({ ...whole.entries[0], after: undefined })}\n{"path":"/half a li`);
  const again = new History({ dir: h.dir });
  check('an interrupted call is there, and marked', again.list()[0].id === String(cut) && again.list()[0].complete === false);
  e = await again.revert([String(cut)], { meta: {} }).catch((x) => x);
  check('...is not taken for certain', e instanceof UndoConflict && /interrupted/.test(e.message));
  await again.revert([String(cut)], { meta: {}, force: true });
  check('...and can be undone', read('cut') === 'before');

  check('an id is an id and not a path', ['../rules', '..', 'a/b', '', null, {}].every((id) => h.get(id) === null));
  const copy = await put('u', { cut: 'once more' });
  rmSync(join(h.dir, String(copy), '0'));
  e = await problem(copy, { force: true });
  check('a copy that is gone is not made up', e === null ? read('cut') === 'once more' : /gone/.test(e.message), String(e));
  let outside = '';
  e = await problem(await put('u', { a: 'z' }), { guard: (p) => { outside = p; throw new Error('not allowed'); } });
  check('somebody who may not write there cannot undo there', /not allowed/.test(e.message) && outside === at('a') && read('a') === 'z');
  check('nothing went wrong behind the scenes', log.length === 0, log.join());
}

// ------------------------------------------------------------ whose is whose

async function whose(dir, port) {
  console.log('\n--- whose changes ---');
  const home = join(dir, 'whose-home');
  const work = join(dir, 'whose');
  mkdirSync(join(work, 'shared'), { recursive: true });
  writeFileSync(join(work, 'shared/f.txt'), 'original');
  const key = async (...args) => /tmcp_k_\S+/.exec((await cli(home, args)).out)[0];
  const boss = await key('setup', '--yes', '--person', 'boss', '--key', 'k');
  await cli(home, ['setup', '--yes', '--person', 'kid', '--levels', 'files', '--folder', join(work, 'shared')]);
  const kid = await key('key', 'create', '--person', 'kid');
  await cli(home, ['setup', '--yes', '--person', 'eye', '--levels', 'read', '--folder', join(work, 'shared')]);
  const eye = await key('key', 'create', '--person', 'eye');
  const weak = await key('key', 'create', '--person', 'boss', '--levels', 'files');
  const server = spawn(process.execPath, [ENTRY, '--http', '--port', String(port), '--panel-port', '0', '--cwd', join(work), '--log-file', join(dir, 'whose.jsonl')], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent' } });
  started.add(server);
  let said = '';
  server.stderr.on('data', (d) => { said += d; });
  await until(() => / panel: /.test(said));
  const as = (k) => async (name, args = {}) => {
    const r = await http(port, 'POST', '/mcp', { headers: { Authorization: `Bearer ${k}` }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return { text: r.json?.result?.content?.[0]?.text ?? r.text, isError: Boolean(r.json?.result?.isError) };
  };
  const [B, K, E, W] = [boss, kid, eye, weak].map(as);
  const f = join(work, 'shared/f.txt');

  await B('file_write', { path: f, content: 'by the boss' });
  const [id] = idsIn((await B('undo')).text);
  check('somebody does not see what others did', /^No changes/.test((await K('undo')).text) && /no change/i.test((await K('undo', { action: 'diff', id })).text));
  check('...nor undoes it', (await K('undo', { action: 'revert', id })).isError && (await K('undo', { action: 'revert', id, force: true })).isError && readFileSync(f, 'utf8') === 'by the boss\n');
  check('nor does a weaker client of the same person', /^No changes/.test((await W('undo')).text));
  await K('file_write', { path: f, content: 'by the kid' });
  check('their own they do', !(await K('undo', { action: 'revert' })).isError && readFileSync(f, 'utf8') === 'by the boss\n');
  await W('file_write', { path: join(work, 'weak.txt'), content: 'w' });
  check('the stronger one sees the weaker one\u2019s', /weak\.txt/.test((await B('undo')).text));
  let r = await E('undo', { action: 'revert' });
  check('who may only read may not undo', /^Policy/.test(r.text) && !/^Policy/.test((await E('undo')).text), r.text);
  const tools = (await http(port, 'POST', '/mcp', { headers: { Authorization: `Bearer ${eye}` }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  check('...and is not offered it', tools.find((t) => t.name === 'undo').inputSchema.properties.action.enum.join() === 'list,diff');
  r = await K('file_read', { path: join(home, 'undo', id, 'change.json') });
  check('the copies cannot be read as files', /^Policy/.test(r.text), r.text);

  // The folder is taken away from them; so is the undoing in it.
  await K('file_write', { path: f, content: 'by the kid again' });
  mkdirSync(join(work, 'other'));
  const [mine] = idsIn((await K('undo')).text);
  await cli(home, ['setup', '--yes', '--person', 'kid', '--levels', 'files', '--folder', join(work, 'other')]);
  check('a permission that was taken away counts for undoing too', (await K('undo', { action: 'revert', id: mine })).isError && readFileSync(f, 'utf8') === 'by the kid again\n');

  console.log('\n--- from the panel and the command line ---');
  const link = /:(\d+)\/#ticket=(\S+)/.exec((await cli(home, ['panel', '--no-open'])).out);
  const session = (await http(link[1], 'POST', '/api/enter', { body: { ticket: link[2] } })).json.session;
  const api = (name, body) => http(link[1], 'POST', `/api/${name}`, { headers: { Authorization: `Bearer ${session}` }, body });
  let list = (await api('changes', {})).json;
  check('the owner sees everybody\u2019s', new Set(list.changes.map((c) => c.user)).size === 2 && list.changes.some((c) => c.id === mine));
  check('...but nobody without having come in', (await http(link[1], 'POST', '/api/changes', { body: {} })).status === 401 && (await http(link[1], 'POST', '/api/undo', { body: { ids: [mine] } })).status === 401);
  const events = (await http(link[1], 'GET', '/api/state', { headers: { Authorization: `Bearer ${session}` } })).json;
  check('the page knows there is something to show', events.undo === true);
  await cli(home, ['block']);
  check('while everything is stopped a client cannot undo', /blocked/.test((await B('undo', { action: 'revert' })).text));
  r = await api('undo', { ids: [mine] });
  check('...and the owner can', r.status === 200 && readFileSync(f, 'utf8') === 'by the boss\n', r.text);
  await cli(home, ['unblock']);
  writeFileSync(f, 'edited');
  r = await api('undo', { ids: [r.json.id] });
  check('what is in the way is said with its path', r.status === 409 && r.json.problems[0].path === f, r.text);
  r = await api('diff', { id });
  check('what changed can be looked at, and that it is not the last word', /-original/.test(r.json.text) && /changed again since/.test(r.json.text), r.text);

  r = await cli(home, ['undo']);
  check('the command line lists them', r.code === 0 && r.out.includes(id) && r.out.includes(f), r.out);
  r = await cli(home, ['undo', id]);
  check('...stops at the same things', r.code === 1 && /cannot simply be undone/.test(r.out) && readFileSync(f, 'utf8') === 'edited', r.out);
  r = await cli(home, ['undo', id, '--force']);
  check('...and does what it is told', r.code === 0 && readFileSync(f, 'utf8') === 'original', r.out);
  check('a word it does not know is not a reason to undo something', (await cli(home, ['undo', 'latest'])).code === 1 && (await cli(home, ['undo', '--all'])).code === 1);
  r = await cli(home, ['undo', 'clear']);
  list = (await api('changes', {})).json;
  check('the copies can be deleted, and then they are', r.code === 0 && list.changes.length === 0 && readdirSync(join(home, 'undo')).length === 0, r.out);
  check('the log says which change a call was', /"tool":"file_write"/.test(readFileSync(join(dir, 'whose.jsonl'), 'utf8')));
  server.kill();
}

async function together(dir) {
  console.log('\n--- several at once ---');
  const work = join(dir, 'together');
  mkdirSync(work);
  const home = join(dir, 'together-home');
  const clients = [1, 2, 3].map(() => new Client(home, work));
  await Promise.all(clients.flatMap((c, k) => Array.from({ length: 15 }, (_, i) => c.call('file_write', { path: `p${k}-${i}`, content: 'x' }))));
  const text = (await clients[0].call('undo', { limit: 100 })).text;
  check('three programs at once do not lose or mix up a change', idsIn(text).length === 45 && new Set(idsIn(text)).size === 45, `${idsIn(text).length}`);
  await clients[1].call('undo', { action: 'revert', since: idsIn(text).at(-1) });
  check('...and one can take back what the others did', readdirSync(work).length === 0, String(readdirSync(work).length));

  const off = new Client(home, work, ['--no-undo']);
  await off.call('file_write', { path: 'untracked', content: 'x' });
  const r = await off.call('undo');
  check('it can be switched off', /switched off/.test(r.text) && idsIn((await clients[0].call('undo', { limit: 100 })).text).length === 46, r.text);
  await clients[2].call('file_write', { path: 'last', content: 'x' });
  const ro = new Client(home, work, ['--read-only']);
  check('a read-only server undoes nothing', (await ro.call('undo', { action: 'revert' })).isError);
  await Promise.all([...clients, off, ro].map((c) => c.end()));
}

async function main() {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'tmcp-undo-')));
  try {
    // More of them: UNDO_SEEDS=1,2,3 node test/undo.mjs
    const seeds = (process.env.UNDO_SEEDS ?? '101,112,114,122').split(',').map(Number);
    const [, , , , ...runs] = await Promise.all([everyTool(dir), rules(dir), whose(dir, PORT), together(dir), ...seeds.map((s) => atRandom(dir, s))]);
    runs.forEach((wrong, i) => check(`45 random steps, taken back here and there (${seeds[i]})`, !wrong, wrong));
  } finally {
    for (const p of started) p.kill('SIGKILL');
    await sleep(100);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { failures.forEach((f) => console.log(`  - ${f}`)); process.exit(1); }
  process.exit(0);
}

main().catch((err) => { console.error('test harness crashed:', err); process.exit(1); });

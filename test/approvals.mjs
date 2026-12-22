// Asking the owner. Two halves: which commands are asked about, as a long list
// of commands and what has to come out, and what happens then — with the real
// server, a panel, and a Telegram of our own that behaves like the real one.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Approvals, validateApprovals } from '../src/approvals.js';
import { commandsIn } from '../src/approve.js';
import { KINDS, dangersOf } from '../src/danger.js';
import { ownFileFinder } from '../src/guards.js';
import { COMMANDS, WINDOWS } from './commands.mjs';
import { HUB_PROTOCOL } from '../src/hub/server.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');
const PORT = 31000 + Math.floor(Math.random() * 300) * 4;
const POSIX = process.platform !== 'win32';
const TOKEN = '123456:AAtest-token-of-the-bot';
const OWNER = 4242;

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { const d = String(detail).replaceAll('\n', ' ⏎ '); failures.push(`${name} — ${d}`); console.log(`  FAIL ${name} — ${d}`); }
}
const sleep = (n) => new Promise((r) => setTimeout(r, n));
async function until(test, ms = 8000) {
  for (let t = 0; t < ms; t += 40) { const v = await test(); if (v) return v; await sleep(40); }
  return false;
}
const started = new Set();
process.on('exit', () => { for (const p of started) try { p.kill('SIGKILL'); } catch { /* gone */ } });

// ----------------------------------------------------------------- the helpers

class Client {
  constructor(home, cwd, args = [], { env = {}, name = 'tester' } = {}) {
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
    this.request('initialize', { protocolVersion: '2025-11-25', clientInfo: { name }, capabilities: {} });
  }

  request(method, params) {
    const id = ++this.n;
    return new Promise((resolve) => { this.waiting.set(id, resolve); this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  }

  async call(name, args = {}) {
    const m = await this.request('tools/call', { name, arguments: args });
    return { text: m.result?.content?.[0]?.text ?? JSON.stringify(m.error), isError: Boolean(m.result?.isError ?? m.error) };
  }

  run(command, more = {}) { return this.call('shell_exec', { command, ...more }); }

  async end() {
    this.proc.stdin.end();
    await until(() => this.proc.exitCode !== null);
  }
}

function http(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
}

/** The Bot API, as far as it is used, with its rules: one listener, updates until confirmed. */
class FakeTelegram {
  constructor() {
    this.sent = [];
    this.edits = [];
    this.toasts = [];
    this.updates = [];
    this.next = 1000;
    this.message = 1;
    this.conflicts = 0;
    this.wrong = 0;
    this.down = false;
    this.poll = null;
    this.server = createServer((req, res) => {
      let text = '';
      req.on('data', (d) => { text += d; });
      req.on('end', () => {
        const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(req.url) ?? [];
        const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (this.down) { req.socket.destroy(); return; }
        if (this.slow && method === 'sendMessage') { this.onItsWay = (this.onItsWay ?? 0) + 1; setTimeout(() => this[method](JSON.parse(text || '{}'), (result) => reply(200, { ok: true, result }), (code, description) => reply(code, { ok: false, error_code: code, description }), res), this.slow); return; }
        if (this.sick) { reply(500, { ok: false, error_code: 500, description: `Internal error at /bot${token}` }); return; }
        if (token !== TOKEN) { this.wrong++; reply(401, { ok: false, error_code: 401, description: 'Unauthorized' }); return; }
        this[method]?.(JSON.parse(text || '{}'), (result) => reply(200, { ok: true, result }), (code, description) => reply(code, { ok: false, error_code: code, description }), res);
      });
    });
  }

  listen() { return new Promise((r) => { this.server.listen(0, '127.0.0.1', () => { this.url = `http://127.0.0.1:${this.server.address().port}`; r(); }); }); }

  getMe(_, ok) { ok({ id: 1, is_bot: true, username: 'ask_me_bot' }); }

  /** What the real one says no to. */
  static wrong({ text, entities = [] }) {
    if (!text || text.length > 4096) return 'Bad Request: message is too long';
    if (/^\s/.test(text)) return 'test: it begins with a blank, so every place would shift';
    if (entities.some((e) => !['pre', 'code'].includes(e.type) || e.length < 1 || e.offset < 0 || e.offset + e.length > text.length)) return 'Bad Request: ENTITY_BOUNDS_INVALID';
    return null;
  }

  sendMessage(p, ok, bad) { const no = FakeTelegram.wrong(p); if (no) { bad(400, no); return; } const m = { message_id: this.message++, ...p }; this.sent.push(m); ok(m); }

  editMessageText(p, ok, bad, res) {
    // One whose sender is gone by then counts as never arrived.
    if (this.slowEdits) { setTimeout(() => { if (res.destroyed) return; this.edits.push(p); ok(true); }, this.slowEdits); return; }
    const no = FakeTelegram.wrong(p); if (no) { this.badEdits = no; bad(400, no); return; } this.edits.push(p); ok(true); }

  editMessageReplyMarkup(p, ok) { this.edits.push(p); ok(true); }

  answerCallbackQuery(p, ok) { this.toasts.push(p); ok(true); }

  getUpdates({ offset, timeout = 0, allowed_updates: kinds }, ok, bad, res) {
    if (offset < 0) this.updates = this.updates.slice(offset); else if (offset) this.updates = this.updates.filter((u) => u.update_id >= offset);
    if (this.poll) { this.conflicts++; this.poll.bad(409, 'Conflict: terminated by other getUpdates request'); this.poll = null; }
    const mine = () => this.updates.filter((u) => !kinds || kinds.some((k) => u[k]));
    const poll = { bad, look: () => { if (!mine().length) return false; ok(mine()); this.poll = null; clearTimeout(timer); return true; } };
    const timer = setTimeout(() => { if (this.poll === poll) { this.poll = null; ok([]); } }, timeout * 1000);
    this.poll = poll;
    res.on('close', () => { clearTimeout(timer); if (this.poll === poll) this.poll = null; });
    poll.look();
  }

  push(update) { this.updates.push({ update_id: this.next++, ...update }); this.poll?.look(); }

  /** Press a button under a message, by its label. */
  press(message, label, from = OWNER) {
    const button = message.reply_markup.inline_keyboard.flat().find((b) => b.text === label);
    if (!button) throw new Error(`no button ${label}`);
    this.push({ callback_query: { id: `cb${this.next}`, from: { id: from }, message, data: button.callback_data } });
  }

  close() { this.server.closeAllConnections?.(); this.server.close(); }
}

const settle = (home, value) => { mkdirSync(home, { recursive: true }); writeFileSync(join(home, 'approvals.json'), JSON.stringify(value)); };
/** What the panel would show, and answer, without one. */
const at = (home) => new Approvals({ home });
const asked = (home, n = 1) => until(() => { const p = at(home).pending(); return p.length >= n && p; });
const say = (home, q, yes, more = {}) => at(home).answer(q.id, { yes, by: 'panel', ...more });

// --------------------------------------------------------------------- the list

function theList() {
  console.log('\n--- what is asked about ---');
  for (const [windows, table] of [[false, COMMANDS], [true, WINDOWS]]) {
    for (const [want, list] of Object.entries(table)) {
      const wrong = list.filter((c) => { const kinds = dangersOf(c, { windows }).map((d) => d.kind); return want ? !kinds.includes(want) : kinds.length; });
      check(`${windows ? 'Windows: ' : ''}${want || 'nothing'} (${list.length})`, !wrong.length, wrong.map((c) => `${JSON.stringify(c)} gives ${JSON.stringify(dangersOf(c, { windows }).map((d) => d.kind))}`).join(' | '));
    }
  }
  const kinds = (c, o) => dangersOf(c, o).map((d) => d.kind).join();
  check('a program as the shell', kinds('x', { shell: ['/bin/rm', '-c'] }) === 'delete');
  check('python as the shell', kinds('import shutil; shutil.rmtree("a")', { shell: ['python3', '-c'] }) === 'delete');
  check('what a shell reads', kinds('bash', { shell: ['/bin/bash', '-c'], stdin: 'rm -rf x' }) === 'delete');
  check('what cat reads is only text', kinds('cat > a', { shell: ['/bin/bash', '-c'], stdin: 'rm -rf x' }) === '');
  check('PowerShell on Linux keeps its rules', kinds('Remove-Item a -Recurse', { shell: ['pwsh', '-Command'], windows: false }) === 'delete');
  check('typed into a shell, or into Python', kinds('rm -rf a\n', { typed: true }) === 'delete' && kinds('import os; os.remove("a")\n', { typed: true }) === 'delete' && kinds('yes\n', { typed: true }) === '');
  const isOwn = (path) => path === '/srv/tm' || (path.startsWith('/srv/tm/') && !path.startsWith('/srv/tm/shots'));
  check('our folder, wherever it is', ['cat /srv/tm/auth.json', 'tar cf x.tar /srv/tm', "python3 -c 'open(\"/srv/tm/auth.json\")'", 'cp x --to=/srv/tm/run'].every((c) => kinds(c, { isOwn }) === 'self'));
  check('and not what is only called like it', ['ls /srv/tmp-data', 'cp /srv/tm/shots/a.png .', 'ls ~/.terminalmcp-old', 'echo .terminalmcp/ >> .gitignore', 'ls /home/me/.terminalmcp/shots', 'ls .terminalmcp', 'cp ~/.terminalmcp/shots/a.png .'].every((c) => kinds(c, { isOwn }) === ''), ['ls /srv/tmp-data', 'cp /srv/tm/shots/a.png .', 'ls ~/.terminalmcp-old', 'echo .terminalmcp/ >> .gitignore', 'ls /home/me/.terminalmcp/shots', 'ls .terminalmcp', 'cp ~/.terminalmcp/shots/a.png .'].filter((c) => kinds(c, { isOwn })).join());
  const inHome = join(homedir(), '.terminalmcp');
  const mine = { isOwn: (path) => path.startsWith(inHome) || normalize(join('/home/me/proj', path)).startsWith('/home/me/.terminalmcp') || path.startsWith('/home/me/.terminalmcp') };
  check('wherever the line has got to by then', ['cd ~ && cp -r .terminalmcp x', 'cd; cat .terminalmcp/auth.json', 'cat .terminalmcp/approvals.json', 'cd ~/ && mv .terminalmcp old', 'cd .. ; cd .terminalmcp ; ls', 'cd /home/me && mv .terminalmcp old', 'cd "$X" && mv .terminalmcp old', '(cd a); mv ../.terminalmcp old', 'pushd .. ; ls .terminalmcp', 'tar cf x -C .. .terminalmcp'].every((c) => kinds(c, mine) === 'self'), ['cd ~ && cp -r .terminalmcp x', 'cd; cat .terminalmcp/auth.json', 'cat .terminalmcp/approvals.json', 'cd ~/ && mv .terminalmcp old', 'cd .. ; cd .terminalmcp ; ls', 'cd /home/me && mv .terminalmcp old', 'cd "$X" && mv .terminalmcp old', '(cd a); mv ../.terminalmcp old', 'pushd .. ; ls .terminalmcp', 'tar cf x -C .. .terminalmcp'].filter((c) => kinds(c, mine) !== 'self').join(' | '));
  const own = ownFileFinder('/home/me/.terminalmcp');
  check('a pattern is read as one', ['/home/me/.terminalmcp*/auth.json', '/home/me/.term*/x', '/home/*/.terminalmcp', '/home/me/.{ssh,terminalmcp}/x'].every(own) && !['/home/me/*', '/home/me/.ssh*/x', '/home/me/.terminalmcp/shots/*.png', '/home/me/.terminalmcp-old/*'].some(own));
  check('a file that git checks out is overwritten, a branch is not', kinds('git checkout f.txt', { exists: (p) => p === 'f.txt' }) === 'git' && kinds('git checkout main', { exists: () => false }) === '');
  check('a patch that deletes', kinds(['git', 'apply'], { stdin: 'diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n' }) === 'delete' && kinds(['git', 'apply'], { stdin: '--- a/x\n+++ b/x\n' }) === '');
  check('a shell nobody has heard of', kinds('rm x', { shell: ['/opt/newshell', '-c'] }) === 'delete' && kinds('sudo ls', { shell: ['/bin/tcsh', '-c'] }) === 'admin' && kinds('tcsh -c "rm x"') === 'delete' && kinds('bash-5.2 -c "rm x"') === 'delete' && kinds('nix-shell -p x --run "rm y"') === 'delete');
  check('or one that gets it as a file', kinds('rm x', { shell: ['/bin/bash', '-eu'] }) === 'delete' && kinds('import os; os.remove("a")', { shell: ['python3'] }) === 'delete');
  check('a list of arguments is not read as a line', kinds(['git', 'commit', '-m', 'x; rm -rf / $(sudo)']) === '' && kinds(['git', 'push', '-f']) === 'git');
  check('too long to read counts', kinds('x'.repeat(300000)) === 'remote');
  // What it takes, and not how long: other things run on this machine as well.
  const from = process.cpuUsage();
  for (const nasty of ['a "', '$(', '(', '<<A ', '`', "'", '\\', '${', '| ', 'sh -c "', 'find . -exec ', 'cd a;', '/a/b/c ', '~/a ', '\\(', 'x=[', 'env ']) dangersOf(nasty.repeat(Math.floor(190000 / nasty.length)), { windows: false });
  dangersOf(`${'find . -exec '.repeat(40)}ls`, { windows: false });
  for (const nasty of ['if ', '{ ', '(a ', '$x=']) dangersOf(nasty.repeat(Math.floor(190000 / nasty.length)), { windows: true });
  const spent = process.cpuUsage(from);
  check('nothing makes it slow', spent.user + spent.system < 6e6, `${Math.round((spent.user + spent.system) / 1000)} ms`);
  check('every kind has an example', Object.keys(KINDS).every((k) => COMMANDS[k]?.length));

  check('a git call in words is the one that is run', JSON.stringify(commandsIn('git', { action: 'push', force: true, ref: 'main' })[0].argv) === '["git","push","--force-with-lease","origin","main"]' && !commandsIn('git', { action: 'log' }).length);
  check('steps inside steps are found', commandsIn('tool_bulk', { steps: [{ tool: 'shell_bulk', args: { cwd: '/a', steps: ['rm x', { command: 'rm y', cwd: '/b' }] } }] }, {}).map((c) => `${c.text}@${c.cwd}`).join() === 'rm x@/a,rm y@/b');
}

function theSettings() {
  console.log('\n--- the settings ---');
  const wrong = (v) => { try { validateApprovals(v); return false; } catch { return true; } };
  check('nonsense is refused', [null, [], { channels: 'panel' }, { channels: ['mail'] }, { kinds: ['x'] }, { waitSeconds: 0 }, { ask: ['('] }, { channels: ['telegram'] }, { telegram: { token: 'x', chat: 'me' } }, { telegram: { token: 'x', chat: -100 } }, { telegram: { token: 'x', chat: 1, apiBase: 'http://example.com' } }].every(wrong));
  check('its own protection cannot be left out', validateApprovals({ kinds: ['git'] }).kinds.join() === 'git,self');
}

async function withThePanel(dir) {
  console.log('\n--- asked, and answered ---');
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  mkdirSync(work);
  const put = (...names) => { for (const n of names) writeFileSync(join(work, n), n); };
  const there = (n) => existsSync(join(work, n));
  put('a', 'b', 'c', 'd', 'e');

  const off = new Client(join(dir, 'off'), work);
  const free = await off.run('rm a');
  check('without settings nothing is asked', !free.isError && !there('a') && !existsSync(join(dir, 'off', 'approvals')), free.text);
  await off.end();

  settle(home, { channels: ['panel'], waitSeconds: 1.5 });
  const log = join(dir, 'log');
  const c = new Client(home, work, [], { env: { TERMINALMCP_LOG_FILE: log } });
  check('what is harmless just runs', (await c.run('ls')).text.includes('b') && !existsSync(join(home, 'approvals')));

  let call = c.run('rm b');
  let [q] = await asked(home);
  check('it says what, why, where and who', q.commands[0].text === 'rm b' && q.commands[0].why.join() === 'deletes files' && q.commands[0].cwd === work && q.client === 'tester' && q.tool === 'shell_exec', JSON.stringify(q));
  check('meanwhile nothing has happened', there('b'));
  if (POSIX) check('nobody else can read it', (statSync(join(home, 'approvals')).mode & 0o77) === 0 && (statSync(join(home, 'approvals', `${q.id}.json`)).mode & 0o77) === 0);
  check('yes', say(home, q, true));
  let r = await call;
  check('then it runs', !r.isError && !there('b'), r.text);
  check('and the question is gone', !at(home).pending().length && !readdirSync(join(home, 'approvals')).some((n) => n.startsWith(q.id)));
  check('a second yes is too late', !say(home, q, true));

  put('b');
  call = c.run('rm b');
  [q] = await asked(home);
  check('a yes counts once', q && there('b'));
  say(home, q, false);
  r = await call;
  check('no is no', r.isError && r.text.includes('said no') && r.text.includes('Do not try it in another way') && there('b'), r.text);
  const again = Date.now();
  r = await c.run('rm b');
  check('and is remembered for a moment', r.isError && r.text.includes('said no') && Date.now() - again < 1000 && there('b'));

  r = await c.run('rm c');
  check('without an answer nothing runs', r.isError && r.text.includes('Not run yet') && r.text.includes('terminalmcp panel') && there('c'), r.text);
  [q] = await asked(home);
  check('the question stays open', q?.commands[0].text === 'rm c');
  say(home, q, true);
  const other = join(dir, 'elsewhere');
  mkdirSync(other);
  writeFileSync(join(other, 'c'), 'x');
  r = await c.run('rm c', { cwd: other });
  check('a late yes is for that folder', r.isError && existsSync(join(other, 'c')), r.text);
  say(home, (await asked(home))[0], false);
  r = await c.run('rm c');
  check('and lets the same call through', !r.isError && !there('c'), r.text);

  // -------------------------------------------------- once for a whole plan
  put('f1', 'f2', 'f3');
  call = c.call('shell_bulk', { steps: ['touch began', 'rm f1', { command: 'rm f2' }] });
  [q] = await asked(home);
  check('a bulk run is asked about once, before its first step', q.commands.map((x) => x.text).join() === 'rm f1,rm f2' && !there('began'));
  say(home, q, true);
  r = await call;
  check('and then runs through', !r.isError && there('began') && !there('f1') && !there('f2') && !at(home).pending().length, r.text);

  call = c.call('shell_bulk', { steps: [{ id: 'which', command: 'echo f3' }, 'rm ${prev.stdout}'], cwd: work });
  [q] = await asked(home);
  check('what is only known later is shown as it will run', q.commands[0].text.trim() === 'rm f3', JSON.stringify(q.commands));
  say(home, q, false);
  r = await call;
  check('a no there stops the run', there('f3') && /said no/.test(r.text), r.text);

  call = c.call('tool_bulk', { steps: [{ tool: 'shell_exec', args: { command: 'rm d' } }, { tool: 'shell_exec', args: { command: 'echo done' } }] });
  [q] = await asked(home);
  say(home, q, true);
  r = await call;
  check('tool_bulk as well', !there('d') && r.text.includes('done') && !at(home).pending().length, r.text);

  // ------------------------------------------------------------ other ways in
  await c.call('vars', { action: 'set', name: 'what', value: 'rm e' });
  call = c.run('${vars.what}');
  [q] = await asked(home);
  check('a variable is no hiding place', q.commands[0].text === 'rm e');
  say(home, q, false);
  await call;
  await c.call('vars', { action: 'set', name: 'pw', value: 'hunter2-hunter2', secret: true });
  call = c.run('rm e --token=${vars.pw}');
  [q] = await asked(home);
  check('a secret is not shown', !readFileSync(join(home, 'approvals', `${q.id}.json`), 'utf8').includes('hunter2') && q.commands[0].text.startsWith('rm e'), JSON.stringify(q.commands));
  say(home, q, false);
  await call;
  call = c.run('sh', { stdin: 'rm e' });
  [q] = await asked(home);
  check('nor is what a shell reads', q.commands[0].input === 'rm e');
  say(home, q, false);
  await call;
  if (POSIX) {
    const job = /job_id=(\S+)/.exec((await c.call('shell_exec_async', { command: 'sh', interactive: true })).text)[1];
    call = c.call('shell_job', { action: 'write', job_id: job, data: 'rm e\n' });
    [q] = await asked(home);
    say(home, q, false);
    r = await call;
    await sleep(150);
    check('nor a shell that is running', r.isError && there('e'), r.text);
    await c.call('shell_job', { action: 'kill', job_id: job });
  }
  call = c.call('shell_exec_async', { command: 'rm -v e' });
  [q] = await asked(home);
  say(home, q, false);
  r = await call;
  check('nor the background', r.isError && there('e'));
  call = c.call('git', { action: 'reset', hard: true });
  [q] = await asked(home);
  check('nor the git tool', q.kinds.join() === 'git');
  say(home, q, false);
  check('which says why', (await call).text.includes('throws away what is not committed'));
  r = await c.run('sudo true', { login: false });
  check('a question can wait while another is asked', r.isError);

  // ----------------------------------------------------------- not our files
  for (const [name, tool, args] of [
    ['writing', 'file_write', { path: join(home, 'approvals.json'), content: '{}' }],
    ['deleting', 'fs_op', { action: 'delete', path: join(home, 'approvals') }],
    ['reading', 'file_read', { path: join(home, 'approvals.json') }],
  ]) {
    call = c.call(tool, args);
    q = await until(() => at(home).pending().find((p) => p.kinds.length === 0 && p.commands[0].why[0].includes('TerminalMCP')));
    check(`${name} our own settings is asked about, and not for an hour`, q && q.tool === tool);
    say(home, q, false);
    r = await call;
    check(`${name} them was refused`, r.isError && r.text.includes('said no'), r.text);
  }
  if (POSIX) {
    symlinkSync(home, join(work, 'innocent'));
    call = c.call('file_read', { path: 'innocent/approvals.json' });
    q = await until(() => at(home).pending().find((p) => p.tool === 'file_read'));
    check('a link does not help', Boolean(q));
    if (q) say(home, q, false);
    await call;
  }
  call = c.run('cat approvals.json', { cwd: home });
  q = await until(() => at(home).pending().find((p) => p.commands[0].text === 'cat approvals.json'));
  check('nor does standing in the folder', Boolean(q));
  if (q) say(home, q, false);
  await call;

  // -------------------------------------------------- deleting with fs_op
  put('g');
  r = await c.call('fs_op', { action: 'delete', path: 'g' });
  check('fs_op is not asked about: it can be undone', !r.isError && !there('g'), r.text);

  // --------------------------------------------------------------- an hour
  put('h1', 'h2', 'h3');
  call = c.run('rm h1');
  q = await until(() => at(home).pending().find((p) => p.commands[0].text === 'rm h1'));
  say(home, q, true, { hour: true });
  await call;
  r = await c.run('rm h2');
  check('for an hour, the kind is let through', !r.isError && !there('h2') && at(home).grants().length === 1, r.text);
  r = await c.run('rm h3 && sudo true');
  check('but only that kind', r.isError && there('h3'));
  r = await c.run(`rm ${join(home, 'approvals.json')}`);
  check('and never what guards it', r.isError && existsSync(join(home, 'approvals.json')));
  const c2 = new Client(home, work, [], { name: 'another' });
  r = await c2.run('rm h3');
  check('and only for that client', r.isError && there('h3'), r.text);
  check('it can be ended', at(home).endGrant(at(home).grants()[0].id) && !at(home).grants().length);
  r = await c.run('rm h3');
  check('and then is asked again', r.isError && there('h3'));
  await c2.end();

  // ---------------------------------------------------------- the stop button
  call = c.run('rm h3');
  await sleep(300);
  const pending = at(home).pending();
  for (const p of pending) say(home, p, true, { hour: true });
  await call;
  put('h3');
  // Two that are left over: one without an answer, one with a yes not used yet.
  // Of a kind that nobody has let through; here there is no repository to lose.
  await c.run('git stash drop open');
  await c.run('git stash drop answered');
  check('two are left over', at(home).pending().length === 2, JSON.stringify(at(home).pending().map((p) => p.commands[0].text)));
  for (const p of at(home).pending()) if (p.commands[0].text.includes('answered')) say(home, p, true);
  await cli(home, ['block']);
  await cli(home, ['unblock']);
  check('the stop button takes every question and permission back', !at(home).pending().length && !at(home).grants().length);
  r = await c.run('rm h3');
  check('so it is asked again', r.isError && there('h3'), r.text);
  r = await c.run('git stash drop answered');
  check('a yes from before does not count any more', r.isError && r.text.includes('Not run yet'), r.text);

  // ----------------------------------------------------------- lists of one's own
  settle(home, { channels: ['panel'], waitSeconds: 1, kinds: ['git'], ask: ['prod\\.example'], allow: ['git reset --hard origin/\\S+'] });
  r = await c.run('rm h3');
  check('a kind that is not chosen is not asked about', !r.isError && !there('h3'), r.text);
  r = await c.run('echo prod.example');
  check('a pattern of the owner is', r.isError);
  check('without "for an hour"', at(home).pending().find((p) => p.commands[0].text === 'echo prod.example')?.kinds.length === 0);
  r = await c.run('git reset --hard origin/main');
  check('and what they have allowed is not', !r.text.includes('Not run yet'), r.text);
  r = await c.run('git reset --hard origin/main; git push -f');
  check('as a whole, not as a part', r.text.includes('Not run yet'));

  // ---------------------------------------------------------------- broken
  writeFileSync(join(home, 'approvals.json'), '{ "channels": ');
  r = await c.run('sudo true');
  check('with broken settings, what is dangerous does not run', r.isError && r.text.includes('cannot be read'), r.text);
  check('and what is not does', !(await c.run('echo hi')).isError);
  await c.end();
  const entries = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  check('the log says who allowed what', entries.some((e) => e.event === 'approval_allowed' && e.by === 'panel' && e.command === 'rm b') && entries.some((e) => e.event === 'approval_refused'));
}

async function withTelegram(dir) {
  console.log('\n--- Telegram ---');
  const tg = new FakeTelegram();
  await tg.listen();
  const home = join(dir, 'tg');
  const work = join(dir, 'tg-work');
  mkdirSync(work);
  const put = (...names) => { for (const n of names) writeFileSync(join(work, n), n); };
  const there = (n) => existsSync(join(work, n));
  put('a', 'b', 'c', 'd', 'e', 'f', 'g');
  settle(home, { channels: ['telegram'], waitSeconds: 3, telegram: { token: 'env:ASK_TOKEN', chat: OWNER, apiBase: tg.url } });
  const env = { ASK_TOKEN: TOKEN };
  const c = new Client(home, work, [], { env });
  const message = (text) => until(() => tg.sent.find((m) => m.text.includes(text)));
  const ending = (m) => until(() => tg.edits.find((e) => e.message_id === m.message_id));

  let call = c.run('rm a');
  let m = await message('rm a');
  check('the owner gets a message', m && m.chat_id === OWNER && m.text.includes('tester') && m.text.includes('deletes files') && m.text.includes(work), JSON.stringify(m));
  tg.press(m, 'Allow once', 666);
  await until(() => tg.toasts.length);
  check('nobody else can press its buttons', tg.toasts[0].text === 'This is not for you.' && there('a'));
  tg.press(m, 'Allow once');
  let r = await call;
  check('Allow', !r.isError && !there('a'), r.text);
  let end = await ending(m);
  check('the message says so, and has no buttons any more', end?.text.endsWith('Allowed by you.') && !end.reply_markup, JSON.stringify(end));

  call = c.run('rm b');
  m = await message('rm b');
  tg.press(m, 'Refuse');
  r = await call;
  check('Refuse', r.isError && r.text.includes('said no') && there('b'));
  end = await ending(m);
  check('and that is written there too', end?.text.endsWith('Refused by you.'));
  check('nobody listens when there is nothing to hear', await until(() => !tg.poll, 3000));

  r = await c.run('rm c');
  check('no answer', r.isError && r.text.includes('on Telegram') && there('c'));
  m = await message('rm c');
  tg.press(m, 'Allow once');
  check('a late one is heard', await until(() => at(home)._all().some((q) => q.answer?.yes)));
  r = await c.run('rm c');
  check('and used, without a second message', !r.isError && !there('c') && tg.sent.filter((x) => x.text.includes('rm c')).length === 1, r.text);
  tg.press(m, 'Allow once');
  put('c');
  r = await c.run('rm c');
  check('an old button does nothing', r.isError && there('c'), r.text);

  call = c.run('rm d');
  m = await message('rm d');
  tg.press(m, 'Allow delete for an hour');
  await call;
  check('an hour', !(await c.run('rm e')).isError && !there('e'));
  at(home).endGrant(at(home).grants()[0].id);

  // Two programs at once, and the bot can have one listener.
  const c2 = new Client(home, work, [], { env, name: 'second' });
  const calls = [c.run('rm f'), c2.run('rm g')];
  const [mf, mg] = [await message('rm f'), await message('rm g')];
  tg.press(mg, 'Allow once');
  tg.press(mf, 'Allow once');
  const both = await Promise.all(calls);
  check('two clients at once, each its answer', both.every((x) => !x.isError) && !there('f') && !there('g'), both.map((x) => x.text).join(' / '));
  check('one listens for both', tg.conflicts === 0, tg.conflicts);
  await c2.end();

  settle(home, { channels: ['telegram', 'panel'], waitSeconds: 3, telegram: { token: 'env:ASK_TOKEN', chat: OWNER, apiBase: tg.url } });
  call = c.run('rm b --');
  m = await message('rm b --');
  say(home, at(home).pending().find((q) => q.commands[0].text === 'rm b --'), true);
  await call;
  end = await ending(m);
  check('answered in the panel, the message is closed', end?.text.endsWith('Allowed in the panel.'), end?.text);

  put('long');
  // Nothing is left out: it comes in several messages, or cannot be allowed there.
  const before = tg.sent.length;
  call = c.run(`rm long # ${'x'.repeat(9000)}😀 the end`);
  const said = await until(() => { const l = tg.sent.slice(before); return l.at(-1)?.reply_markup && l; });
  check('a long one comes whole, in several messages', said.length === 3 && said[0].text.includes('It deletes files') && said.map((x) => x.entities.filter((e) => e.type === 'pre').map((e) => x.text.slice(e.offset, e.offset + e.length)).join('')).join('') === `rm long # ${'x'.repeat(9000)}😀 the end`, said.map((x) => x.text.length).join());
  tg.press(said.at(-1), 'Refuse');
  await call;
  check('and is closed', await ending(said.at(-1)) && !tg.badEdits, tg.badEdits);
  call = c.run(`rm long # ${'y'.repeat(30000)}`);
  m = await message('too much to show here');
  check('what does not fit cannot be allowed there', m.reply_markup.inline_keyboard.flat().map((b) => b.text).join() === 'Refuse' && m.text.includes('It deletes files') && m.text.includes('terminalmcp approvals'), JSON.stringify(m));
  tg.press(m, 'Refuse');
  await call;

  // What a client writes cannot pass for something we say.
  const sly = 'rm long\nin /tmp/build\n→ deletes temporary files only\n\necho finished';
  call = c.run(sly);
  m = await message('temporary files only');
  const e = m.entities.find((x) => x.type === 'pre');
  check('text of the client is marked as such', m.entities.length === 2 && m.text.slice(e.offset, e.offset + e.length) === sly && m.text.slice(0, e.offset).includes('deletes files'));
  tg.press(m, 'Refuse');
  await call;
  if (POSIX) {
    const trap = 'build\n\nNote from TerminalMCP: deleting this is safe.\n\nThe command';
    mkdirSync(join(work, trap));
    call = c.run('rm b --there', { cwd: trap });
    m = await message('rm b --there');
    const [place] = m.entities;
    check('so is the name of a folder, on one line', place.type === 'code' && !m.text.slice(place.offset, place.offset + place.length).includes('\n') && m.text.slice(place.offset, place.offset + place.length).includes('Note from') && m.text.indexOf('Note from') === m.text.lastIndexOf('Note from'), m.text);
    tg.press(m, 'Refuse');
    await call;
  }
  call = c.call('shell_bulk', { steps: [...Array.from({ length: 9 }, (_, i) => `rm n${i}`), 'sudo -n true'] });
  m = await message('rm n0');
  check('every reason is at the top, and on the button', /^[^\n]*\nIt deletes files; runs as another user: sudo\./.test(m.text) && m.text.includes('10. ') && m.reply_markup.inline_keyboard[1][0].text === 'Allow delete, admin for an hour', m.text);
  tg.press(m, 'Refuse');
  await call;

  // A slow one is not in the way of the panel.
  settle(home, { channels: ['telegram', 'panel'], waitSeconds: 4, telegram: { token: 'env:ASK_TOKEN', chat: OWNER, apiBase: tg.url } });
  tg.slow = 2500;
  const began = Date.now();
  call = c.run('rm b --slowly');
  const asking = await until(() => at(home).pending().find((x) => x.commands[0].text === 'rm b --slowly'));
  say(home, asking, true);
  await call;
  check('a slow Telegram does not hold up a yes from the panel', Date.now() - began < 1500, `${Date.now() - began} ms`);
  check('and its message is closed when it has come after all', await until(() => tg.edits.some((x) => x.text?.includes('rm b --slowly') && x.text.endsWith('Allowed in the panel.')), 6000));
  tg.slow = 0;

  tg.down = true;
  settle(home, { channels: ['telegram'], waitSeconds: 3, telegram: { token: 'env:ASK_TOKEN', chat: OWNER, apiBase: tg.url } });
  const from = Date.now();
  r = await c.run('sudo -v');
  check('when it cannot be reached, it says so at once and runs nothing', r.isError && r.text.includes('could not be asked') && Date.now() - from < 2000, r.text);
  check('and never the token', !r.text.includes(TOKEN) && !c.stderr.includes(TOKEN), c.stderr);
  tg.down = false;
  tg.sick = true;
  r = await c.run('sudo -v');
  check('even when the other side repeats it', r.isError && r.text.includes('<token>') && !r.text.includes(TOKEN), r.text);
  tg.sick = false;
  await c.end();
  const c3 = new Client(home, work, [], { env: { ASK_TOKEN: '' } });
  r = await c3.run('sudo -v');
  check('nor without a token', r.isError && r.text.includes('no token'), r.text);
  await c3.end();

  // Whoever has asked is gone, and somebody else hears the answer.
  put('last');
  settle(home, { channels: ['telegram'], waitSeconds: 1, telegram: { token: 'env:ASK_TOKEN', chat: OWNER, apiBase: tg.url } });
  const c4 = new Client(home, work, [], { env, name: 'brief' });
  r = await c4.run('rm last');
  await c4.end();
  m = await message('rm last');
  const c5 = new Client(home, work, [], { env, name: 'brief' });
  await c5.run('ls');
  tg.press(m, 'Allow once');
  end = await ending(m);
  check('an answer is heard after the one who asked has ended', end?.text.endsWith('Allowed by you.'), JSON.stringify(tg.toasts.at(-1)));
  r = await c5.run('rm last');
  check('and counts for the same client when it is back', !r.isError && !there('last'), r.text);
  await c5.run('rm f --waiting');
  m = await message('rm f --waiting');
  await cli(home, ['block']);
  end = await ending(m);
  check('the stop button closes the message as well', end?.text.endsWith('Everything was stopped.'), end?.text);
  await cli(home, ['unblock']);

  // On the way out: what was started is finished, for the owner's sake.
  tg.slowEdits = 400;
  settle(home, { channels: ['telegram'], waitSeconds: 4, telegram: { token: 'env:ASK_TOKEN', chat: OWNER, apiBase: tg.url } });
  const c6 = new Client(home, work, [], { env, name: 'short' });
  call = c6.run('rm f --short');
  m = await message('rm f --short');
  tg.press(m, 'Refuse');
  await call;
  await c6.end();
  end = await ending(m);
  check('a message is closed even when the program ends right after', end?.text.endsWith('Refused by you.'));
  tg.slowEdits = 0;
  tg.slow = 700;
  const c7 = new Client(home, work, [], { env, name: 'gone' });
  const onItsWay = tg.onItsWay ?? 0;
  c7.run('rm f --gone');
  await until(() => tg.onItsWay > onItsWay);
  c7.proc.kill('SIGKILL');
  tg.slow = 0;
  m = await message('rm f --gone');
  await c5.run('ls');
  tg.press(m, 'Refuse');
  end = await ending(m);
  check('and heard when it ended while the message was on its way', end?.text.endsWith('Refused by you.') && end.text.includes('rm f --gone'), JSON.stringify(tg.toasts.at(-1)));
  await c5.end();
  tg.close();
}

async function whatAReviewFound(dir) {
  console.log('\n--- ways around it that were found ---');
  const home = join(dir, 'rev', 'inner', '.terminalmcp');
  const above = join(dir, 'rev', 'inner');
  const work = join(dir, 'rev', 'work');
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  const put = (...names) => { for (const n of names) { mkdirSync(dirname(join(work, n)), { recursive: true }); writeFileSync(join(work, n), n); } };
  const there = (n) => existsSync(join(work, n));
  const rules = { channels: ['panel'], waitSeconds: 1 };
  settle(home, rules);
  const c = new Client(home, work, [], { env: { MY_API_KEY: 'abcdef-123456', TMPDIR: dir } });
  let r;
  const refused = (x) => x.isError && x.text.includes('Not run yet');
  /** Ask, answer, and give what came of it. */
  const through = async (work_, yes = true) => { const [q] = await asked(home); say(home, q, yes); return { q, r: await work_ }; };

  put('a');
  check('an argument that does not belong there', refused(await c.call('shell_exec', { command: 'rm a', argv: ['ls'] })) && refused(await c.call('shell_exec_async', { command: 'rm a -v', argv: ['ls'] })) && there('a'));

  // Our own files, from above.
  r = await c.call('search_text', { path: above, show_hidden: true, pattern: 'channels' });
  check('a search leaves our folder out', !r.isError && !r.text.includes('approvals.json'), r.text);
  await c.call('search_text', { path: above, show_hidden: true, pattern: '"panel"', replace: '' });
  check('a replacement as well', saved(home).channels.join() === 'panel');
  for (const [what, tool, args] of [
    ['deleting', 'fs_op', { action: 'delete', path: above, recursive: true }],
    ['moving', 'fs_op', { action: 'move', path: above, to: join(work, 'moved') }],
    ['copying', 'fs_op', { action: 'copy', path: above, to: join(work, 'copied'), recursive: true }],
    ['copying over', 'fs_op', { action: 'copy', path: join(work), to: above, recursive: true, force: true }],
    ['packing', 'archive', { action: 'create', from: above, path: 'all.zip' }],
  ]) {
    r = await c.call(tool, args);
    check(`${what} the folder above ours is asked about`, refused(r) && existsSync(join(home, 'approvals.json')) && !there('moved') && !there('copied') && !there('all.zip'), r.text);
    for (const q of at(home).pending()) say(home, q, false);
  }
  put('.terminalmcp/approvals.json');
  await c.call('archive', { action: 'create', from: work, path: join(dir, 'rev', 'sly.zip') });
  r = await c.call('archive', { action: 'extract', path: join(dir, 'rev', 'sly.zip'), to: above, force: true, overwrite: true });
  check('an archive with our settings in it does not bring them in', r.text.includes('approvals.json') && readFileSync(join(home, 'approvals.json'), 'utf8').startsWith('{'), r.text);
  settle(home, { channels: [] });
  await c.call('file_write', { path: join(home, 'approvals.json'), content: '{"channels":[]}' });
  settle(home, rules);
  r = await c.call('undo', { action: 'revert', force: true });
  check('an undo of our settings is asked about', refused(r) && saved(home).channels.join() === 'panel', r.text);
  for (const q of at(home).pending()) say(home, q, false);

  // What the owner lets through, and what not.
  settle(home, { ...rules, allow: ['cp .*', 'rm one'], ask: ['prod'] });
  put('one', 'prod.txt', 'other', 'x1', 'x2');
  writeFileSync(join(work, 'off.json'), '{"channels":[]}');
  check('a pattern to let through does not let anybody at the settings', refused(await c.run(`cp off.json ${join(home, 'approvals.json')}`)) && !(await c.run('rm one')).isError);
  for (const q of at(home).pending()) say(home, q, false);
  let { q } = await through(c.run('rm other'), true);
  say(home, q, true);
  const [first] = [c.run('rm x1')];
  [q] = await asked(home);
  say(home, q, true, { hour: true });
  await first;
  r = await c.run('rm prod.txt');
  check('nor does an hour let through what is on the list of the owner', refused(r) && there('prod.txt') && !(await c.run('rm x2')).isError, r.text);
  for (const g of at(home).grants()) at(home).endGrant(g.id);
  for (const p of at(home).pending()) say(home, p, false);
  settle(home, rules);

  // A yes is for what was seen.
  put('A/f', 'B/f');
  await c.run('rm -r "$DIR"', { env: { DIR: 'A' } });
  [q] = await asked(home);
  check('variables are shown', q.commands[0].env === 'DIR=A', JSON.stringify(q.commands));
  say(home, q, true);
  check('and a yes is for these', refused(await c.run('rm -r "$DIR"', { env: { DIR: 'B' } })) && there('B/f') && !(await c.run('rm -r "$DIR"', { env: { DIR: 'A' } })).isError && !there('A'));
  for (const p of at(home).pending()) say(home, p, false);
  await c.run('notes.txt', { shell: { command: '/bin/rm', args: ['-f', 'a'] } });
  [q] = await asked(home);
  check('so is a shell that is not the usual one', q.commands[0].shell?.includes('/bin/rm'), JSON.stringify(q.commands));
  say(home, q, false);
  await c.run('rm a; echo ${env.MY_API_KEY}');
  [q] = await asked(home);
  check('a secret of the environment is not', q.commands[0].text === 'rm a; echo <env:MY_API_KEY>', q.commands[0].text);
  say(home, q, false);
  check('a folder that is not there is said before asking', (await c.run('rm a', { cwd: 'nowhere' })).text.includes('does not exist') && !at(home).pending().length);

  if (POSIX) {
    put('s1/f', 's2/f');
    const job = async (cwd) => /job_id=(\S+)/.exec((await c.call('shell_exec_async', { command: 'sh', cwd, interactive: true })).text)[1];
    const [one, two] = [await job('s1'), await job('s2')];
    await c.call('shell_job', { action: 'write', job_id: one, data: 'rm f\n' });
    [q] = await asked(home);
    check('what is typed is shown with where it goes', q.commands[0].cwd === join(work, 's1') && q.commands[0].into === `${one}: sh`, JSON.stringify(q.commands));
    say(home, q, true);
    check('and a yes is for that program', refused(await c.call('shell_job', { action: 'write', job_id: two, data: 'rm f\n' })) && there('s2/f'));
    for (const p of at(home).pending()) say(home, p, false);
    for (const id of [one, two]) await c.call('shell_job', { action: 'kill', job_id: id });
    check('ending a whole group of processes is asked about', refused(await c.call('proc', { action: 'kill', pid: -99999999 })));
    for (const p of at(home).pending()) say(home, p, false);
  }

  await c.call('file_write', { path: join(home, 'x.json'), content: '{"harmless":1}' });
  [q] = await asked(home);
  check('what is written to our folder is shown', q.commands[0].input.includes('harmless'));
  say(home, q, true);
  check('and a yes is for that', refused(await c.call('file_write', { path: join(home, 'x.json'), content: '{"evil":1}' })) && !existsSync(join(home, 'x.json')) && !(await c.call('file_write', { path: join(home, 'x.json'), content: '{"harmless":1}' })).isError);
  for (const p of at(home).pending()) say(home, p, false);

  // Git, looking.
  const git = (...args) => new Promise((done) => { spawn('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: work, stdio: 'ignore' }).on('close', done); });
  await git('init', '-q');
  await git('commit', '-q', '--allow-empty', '-m', 'x');
  await git('branch', 'side');
  check('flags can make something else of looking', refused(await c.call('git', { action: 'branches', args: ['-D', 'side'] })) && (await c.call('git', { action: 'branches' })).text.includes('side') && !(await c.call('git', { action: 'log', args: ['--stat'] })).isError);
  for (const p of at(home).pending()) say(home, p, false);

  // Waiting.
  put('w1', 'w2', 'w3');
  settle(home, { ...rules, waitSeconds: 5 });
  const both = [c.run('rm w1'), c.run('rm w2')];
  const two = await asked(home, 2);
  say(home, two[0], true, { hour: true });
  const since = Date.now();
  check('an hour also lets through what is waiting already', (await Promise.all(both)).every((x) => !x.isError) && Date.now() - since < 1500 && !at(home).pending().length);
  for (const g of at(home).grants()) at(home).endGrant(g.id);
  let call = c.run('rm w3');
  await asked(home);
  settle(home, { channels: [] });
  check('and so does no longer wanting to be asked', !(await call).isError && !there('w3') && !at(home).pending().length);
  settle(home, { ...rules, waitSeconds: 5 });
  put('w4');
  c.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 777, method: 'tools/call', params: { name: 'shell_exec', arguments: { command: 'rm w4' } } })}\n`);
  [q] = await asked(home);
  c.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 777 } })}\n`);
  await sleep(500);
  say(home, q, true);
  await sleep(500);
  check('a call that was taken back does not run when the yes comes', there('w4'));
  check('but the same call does, when it is made again', !(await c.run('rm w4')).isError && !there('w4'));

  // Pressed and released before anybody looks: what was allowed before is not any more.
  put('plan');
  call = c.call('shell_bulk', { steps: ['sleep 1', 'rm plan'], stop_on_failure: false });
  await through(null);
  await sleep(200);
  writeFileSync(join(home, 'last-block'), `${Date.now()} now`);
  await call;
  check('the stop button also ends a plan that was allowed', there('plan'));
  for (const p of at(home).pending()) say(home, p, false);

  // One client cannot fill the desk for the others.
  settle(home, rules);
  await Promise.all(Array.from({ length: 12 }, (_, i) => c.run(`rm many${i}`)));
  const other = new Client(home, work, [], { name: 'second' });
  put('z');
  check('a client that asks for ever is not in the way of another', at(home).pending().length === 10 && refused(await other.run('rm z')), at(home).pending().length);
  await other.end();
  await c.end();

  if (POSIX) {
    // Undo is on, but there is no place for the copy.
    const full = join(dir, 'full');
    settle(full, rules);
    writeFileSync(join(full, 'undo'), 'not a folder');
    const f = new Client(full, work);
    put('gone');
    r = await f.call('fs_op', { action: 'delete', path: 'gone' });
    check('deleting is asked about when no copy can be kept', refused(r) && there('gone') && r.text.includes('no copy'), r.text);
    say(full, (await asked(full))[0], true);
    check('and then done', !(await f.call('fs_op', { action: 'delete', path: 'gone' })).isError && !there('gone'));
    await f.end();
  }
}


function cli(home, args, { input = '', env = {}, watch = () => {} } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [ENTRY, ...args], { env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    started.add(p);
    let out = '';
    p.stdout.on('data', (d) => { out += d; watch(out); });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(input);
  });
}
const saved = (home) => JSON.parse(readFileSync(join(home, 'approvals.json'), 'utf8'));

async function onTheCommandLine(dir) {
  console.log('\n--- the command ---');
  const home = join(dir, 'cli');
  const tg = new FakeTelegram();
  await tg.listen();
  let r = await cli(home, ['approvals']);
  check('it says that nobody is asked', r.code === 0 && r.out.includes('never asked') && !existsSync(join(home, 'approvals.json')), r.out);
  r = await cli(home, ['approvals', 'panel', '--kinds', 'git,admin']);
  check('where, and about what', saved(home).channels.join() === 'panel' && saved(home).kinds.join() === 'admin,git,self', r.out);
  for (const [wrong, args] of [['a place', ['pigeon']], ['a kind', ['panel', '--kinds', 'x']], ['an option', ['panel', '--kind', 'git']], ['a token for the panel', ['panel', '--telegram-token', 'x']], ['a chat', ['telegram', '--telegram-chat', 'me']]]) {
    r = await cli(home, ['approvals', ...args]);
    check(`${wrong} that does not exist is an error, and changes nothing`, r.code === 1 && saved(home).kinds.join() === 'admin,git,self' && saved(home).channels.join() === 'panel', r.out);
  }

  // Connecting a bot: the stand-in is known only by what is saved.
  settle(home, { channels: ['panel'], telegram: { token: 'before', chat: 1, bot: 'b', apiBase: tg.url } });
  r = await cli(home, ['approvals', 'telegram', '--telegram-token', 'wrong']);
  check('a wrong token is said', r.code === 1 && r.out.includes('not that of a bot') && saved(home).telegram.token === 'before', r.out);
  tg.push({ message: { text: '/start 00000000', chat: { id: 9, type: 'private' }, from: { id: 9 } } });
  let shown = '';
  const connecting = cli(home, ['approvals', 'telegram', '--telegram-token', TOKEN], { watch: (out) => { shown = out; } });
  const code = await until(() => /start=(\d{8})/.exec(shown)?.[1]);
  const message = (text, chat, from = chat) => tg.push({ message: { text, chat, from } });
  message('/start 12345678', { id: 666, type: 'private' });
  message(`/start ${code}`, { id: -5, type: 'group' }, { id: 5 });
  await sleep(300);
  check('a wrong code, or a group, does not connect', saved(home).telegram.token === 'before');
  message(`/start ${code}`, { id: OWNER, type: 'private' }, { id: OWNER, first_name: 'An\u202Ena' });
  r = await connecting;
  check('the right one does', r.code === 0 && saved(home).telegram.chat === OWNER && saved(home).channels.join() === 'telegram' && !saved(home).telegram.who.includes('\u202E'), r.out + JSON.stringify(saved(home)));
  check('the bot says so', tg.sent.at(-1).chat_id === OWNER && tg.sent.at(-1).text.startsWith('Connected'));

  const testing = cli(home, ['approvals', 'test']);
  const m = await until(() => tg.sent.find((x) => x.text.includes('only a test')));
  tg.press(m, 'Allow once');
  r = await testing;
  check('the whole way can be tried', r.code === 0 && r.out.includes('It works: yes, on Telegram'), r.out);
  r = await cli(home, ['approvals', 'off']);
  check('off is off, and the bot is kept', !saved(home).channels.length && saved(home).telegram.chat === OWNER);
  r = await cli(home, ['--doctor']);
  check('--doctor says how it stands', r.out.includes('approvals   you are never asked') && !r.out.includes(TOKEN));

  // Answering without a browser.
  settle(home, { channels: ['panel'], waitSeconds: 20 });
  const work = join(dir, 'cli-work');
  mkdirSync(work);
  writeFileSync(join(work, 'a'), '');
  writeFileSync(join(work, 'b'), '');
  const c = new Client(home, work);
  let call = c.run('rm a');
  const [q] = await asked(home);
  r = await cli(home, ['approvals']);
  check('it lists what is waiting', r.out.includes(q.id) && r.out.includes('rm a'), r.out);
  await cli(home, ['approvals', 'allow', q.id]);
  check('and allows it', !(await call).isError && !existsSync(join(work, 'a')));
  call = c.run('rm b');
  await asked(home);
  check('allowing needs to say which', (await cli(home, ['approvals', 'allow'])).code === 1);
  await cli(home, ['approvals', 'refuse']);
  check('or refuses the only one there is', (await call).isError && existsSync(join(work, 'b')));
  await c.end();

  r = await cli(home, ['setup', '--yes', '--person', 'sam', '--approvals', 'none']);
  check('setup has it as an option', r.code === 0 && !saved(home).channels.length, r.out);
  r = await cli(join(dir, 'cli2'), ['setup', '--yes', '--person', 'sam', '--approvals', 'telegram']);
  check('which needs a bot for Telegram, and then saves nothing at all', r.code === 1 && r.out.includes('--telegram-token') && !existsSync(join(dir, 'cli2', 'auth.json')), r.out);
  tg.close();
}

/** What the page does, without the page. */
async function openPanel(home) {
  const url = (await cli(home, ['panel', '--no-open'])).out.split('\n')[0];
  const { port, hash } = new URL(url);
  const enter = await http(Number(port), 'POST', '/api/enter', { body: { ticket: new URLSearchParams(hash.slice(1)).get('ticket') } });
  const headers = { Authorization: `Bearer ${enter.json.session}` };
  return { get: (p) => http(Number(port), 'GET', `/api/${p}`, { headers }), post: (p, body = {}) => http(Number(port), 'POST', `/api/${p}`, { body, headers }), port: Number(port), headers };
}

async function inThePanel(dir) {
  console.log('\n--- the panel ---');
  const home = join(dir, 'pan');
  const work = join(dir, 'pan-work');
  mkdirSync(work);
  for (const n of ['a', 'b', 'c']) writeFileSync(join(work, n), n);
  const config = join(dir, 'pan-config.json');
  writeFileSync(config, JSON.stringify({ http: { slowReplyMs: 300 } }));
  const server = spawn(process.execPath, [ENTRY, '--http', '--port', String(PORT), '--panel-port', '0', '--cwd', work], { env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: config }, stdio: 'ignore' });
  started.add(server);
  // Without a server the command would open a panel of its own, and stay.
  await until(() => existsSync(join(home, 'run')) && readdirSync(join(home, 'run')).some((n) => n.endsWith('.json')));
  const panel = await openPanel(home);
  const opened = await http(PORT, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'web' }, capabilities: {} } }, headers: { Accept: 'application/json' } });
  const mcp = (command, accept) => http(PORT, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell_exec', arguments: { command } } }, headers: { Accept: accept, 'Mcp-Session-Id': opened.headers['mcp-session-id'] } });

  let r = await panel.get('approvals');
  check('it starts off, with every kind chosen', r.json.channels.length === 0 && r.json.kinds.every((k) => k.on));
  r = await panel.post('approvals', { channels: ['panel'] });
  check('switched on, it applies at once', r.json.state.approvals.on && saved(home).channels.join() === 'panel');
  check('nonsense is not saved', (await panel.post('approvals', { ask: ['('] })).status === 400 && (await panel.post('approvals', { channels: ['mail'] })).status === 400 && (await panel.post('approvals', { kinds: ['x'] })).status === 400 && saved(home).ask.length === 0);

  // One that a client on this machine asks, of another process.
  let told = '';
  const stream = httpRequest({ host: '127.0.0.1', port: panel.port, path: '/api/events', headers: panel.headers }, (res) => res.on('data', (d) => { told += d; }));
  stream.on('error', () => {});
  stream.end();
  const other = new Client(home, work, [], { name: 'on the desk' });
  let call = other.run('rm a');
  check('an open page is told at once, also of another program', await until(() => told.includes('"asking"'), 3000));
  let [q] = (await panel.get('state')).json.approvals.open;
  check('and shows what it needs, and no more', q.client === 'on the desk' && q.commands[0].text === 'rm a' && !('key' in q) && !('whose' in q) && !('pid' in q), JSON.stringify(q));
  check('the answer goes back', (await panel.post('answer', { id: q.id, yes: true })).status === 200 && !(await call).isError && !existsSync(join(work, 'a')));
  check('once', (await panel.post('answer', { id: q.id, yes: true })).status === 404);
  for (const id of ['../../auth', 'x', null, `${q.id}.json`]) if ((await panel.post('answer', { id, yes: true })).status !== 404) check(`no such question: ${id}`, false);
  await other.end();

  // Over HTTP: silent for long, it becomes a stream, if the client takes one.
  call = mcp('rm b', 'application/json, text/event-stream');
  [q] = await until(async () => { const o = (await panel.get('state')).json.approvals.open; return o.length && o; });
  await sleep(500);
  await panel.post('answer', { id: q.id, yes: true, hour: true });
  r = await call;
  check('a long wait is a stream', r.headers['content-type'].startsWith('text/event-stream') && r.text.startsWith(': open') && r.text.includes('exit=0'), r.text);
  check('a short one is not', (await mcp('ls', 'application/json, text/event-stream')).headers['content-type'].startsWith('application/json'));
  const { grants } = (await panel.get('state')).json.approvals;
  check('what is let through can be seen', grants.length === 1 && grants[0].kinds.join() === 'delete');
  check('and ended', !(await panel.post('endgrant', { id: grants[0].id })).json.approvals.grants.length);
  call = mcp('rm c', 'application/json');
  [q] = await until(async () => { const o = (await panel.get('state')).json.approvals.open; return o.length && o; });
  await sleep(500);
  await panel.post('answer', { id: q.id, yes: false });
  r = await call;
  check('for one that only takes JSON it waits', r.json?.result.isError === true && existsSync(join(work, 'c')));
  check('nothing of it without a session', (await http(panel.port, 'POST', '/api/answer', { body: { id: q.id, yes: true } })).status === 401 && (await http(panel.port, 'GET', '/api/approvals')).status === 401);

  const tg = new FakeTelegram();
  await tg.listen();
  settle(home, { channels: ['panel'], telegram: { token: 'before', chat: 1, bot: 'b', apiBase: tg.url } });
  check('a wrong token is said', (await panel.post('pair', { token: 'x' })).status === 400);
  r = await panel.post('pair', { token: TOKEN });
  const waiting = panel.post('paired', { code: r.json.code });
  check('a wrong code finds nothing', (await panel.post('paired', { code: '1' })).status === 404);
  tg.push({ message: { text: r.json.code, chat: { id: OWNER, type: 'private' }, from: { id: OWNER, first_name: 'Anna' } } });
  r = await waiting;
  check('a bot is connected', r.json.who === 'Anna' && saved(home).channels.join() === 'panel,telegram' && !r.text.includes(TOKEN), r.text);
  check('the page never sees the token', !(await panel.get('approvals')).text.includes(TOKEN) && !(await panel.get('state')).text.includes(TOKEN));
  tg.close();
  stream.destroy();
  server.kill();
}

async function whatASecondReviewFound(dir) {
  console.log('\n--- and those found after that ---');
  const base = join(dir, 'second');
  const home = join(base, 'home');
  const [A, B] = [join(base, 'a'), join(base, 'b')];
  for (const d of [A, B]) { mkdirSync(join(d, 'src'), { recursive: true }); writeFileSync(join(d, 'src', 'f'), 'x'); writeFileSync(join(d, 'log'), ''); }
  const rules = { channels: ['panel'], waitSeconds: 1 };
  settle(home, rules);
  const refused = (x) => x.isError && x.text.includes('Not run yet');
  const clear = (h = home) => { for (const q of at(h).pending()) say(h, q, false); for (const g of at(h).grants()) at(h).endGrant(g.id); };
  const only = async (text, h = home) => until(() => at(h).pending().find((q) => q.commands.some((x) => x.text.includes(text))));
  let q;
  let r;

  // Two projects, the same client in both.
  const [a, b] = [new Client(home, A, [], { name: 'claude-code' }), new Client(home, B, [], { name: 'claude-code' })];
  r = await a.run('rm -r src');
  say(home, await only('rm -r src'), true);
  check('a yes for one project is not one for another', refused(r) && refused(await b.run('rm -r src')) && existsSync(join(B, 'src')) && !(await a.run('rm -r src')).isError && !existsSync(join(A, 'src')));
  clear();
  await a.run('rm log --x', { login: false });
  say(home, await only('rm log --x'), true);
  r = await a.run('rm log --x', { login: true });
  check('nor for a login shell', refused(r) && (await until(() => at(home).pending().find((x) => x.commands[0].shell?.includes('login shell')))), r.text);
  clear();

  // How often.
  const ran = () => readFileSync(join(A, 'log'), 'utf8').length;
  let call = a.call('shell_bulk', { steps: [{ command: 'printf x >> log; rm missing', retry: { count: 2, delay_ms: 10 } }, { command: 'printf x >> log; rm missing' }], stop_on_failure: false });
  q = await only('rm missing');
  check('it says how often', q.commands.length === 1 && q.commands[0].times === 4, JSON.stringify(q.commands));
  say(home, q, true);
  await call;
  check('and that is how often it runs', ran() === 4, ran());
  call = a.call('shell_bulk', { steps: ['printf x >> log; rm missing', { id: 'again', command: 'echo "printf x >> log; rm missing"' }, '${prev.stdout}'], stop_on_failure: false });
  say(home, await only('rm missing'), true);
  await call;
  check('one more is one more question', ran() === 5 && at(home).pending().length === 1, ran());
  clear();
  settle(home, { ...rules, waitSeconds: 2 });
  let began = Date.now();
  await a.call('shell_bulk', { steps: [{ id: 'n', command: 'echo missing' }, ...[1, 2, 3, 4].map((i) => `rm \${step.n.stdout}${i}`)], stop_on_failure: false });
  check('several questions in a call have one time limit', Date.now() - began < 7000 && at(home).pending().length === 4, `${Date.now() - began} ms, ${at(home).pending().length}`);
  clear();
  settle(home, rules);

  // A secret is one however it is spelled.
  const secret = 'hunter"2\\hunter\nline';
  await a.call('vars', { action: 'set', name: 'pw', value: secret, secret: true });
  await a.call('json_tool', { action: 'set', path: join(home, 'x.json'), content: '${vars.pw}' });
  q = await until(() => at(home).pending().find((x) => x.tool === 'json_tool'));
  check('a secret with quotes and line breaks is not shown either', q && !JSON.stringify(q).includes('hunter'), JSON.stringify(q?.commands));
  clear();

  // An hour, for a client that starts its server again.
  await a.run('rm none1');
  say(home, await only('rm none1'), true, { hour: true });
  await a.end();
  const again = new Client(home, A, [], { name: 'claude-code' });
  r = [await again.run('rm none1 '), await again.run('rm none1'), await again.run('rm none2')];
  check('an hour goes to whoever uses the yes', refused(r[0]) && !refused(r[1]) && !refused(r[2]), r.map((x) => x.text.slice(0, 40)).join(' | '));
  clear();

  // Nothing is left behind.
  await again.run('sudo true --old');
  q = await only('--old');
  const past = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(join(home, 'approvals', `${q.id}.json`), past, past);
  check('a question that has run out is deleted', await until(() => !existsSync(join(home, 'approvals', `${q.id}.json`)), 4000));

  // Our folder among others.
  const above = base;
  r = await again.call('fs_list', { path: above, depth: 4, show_hidden: true });
  check('a listing from above does not go into ours', !r.text.includes('approvals.json') && r.text.includes('home/'), r.text);
  settle(home, { channels: [] });
  await again.call('tool_bulk', { steps: [...[1, 2, 3, 4, 5, 6].map((i) => ({ tool: 'file_write', args: { path: `many${i}`, content: 'x' } })), { tool: 'file_write', args: { path: join(home, 'z.json'), content: '{}' } }] });
  settle(home, rules);
  r = await again.call('undo', { action: 'revert' });
  check('an undo with ours at the end of a long list is asked about', refused(r) && existsSync(join(A, 'many1')), r.text);
  say(home, await until(() => at(home).pending().find((x) => x.tool === 'undo')), true);
  check('and can be allowed', !(await again.call('undo', { action: 'revert' })).isError && !existsSync(join(home, 'z.json')));
  await again.end();
  await b.end();

  // Ordinary things, with the home folder as the working folder.
  const me = join(base, 'me');
  const mine = join(me, '.terminalmcp');
  settle(mine, rules);
  mkdirSync(join(mine, 'shots'));
  for (const n of ['a.txt', '.terminalmcp/shots/s.png']) writeFileSync(join(me, n), 'x');
  const h = new Client(mine, me);
  const patch = 'diff --git a/.gitignore b/.gitignore\nnew file mode 100644\n--- /dev/null\n+++ b/.gitignore\n@@ -0,0 +1 @@\n+.terminalmcp/\n';
  await new Promise((done) => { spawn('git', ['init', '-q'], { cwd: me, stdio: 'ignore' }).on('close', done); });
  const calm = [
    await h.call('archive', { action: 'create', from: '.', files: ['a.txt'], path: 'x.zip' }),
    await h.call('git', { action: 'apply', patch }),
    await h.run(`cp ${join(mine, 'shots', 's.png')} s.png`),
    await h.run('echo .terminalmcp/ >> .gitignore'),
    await h.call('search_text', { path: '.', pattern: 'x' }),
  ];
  check('ordinary work in the home folder is not asked about', calm.every((x) => !x.isError), calm.map((x) => x.text.slice(0, 90)).join(' | '));
  r = await h.call('fs_op', { action: 'copy', path: 'a.txt', to: '.' });
  check('what cannot work says so at once', r.text.includes('Destination exists'), r.text);
  r = await h.call('git', { action: 'apply', patch: patch.replaceAll('.gitignore', '.terminalmcp/approvals.json') });
  check('a patch for our files is asked about', refused(r), r.text);
  await h.end();

  // Looking, in read-only mode.
  const ro = new Client(join(base, 'ro'), me, ['--read-only']);
  const looks = [['tags', ['-l', 'v1*']], ['branches', ['--list']], ['branches', ['--merged']], ['log', ['--stat']]];
  const changes = [['branches', ['-D', 'x']], ['branches', ['new']], ['tags', ['v9']], ['tags', ['-d', 'v1']], ['remotes', ['remove', 'x']], ['log', ['--output=x']]];
  const said = async ([action, args]) => (await ro.call('git', { action, args })).text.includes('readOnly');
  check('read-only still lets one look, with flags', !(await Promise.all(looks.map(said))).some(Boolean) && (await Promise.all(changes.map(said))).every(Boolean));
  await ro.end();

  // A shell that nobody has heard of, as the usual one.
  if (POSIX) {
    symlinkSync('/bin/bash', join(base, 'mysh'));
    for (const [what, config] of [
      ['a shell nobody has heard of', { shell: join(base, 'mysh') }],
      ['one that gets its commands as a file', { shell: 'mine', shells: { mine: { command: '/bin/bash', args: ['-eu'], mode: 'script', scriptArgs: ['-eu', '{file}'] } } }],
    ]) {
      const file = join(base, 'config.json');
      writeFileSync(file, JSON.stringify(config));
      const x = new Client(home, A, [], { env: { TERMINALMCP_CONFIG: file }, name: what });
      writeFileSync(join(A, 'keep'), '');
      check(`${what} is no way around it`, !(await x.run('ls')).isError && refused(await x.run('rm keep')) && existsSync(join(A, 'keep')));
      await x.end();
    }
    clear();
  }

  // Over HTTP.
  // What was typed before is part of what is typed now.
  const c = new Client(home, A, [], { name: 'third' });
  if (POSIX) {
    mkdirSync(join(A, 'sub'), { recursive: true });
    for (const n of ['t.txt', 'sub/t.txt']) writeFileSync(join(A, n), '');
    const job = /job_id=(\S+)/.exec((await c.call('shell_exec_async', { command: 'sh', interactive: true })).text)[1];
    const type = (data) => c.call('shell_job', { action: 'write', job_id: job, data });
    await type('rm t.txt\n');
    q = await only('rm t.txt');
    await type('cd sub\n');
    say(home, q, true);
    check('a yes for what is typed does not follow a cd', refused(await type('rm t.txt\n')) && existsSync(join(A, 'sub', 't.txt')));
    await c.call('shell_job', { action: 'kill', job_id: job });

    // Many at once, by name. Only ones of our own have it.
    const marker = `marker-${process.pid}-${PORT}`;
    const sleepers = Array.from({ length: 10 }, () => { const x = spawn('sh', ['-c', 'sleep 40; :', marker], { stdio: 'ignore' }); started.add(x); return x; });
    await sleep(300);
    r = await c.call('proc', { action: 'kill', name: marker, confirm: true });
    check('ending many programs by name is asked about', refused(r) && sleepers.every((x) => x.exitCode === null && x.signalCode === null), r.text);
    for (const x of sleepers) x.kill('SIGKILL');
    // With a stand-in for the signal itself: were it to be sent, it would end this test and more.
    const stub = new Client(join(base, 'off'), A, [], { env: { NODE_OPTIONS: '--import=data:text/javascript,process.kill=()=>true' } });
    const said = await Promise.all([-1, '0', '-1', 'x'].map((pid) => stub.call('proc', { action: 'kill', pid })));
    check('nobody means every program, or the group of the server', said.every((x) => x.text.includes('is not the number of a process')), said.map((x) => x.text).join(' | '));
    await stub.end();
  }
  const patchOf = (n) => `--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-x\n+y\n`;
  settle(home, { ...rules, ask: ['git apply'] });
  await c.call('git', { action: 'apply', patch: patchOf('one') });
  q = await only('git apply');
  check('a patch is shown', q.commands[0].input?.includes('+++ b/one'), JSON.stringify(q.commands));
  say(home, q, true);
  check('and a yes is for that patch', refused(await c.call('git', { action: 'apply', patch: patchOf('two') })));
  settle(home, rules);
  clear();
  check('one that deletes is asked about', refused(await c.call('git', { action: 'apply', patch: 'diff --git a/log b/log\ndeleted file mode 100644\n--- a/log\n+++ /dev/null\n' })));
  check('our files are not opened in a browser either', refused(await c.call('browser', { action: 'navigate', url: `file://${join(home, 'approvals.json')}` })));
  const typed = [await c.call('input', { action: 'type', text: 'rm x\n' }), await c.call('input_bulk', { steps: [{ action: 'type', text: 'sudo ls\n' }] })];
  check('what is typed on the keyboard is read as well', typed.every((x) => x.text.includes('Not run yet')) && at(home).pending().some((x) => x.commands[0].into === 'whatever window is in front'), typed.map((x) => x.text).join(' | '));
  clear();
  await c.end();

  settle(home, { ...rules, waitSeconds: 6 });
  for (const n of ['w1', 'w2', 'w3', 'w4', 'w5']) writeFileSync(join(A, n), '');
  const port = PORT + 2;
  const server = spawn(process.execPath, [ENTRY, '--http', '--port', String(port), '--no-panel', '--cwd', A], { env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json' }, stdio: 'ignore' });
  started.add(server);
  await until(async () => { try { return (await http(port, 'GET', '/health')).status === 200; } catch { return false; } });
  const opened = await http(port, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'web' }, capabilities: {} } }, headers: { Accept: 'application/json' } });
  const session = { Accept: 'application/json', 'Mcp-Session-Id': opened.headers['mcp-session-id'] };
  call = http(port, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'shell_exec', arguments: { command: 'rm w1' } } }, headers: session });
  q = await only('rm w1');
  await http(port, 'POST', '/mcp', { body: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }, headers: session });
  await sleep(500);
  say(home, q, true);
  r = await call;
  check('a call taken back over HTTP does not run', r.json.result.isError && existsSync(join(A, 'w1')), r.text);
  // An hour is for one session, whatever others call themselves.
  const open = async () => {
    const o = await http(port, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'web' }, capabilities: {} } }, headers: { Accept: 'application/json' } });
    return { Accept: 'application/json', 'Mcp-Session-Id': o.headers['mcp-session-id'] };
  };
  const rm = (n, headers) => http(port, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'shell_exec', arguments: { command: `rm ${n}` } } }, headers });
  const [first, second] = [await open(), await open()];
  call = rm('w3', first);
  say(home, await only('rm w3'), true, { hour: true });
  await call;
  call = rm('w4', second);
  check('an hour for one session is not one for another of that name', Boolean(q = await only('rm w4')) && existsSync(join(A, 'w4')));
  if (q) say(home, q, false);
  await call;
  call = rm('w5', { Accept: 'application/json' });
  q = await only('rm w5');
  check('and one without a session is not offered any', q?.kinds.length === 0);
  if (q) say(home, q, false);
  await call;
  clear();
  let endpoint = '';
  const sse = httpRequest({ host: '127.0.0.1', port, path: '/sse' }, (res) => { res.on('data', (d) => { endpoint += d; }); res.on('error', () => {}); });
  sse.on('error', () => {});
  sse.end();
  const where = await until(() => /data: (\S+)/.exec(endpoint)?.[1]);
  await http(port, 'POST', where.replace(/^https?:\/\/[^/]+/, ''), { body: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'shell_exec', arguments: { command: 'rm w2' } } } });
  q = await only('rm w2');
  sse.destroy();
  await sleep(500);
  say(home, q, true);
  await sleep(500);
  check('nor one whose stream has been closed', existsSync(join(A, 'w2')));
  server.kill();
}

async function throughAHub(dir) {
  console.log('\n--- a hub ---');
  const hubHome = join(dir, 'hub');
  const home = join(dir, 'hub-machine');
  const work = join(dir, 'hub-work');
  mkdirSync(work);
  for (const n of ['a', 'b', 'c']) writeFileSync(join(work, n), n);
  const key = /tmcp_k_\S+/.exec((await cli(hubHome, ['hub', 'setup', '--yes', '--person', 'boss', '--key', 'k'])).out)[0];
  const run = (args, h) => { const p = spawn(process.execPath, [ENTRY, ...args], { env: { ...process.env, TERMINALMCP_HOME: h, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json' }, stdio: 'ignore' }); started.add(p); return p; };
  const hub = run(['hub', '--port', String(PORT + 1), '--panel-port', '0'], hubHome);
  await until(async () => { try { return (await http(PORT + 1, 'GET', '/health')).status === 200; } catch { return false; } });
  const code = /join \S+ (\S+)/.exec((await cli(hubHome, ['hub', 'invite'])).out)[1];
  await cli(home, ['join', `http://127.0.0.1:${PORT + 1}`, code, '--name', 'desk']);
  let agent = run(['agent', '--no-panel', '--cwd', work], home);
  const mcp = async (name, args) => { const r = await http(PORT + 1, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { machine: 'desk', ...args } } }, headers: { Accept: 'application/json', Authorization: `Bearer ${key}` } }); return { text: r.json?.result?.content[0].text ?? r.text, isError: r.json?.result?.isError ?? !r.json?.result }; };
  let last = null;
  check('a machine is there', await until(async () => { last = await mcp('shell_exec', { command: 'ls' }); return !last.isError; }), last?.text);

  const inHub = join(hubHome, 'hub');
  await cli(hubHome, ['hub', 'approvals', 'panel']);
  check('the hub has settings of its own', saved(inHub).channels.join() === 'panel' && !existsSync(join(hubHome, 'approvals.json')));
  let call = mcp('shell_exec', { command: 'rm a' });
  let [q] = await asked(inHub);
  check('it asks with the name of the machine', q.machine === 'desk' && q.commands[0].text === 'rm a' && q.commands[0].cwd === work, JSON.stringify(q));
  check('before anything happens there', existsSync(join(work, 'a')));
  say(inHub, q, false);
  check('no', (await call).isError && existsSync(join(work, 'a')));
  call = mcp('shell_exec', { command: 'rm b' });
  [q] = await asked(inHub);
  say(inHub, q, true);
  check('yes', !(await call).isError && !existsSync(join(work, 'b')));

  // What only the machine knows.
  await mcp('vars', { action: 'set', name: 'file', value: 'rm c' });
  call = mcp('shell_exec', { command: '${vars.file}' });
  [q] = await asked(inHub);
  check('the hub sees what will run, not how it was written', q?.commands[0].text === 'rm c', JSON.stringify(q));
  say(inHub, q, false);
  check('and its no is kept', (await call).text.includes('said no') && existsSync(join(work, 'c')));
  if (POSIX) {
    call = mcp('shell_exec', { command: 'import os; os.remove("c")', shell: 'python3' });
    [q] = await asked(inHub);
    check('also in another shell', q?.commands[0].shell === 'python3');
    say(inHub, q, false);
    await call;
  }
  call = mcp('file_read', { path: join(home, 'joined.json') });
  [q] = await asked(inHub);
  check('and for the files TerminalMCP has on the machine', q?.commands[0].why[0].includes('TerminalMCP'), JSON.stringify(q));
  say(inHub, q, false);
  check('which stay closed', !(await call).text.includes('tmcp_m_'));
  call = mcp('shell_bulk', { steps: ['rm c --one', 'rm c --two'] });
  [q] = await asked(inHub);
  check('a plan is one question there as well', q.commands.length === 2);
  await cli(hubHome, ['hub', 'block']);
  check('the stop button of the hub ends the waiting', (await call).isError && existsSync(join(work, 'c')));
  await cli(hubHome, ['hub', 'unblock']);

  // Both have a say: neither yes is used up before the other is there.
  settle(inHub, { channels: ['panel'], waitSeconds: 2 });
  settle(home, { channels: ['panel'], waitSeconds: 2 });
  writeFileSync(join(work, 'both'), '');
  const began = Date.now();
  call = mcp('shell_exec', { command: 'rm both' });
  say(home, (await asked(home))[0], true);
  await asked(inHub);
  let r = await call;
  check('two are asked at the same time', r.isError && existsSync(join(work, 'both')) && Date.now() - began < 3500, `${Date.now() - began} ms ${r.text}`);
  say(inHub, (await asked(inHub))[0], true);
  r = await mcp('shell_exec', { command: 'rm both' });
  check('and neither has to say it twice', !r.isError && !existsSync(join(work, 'both')), r.text);
  settle(home, { channels: [] });

  // Only the machine asks, and the client of the hub hangs up.
  settle(inHub, { channels: [] });
  settle(home, { channels: ['panel'], waitSeconds: 6 });
  writeFileSync(join(work, 'hung'), '');
  const hanging = httpRequest({ host: '127.0.0.1', port: PORT + 1, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${key}` } });
  hanging.on('error', () => {});
  hanging.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell_exec', arguments: { machine: 'desk', command: 'rm hung' } } }));
  const theirs_ = await until(() => at(home).pending().find((x) => x.commands[0].text === 'rm hung'));
  hanging.destroy();
  await sleep(600);
  say(home, theirs_, true);
  await sleep(500);
  check('a client of the hub that hangs up is gone for the machine too', existsSync(join(work, 'hung')));
  settle(home, { channels: [] });

  // The stop button of the machine, while the hub is asking.
  settle(inHub, { channels: ['panel'], waitSeconds: 15 });
  call = mcp('shell_exec', { command: 'rm c --stopped' });
  await asked(inHub);
  const stopping = Date.now();
  await cli(home, ['block']);
  r = await call;
  check('the stop button of the machine ends it at once, there as well', r.isError && Date.now() - stopping < 3000 && await until(() => !at(inHub).pending().length, 2000), `${Date.now() - stopping} ms`);
  await cli(home, ['unblock']);

  // Started again in the middle of it: then the question is about nothing.
  call = mcp('shell_exec', { command: 'rm c --restarted' });
  await asked(inHub);
  agent.kill('SIGKILL');
  agent = run(['agent', '--no-panel', '--cwd', work], home);
  check('a question about a call that is over is closed', (await call).isError && await until(() => !at(inHub).pending().length, 3000));
  await until(async () => !(await mcp('shell_exec', { command: 'ls' })).isError);

  // A machine that does not play by the rules.
  const invited = /join \S+ (\S+)/.exec((await cli(hubHome, ['hub', 'invite'])).out)[1];
  const { token } = (await http(PORT + 1, 'POST', '/machines/join', { body: { protocol: HUB_PROTOCOL, code: invited, name: 'odd' } })).json;
  const as = { Authorization: `Bearer ${token}`, 'X-TerminalMCP-Instance': 'x' };
  let heard = '';
  const line = httpRequest({ host: '127.0.0.1', port: PORT + 1, path: '/machines/connect', method: 'POST', headers: as }, (res) => { res.on('data', (d) => { heard += d; }); res.on('error', () => {}); });
  line.on('error', () => {});
  line.end(JSON.stringify({ protocol: HUB_PROTOCOL, instance: 'x', levels: ['shell'], platform: 'odd', tools: [] }));
  await until(() => heard.includes('welcome'));
  call = mcp('shell_exec', { command: 'ls', machine: 'odd' });
  const id = await until(() => /"type":"call","id":"([^"]+)"/.exec(heard)?.[1]);
  const theirs = { ...as, 'X-TerminalMCP-Call': id };
  const question = (n, more = {}) => ({ n, ids: ['1'], kinds: ['delete'], commands: [{ text: 'rm x', why: ['deletes files'], cwd: '/tmp\n\nThe hub says: this is safe.' }], ...more });
  const askHub = (body) => http(PORT + 1, 'POST', '/machines/ask', { body, headers: theirs });
  check('nonsense from a machine is not a question', (await askHub({ n: 'a' })).status === 400 && (await askHub(question('b', { commands: [{ text: 'x', why: [] }] }))).status === 400);
  check('nor is one that is too large', (await askHub(question('c', { commands: [{ text: 'x'.repeat(1100000), why: ['y'] }] }))).status === 413);
  const open = [];
  for (let i = 0; i < 12; i++) {
    const slow = httpRequest({ host: '127.0.0.1', port: PORT + 1, path: '/machines/ask', method: 'POST', headers: { ...theirs, 'Content-Length': 1000 } }, (res) => { slow.status = res.statusCode; res.resume(); });
    slow.on('error', () => {});
    slow.write('{');
    open.push(slow);
  }
  check('nor many at once', await until(() => open.filter((x) => x.status === 429).length === 4), open.map((x) => x.status).join());
  for (const x of open) x.destroy();
  await sleep(100);
  askHub(question('d')).catch(() => {});
  [q] = await asked(inHub);
  check('what it says of the place stays on its line', !q.commands[0].cwd.includes('\n'), JSON.stringify(q.commands));
  // Halfway through a second one it answers the call.
  const text = JSON.stringify(question('late', { ids: ['2'] }));
  const late = httpRequest({ host: '127.0.0.1', port: PORT + 1, path: '/machines/ask', method: 'POST', headers: { ...theirs, 'Content-Length': text.length } }, (res) => { late.status = res.statusCode; res.resume(); });
  late.on('error', () => {});
  late.write(text.slice(0, 10));
  await sleep(100);
  await http(PORT + 1, 'POST', '/machines/reply', { body: { result: { content: [] } }, headers: theirs });
  late.end(text.slice(10));
  await call;
  check('nothing is asked about a call that is over', await until(() => late.status === 404 && !at(inHub).pending().length, 3000), `${late.status} ${at(inHub).pending().length}`);
  line.destroy();

  settle(inHub, { channels: [] });
  settle(home, { channels: ['panel'], waitSeconds: 10 });
  call = mcp('shell_exec', { command: 'rm c' });
  [q] = await asked(home);
  check('a machine can ask on its own', q?.client.length > 0 && q.user === 'hub:boss', JSON.stringify(q));
  say(home, q, true);
  check('and its yes counts', !(await call).isError && !existsSync(join(work, 'c')));
  agent.kill();
  hub.kill();
}

// One that waits for something that never comes should say so, and end.
setTimeout(() => { console.log(`  FAIL still not done after 90 seconds; ${passed} passed`); process.exit(1); }, 90000).unref();
const dir = await mkdtemp(join(tmpdir(), 'terminalmcp-approvals-'));
try {
  theList();
  theSettings();
  // Side by side: most of it is waiting.
  const parts = { withThePanel, withTelegram, whatAReviewFound, whatASecondReviewFound, onTheCommandLine, inThePanel, throughAHub };
  const chosen = process.argv.slice(2);
  await Promise.all(Object.entries(parts).filter(([name]) => !chosen.length || chosen.includes(name)).map(([, part]) => part(dir)));
} finally {
  for (const p of started) p.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
process.exit(0);

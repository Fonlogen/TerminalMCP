// Shell sessions. First what goes from one command to the next, in every shell
// that is installed here; then how the tools, the approvals and the panel deal
// with it, with the real server.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Approvals } from '../src/approvals.js';
import { loadConfig } from '../src/config.js';
import { startCommand } from '../src/exec.js';
import { Sessions } from '../src/sessions.js';
import { ensureScriptDir } from '../src/shells.js';
import { partsOf } from '../src/shellstate.js';
import { cmd } from '../src/shellstate-windows.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');
const PORT = 34000 + Math.floor(Math.random() * 300) * 4;
const POSIX = process.platform !== 'win32';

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

const onPath = (name) => (process.env.PATH ?? '').split(POSIX ? ':' : ';').map((d) => join(d, name)).find((f) => existsSync(f)) ?? null;

// ------------------------------------------------------------- shell by shell

/** What every shell of the Unix kind has to manage: [command, what it prints, exit code]. */
const UNIX = (dir) => [
  ['cd sub; x="a b\'c\n$PLAIN \\\\ \\"q\\""; export Y=2; unset GONE; z=', '', 0],
  ['printf "%s|" "$PWD" "$x" "$Y" "${GONE-none}" "${z-unset}"', `${dir}/sub|a b'c\nplain \\ "q"|2|none||`, 0],
  ['cd - >/dev/null; pwd', dir, 0],
  ['alias greet="echo hello"', '', 0],
  ['greet you', 'hello you', 0],
  ['x=7; exit 5', '', 5],
  ['echo "$x"; (exit 3)', '7', 3],
  ['set -e', '', 0],
  ['false; echo no', '', 1],
  ['case $- in *e*) echo on;; esac; set +e; false; echo after', 'on\nafter', 0],
  ['umask 027', '', 0],
  ['umask | sed "s/^0*//"', '27', 0],
  ['cat', 'typed', 0],
  ['v=(', null, null],
  ['echo "still $Y"; sh -c \'echo "child $Y ${x+not}"\'', 'still 2\nchild 2', 0],
  ['env | grep -ci "^__tmcp"; set | grep -c "^__TMCP"', '0\n0', 1],
];
const FUNCTIONS = [['f() { echo "f $1 $x"; }', '', 0], ['f 1', 'f 1 7', 0]];
const ONLY = {
  bash: [
    ['a=(1 "2 3"); declare -A h=([k]="v w"); declare -r fixed=1; shopt -s extglob nullglob; pushd /usr >/dev/null', '', 0],
    ['echo "${a[1]}|${h[k]}|$fixed|$(dirs -p | wc -l)|"; shopt -q extglob && echo glob; popd >/dev/null; pwd', null, 0, /^2 3\|v w\|1\|2\|\nglob\n/],
    ['g() { echo from $FUNCNAME; }; export -f g', '', 0],
    ['bash -c g', 'from g', 0],
    ['alias ls="echo mine"; k() { command ls /dev/null; }', '', 0],
    ['k; ls x', '/dev/null\nmine x', 0],
    ['set -u; set -o pipefail', '', 0],
    ['false | true; echo $?; echo "$undefined_"; echo no', '1', null],
    ['set +u +o pipefail; IFS=:; w=a:b; for i in $w; do printf "[%s]" "$i"; done', '[a][b]', 0],
    ['for i in $w; do printf "(%s)" "$i"; done; unset IFS', '(a)(b)', 0],
    ['printf() { echo mine; }; declare() { echo mine; }; cd() { builtin cd "$@" && echo moved; }; alias set="echo set"; shopt -s nocasematch; lines=4', '', 0],
    ['cd sub; echo "$lines"; type -t printf declare; cd .. >/dev/null; unset -f printf declare cd; unalias set; shopt -u nocasematch', 'moved\n4\nfunction\nfunction', 0],
    ['type -t printf; echo "$q$Y"', 'builtin\n2', 0],
    ['trap "echo bye" EXIT; q=1', 'bye', 0],
    ['echo "$q"', '1', 0],
  ],
  zsh: [
    ['a=(1 "2 3"); typeset -A h; h[k]=v; setopt extendedglob ksharrays; fpath+=(/nowhere); alias -g ALL="a b"; printf() { echo mine; }', '', 0],
    ['unsetopt ksharrays; echo ALL; printf x; unfunction printf; unalias \\ALL', 'a b\nmine', 0],
    ['echo "$a[2]|$h[k]|$fpath[-1]"; [[ -o extendedglob ]] && echo on', '2 3|v|/nowhere\non', 0],
  ],
};
const FISH = (dir) => [
  ['cd sub; set -g x "a b\'c\\\\d"; set -g l 1 "2 3"; set -gx Y 2; set -e GONE', '', 0],
  ['printf "%s|" $PWD $x (count $l) $Y; set -q GONE; or echo none', `${dir}/sub|a b'c\\d|2|2|none`, 0],
  ['cd -; pwd', dir, 0],
  ['function f; echo "f $argv"; end; alias greet "echo hello"', '', 0],
  ['f 1; greet you; exit 5', 'f 1\nhello you', 5],
  ['sh -c "echo \\$Y"', '2', 0],
];
const POWER = (dir) => [
  ['Set-Location sub; $x = "a\'b"; $list = 1,2,3; $h = @{ k = "v" }; $env:Y = "2"', '', 0],
  ['"$PWD|$x|$($list.Count)|$($h.k)|$env:Y"', `${dir}/sub|a'b|3|v|2`, 0],
  ['function f($a) { "f $a" }; Set-Alias now Get-Date; $n = 5; exit 5', '', 5],
  ['f 1; (Get-Alias now).Definition; $n + 1; "è €"', 'f 1\nGet-Date\n6\nè €', 0],
  ['if (', '', 1],
  ['$n', '5', 0],
];

async function everyShell(dir) {
  console.log('\n--- what stays, in every shell there is ---');
  const work = join(realpathSync(dir), 'work');
  mkdirSync(join(work, 'sub'), { recursive: true });
  const cfg = loadConfig({ overrides: { cwd: work }, files: [] });
  cfg.env = { PLAIN: 'plain', GONE: 'here', ...(process.env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT ? {} : { DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' }) };
  const shells = [
    ['bash', '/bin/bash', (d) => [...UNIX(d), ...FUNCTIONS, ...ONLY.bash]],
    ['sh', '/bin/sh', UNIX],
    ['zsh', onPath('zsh'), (d) => [...UNIX(d), ...FUNCTIONS, ...ONLY.zsh]],
    ['ksh', onPath('ksh'), (d) => [...UNIX(d), ...FUNCTIONS]],
    ['fish', onPath('fish'), FISH],
    ['PowerShell', process.env.TERMINALMCP_TEST_PWSH ?? onPath(POSIX ? 'pwsh' : 'powershell.exe'), POWER],
  ];
  for (const [name, path, list] of shells) {
    if (!path || !existsSync(path)) { console.log(`  (${name} is not installed here)`); continue; }
    const sessions = new Sessions(cfg);
    const session = sessions.take('new', { shell: path });
    const wrong = [];
    for (const [command, out, code, like] of list(work)) {
      const run = await startCommand(cfg, { command, session, stdin: command === 'cat' ? 'typed' : null, timeoutMs: 20000 }).done;
      const text = run.stdout.replaceAll('\r', '').trimEnd();
      if ((out !== null && text !== out) || (like && !like.test(text)) || (code !== null && run.exitCode !== code)) wrong.push(`${command} gives ${run.exitCode} ${JSON.stringify(text)} ${JSON.stringify(run.stderr.slice(0, 200))} ${run.note ?? ''}`);
    }
    check(`${name} (${list(work).length} commands)`, !wrong.length, wrong.join(' | '));
  }

  if (!POSIX) return;
  const sessions = new Sessions(cfg);
  const s = sessions.take('new', { shell: '/bin/bash' });
  const run = (command, more = {}) => startCommand(cfg, { command, session: s, ...more }).done;
  for (const shell of ['/bin/bash', '/bin/sh', onPath('zsh'), onPath('ksh')].filter(Boolean)) {
    const one = sessions.take('new', { shell });
    const from = Date.now();
    const left = await startCommand(cfg, { command: 'sleep 4 >/dev/null 2>&1 & x=1', session: one }).done;
    const next = await startCommand(cfg, { command: 'echo "$x"', session: one }).done;
    check(`something left in the background is not waited for (${shell})`, Date.now() - from < 2500 && next.stdout === '1\n', `${Date.now() - from} ms ${left.stderr} ${next.stdout}`);
  }
  await run('x=1');
  let r = await run('x=2; exec true');
  check('what replaces the shell changes nothing, and that is said', /as it was before/.test(r.note) && (await run('echo $x')).stdout === '1\n', r.note);
  r = await run('x=3; sleep 5', { timeoutMs: 200 });
  check('nor does what is ended', r.timedOut && /as it was before/.test(r.note) && (await run('echo $x')).stdout === '1\n');
  await run(`big=$(head -c 1200000 /dev/zero | tr '\\0' a)`);
  r = await run('echo ${#big} $x');
  check('what is too large is not kept', r.stdout === '0 1\n', r.stdout + r.stderr);
  await run(`mid=$(head -c 300000 /dev/zero | tr '\\0' b); y='é€😀'`);
  r = await run('echo ${#mid} $y');
  check('what is only large is', r.stdout === '300000 é€😀\n', r.stdout.slice(0, 100) + r.stderr.slice(0, 200));
  await run('unset mid; PATH=/nowhere');
  r = await run('echo "$PATH"; PATH=/usr/bin:/bin; ls / >/dev/null && echo fine');
  check('a session without a PATH can still be put right', r.stdout === '/nowhere\nfine\n', r.stdout + r.stderr);
  check('it is all in memory', !readdirSync(await ensureScriptDir()).length);
  symlinkSync(join(work, 'sub'), join(work, 'link'));
  await run('unset GONE');
  check('a variable of the server that was unset stays away', (await run('sh -c "echo =${GONE-}="')).stdout === '==\n');
  await run('cd link');
  check('a link stays the name one went by', (await run('pwd')).stdout.trim() === join(work, 'link') && (await run('cd ..; pwd')).stdout.trim() === work);
  check('a shell that cannot is refused', (() => { try { sessions.take('new', { shell: '/bin/ls' }); return false; } catch (e) { return /needs bash/.test(e.message); } })());

  check('half of what a shell says of itself is nothing', partsOf('p\0/x\0v\0A=1\0') === null && partsOf('p\0/x\0end\0').length === 2);

  // cmd is only on Windows; what it hands back can be read here all the same.
  const state = cmd.read('=C:=C:\\x\r\nPath=C:\\a;C:\\b\r\nX=1=2\r\n__tmcp_r=0\r\n', 'C:\\work\r\n');
  check('what cmd says of itself is understood', state.cwd === 'C:\\work' && state.env.X === '1=2' && state.env.Path === 'C:\\a;C:\\b' && Object.keys(state.env).length === 2, JSON.stringify(state));
}

// ------------------------------------------------------------------ the server

class Client {
  constructor(home, cwd, args = [], env = {}) {
    this.proc = spawn(process.execPath, [ENTRY, '--cwd', cwd, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json', ...env } });
    started.add(this.proc);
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

  async call(name, args = {}) {
    const id = ++this.n;
    const m = await new Promise((r) => { this.waiting.set(id, r); this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`); });
    return { text: m.result?.content?.[0]?.text ?? JSON.stringify(m.error), isError: Boolean(m.result?.isError ?? m.error) };
  }

  run(command, more = {}) { return this.call('shell_exec', { command, ...more }); }

  async end() { this.proc.stdin.end(); await until(() => this.proc.exitCode !== null); }
}
const nameIn = (r) => /session[=:] ?([a-z0-9]{6})\b/.exec(r.text)?.[1];

async function theTools(dir) {
  console.log('\n--- the tools ---');
  const work = join(realpathSync(dir), 'tools');
  mkdirSync(join(work, 'sub'), { recursive: true });
  const c = new Client(join(dir, 'home'), work);
  let r = await c.run('cd sub; X=1; export Y=2', { session: 'new' });
  const s = nameIn(r);
  check('a new session says its name, and where it is', Boolean(s) && r.text.includes(`cwd=${work}/sub`), r.text);
  check('the next command finds what the last one left', (await c.run('echo "$X $Y"; pwd', { session: s })).text.includes(`1 2\n${work}/sub`));
  check('without a session everything is new', (await c.run('echo "[$X]"; pwd')).text.includes(`[]\n${work}`));
  r = await c.run('echo hi', { session: 'main' });
  check('a name that is not known is an error, and nothing runs', r.isError && r.text.includes('no shell session "main"') && !r.text.includes('hi\n'), r.text);
  r = await c.run('pwd', { session: s, cwd: '..' });
  check('"cwd" is seen from there, and stays', r.text.includes(`cwd=${work}\n`) && (await c.run('pwd', { session: s })).text.includes(`\n${work}`) && !(await c.run('pwd', { session: s })).text.includes('/sub'), r.text);
  check('another shell is another session', (await c.run('pwd', { session: s, shell: 'sh' })).text.includes('For another shell'));
  await c.call('vars', { action: 'set', name: 'mine', value: s });
  check('its name can be in a variable', (await c.run('echo "$X"', { session: '${vars.mine}' })).text.includes('\n1'));
  check('"env" stays as if it had been exported', !(await c.run('true', { session: s, env: { Z: 'z' } })).isError && (await c.run('sh -c "echo =\\$Z="', { session: s })).text.includes('=z='));

  r = await c.call('shell_bulk', { session: 'new', cwd: 'sub', steps: ['A=1; cd ..', 'echo "$A in $PWD"', { command: 'echo "[$A]"', session: 'none' }, { command: 'echo "s: $X"', session: s }, 'cd sub', 'pwd'] });
  const t = nameIn(r);
  check('the steps of a run share one', r.text.includes(`1 in ${work}\n`) && r.text.includes('[]') && r.text.includes('s: 1') && t && t !== s && r.text.includes(`now in ${work}/sub`), r.text);
  check('and it goes on after the run', (await c.run('echo "$A"', { session: t })).text.includes('\n1'));
  r = await c.call('tool_bulk', { steps: [{ tool: 'shell_exec', args: { command: 'B=2', session: s } }, { tool: 'shell_exec', args: { command: 'echo "B$B"', session: s } }] });
  check('in tool_bulk as well', r.text.includes('B2'), r.text);

  r = await c.call('shell_exec_async', { command: 'echo "$X"; X=9', session: s });
  const job = /job_id=(\S+)/.exec(r.text)[1];
  r = await c.call('shell_job', { action: 'wait', job_id: job, wait_ms: 3000 });
  check('a job starts from it, and does not change it', r.text.includes('\n1') && (await c.run('echo "$X"', { session: s })).text.includes('\n1'), r.text);
  check('and cannot start one', (await c.call('shell_exec_async', { command: 'true', session: 'new' })).isError);

  const from = Date.now();
  const both = await Promise.all([c.run('sleep 0.5; N=1', { session: s }), c.run('echo "N=$N"', { session: s })]);
  check('one command at a time', both[1].text.includes('N=1') && Date.now() - from >= 500, both[1].text);
  check('shell_info lists them', (await c.call('shell_info')).text.includes(`${s} (bash, ${work})`));
  r = await c.run('no-such-program-x', { session: 'new' });
  check('a command that fails is one all the same', nameIn(r) && r.text.startsWith('exit=127'), r.text);
  const names = [];
  for (let i = 0; i < 21; i++) names.push(nameIn(await c.run('true', { session: 'new', quiet: true })));
  check('there are not more than twenty: the one unused the longest goes', new Set(names).size === 21 && (await c.run('true', { session: names[0] })).isError && !(await c.run('true', { session: names[20] })).isError, names.join());
  await c.end();
  const ro = new Client(join(dir, 'home'), work, ['--read-only']);
  r = await ro.run('true', { session: 'new' });
  check('none is left behind by what was not allowed', r.isError && !(await ro.call('shell_info')).text.includes('sessions:'), r.text);
  await ro.end();
}

async function withApprovals(dir) {
  console.log('\n--- with approvals ---');
  const home = join(dir, 'asks');
  const work = join(realpathSync(dir), 'asked');
  for (const d of ['one', 'two']) { mkdirSync(join(work, d), { recursive: true }); writeFileSync(join(work, d, 'f'), 'x'); }
  mkdirSync(home);
  writeFileSync(join(home, 'approvals.json'), JSON.stringify({ channels: ['panel'], waitSeconds: 1 }));
  const at = new Approvals({ home });
  const c = new Client(home, work);
  const refused = (r) => /Not run yet/.test(r.text);
  const ask = (text) => until(() => at.pending().find((q) => q.commands.some((x) => x.text === text)));
  const clear = () => { for (const q of at.pending()) at.answer(q.id, { yes: false, by: 'test' }); };
  const s = nameIn(await c.run('cd one; WHAT=f; clean() { rm "$1"; }; alias zap="rm -f"; harmless() { echo "$WHAT"; }', { session: 'new' }) ?? {}) ?? null;
  // Defining something dangerous is asked about already.
  check('a function that deletes is asked about when it is made', s === null && at.pending().length === 1, JSON.stringify(at.pending().map((q) => q.commands)));
  at.answer(at.pending()[0].id, { yes: true, by: 'test' });
  const t = nameIn(await c.run('cd one; WHAT=f; clean() { rm "$1"; }; alias zap="rm -f"; harmless() { echo "$WHAT"; }', { session: 'new' }));
  check('and then there', Boolean(t));

  let r = await c.run('rm "$WHAT"', { session: t });
  let q = await ask('rm "$WHAT"');
  check('the question has the folder and the variables of the session', q?.commands[0].cwd === join(work, 'one') && q.commands[0].env === 'WHAT=f' && refused(r), JSON.stringify(q?.commands));
  at.answer(q.id, { yes: true, by: 'test' });
  await c.run('cd ../two', { session: t });
  r = await c.run('rm "$WHAT"', { session: t });
  check('a yes for it does not go along to another folder', refused(r) && existsSync(join(work, 'two', 'f')) && existsSync(join(work, 'one', 'f')), r.text);
  clear();
  await c.run('cd ../one; WHAT=g', { session: t });
  r = await c.run('rm "$WHAT"', { session: t });
  check('nor to another value', refused(r));
  clear();
  r = await c.run('clean f', { session: t });
  q = await ask('clean f');
  check('a function of the session is known for what it does', refused(r) && q?.commands[0].uses?.includes('rm "$1"') && existsSync(join(work, 'one', 'f')), JSON.stringify(q?.commands));
  r = await c.run('zap f', { session: t });
  check('so is an alias', refused(r) && existsSync(join(work, 'one', 'f')), r.text);
  const define = 'DIR=f; API_KEY=abcdefgh1234; tidy() { curl -H "$API_KEY" x; rm "$DIR"; }';
  await c.run(define, { session: t });
  at.answer((await ask(define)).id, { yes: true, by: 'test' });
  await c.run(define, { session: t });
  await c.run('tidy', { session: t });
  q = await ask('tidy');
  check('variables in a function are shown, and what is called a key is not', q && q.commands[0].env.includes('DIR=f') && q.commands[0].env.includes('API_KEY=<hidden>') && !JSON.stringify(q).includes('abcdefgh1234'), JSON.stringify(q?.commands));
  check('a harmless one is not asked about', (await c.run('harmless', { session: t })).text.includes('\ng'));
  clear();
  r = await c.call('shell_bulk', { session: t, steps: ['cd ../two', 'rm f'] });
  q = await ask('rm f');
  check('a step is asked about with the folder it has got to', refused(r) && q?.commands[0].cwd === join(work, 'two'), JSON.stringify(q?.commands));
  at.answer(q.id, { yes: true, by: 'test' });
  check('and a yes for that lets it through', !refused(await c.call('shell_bulk', { session: t, steps: ['cd ../two', 'rm f'] })) && !existsSync(join(work, 'two', 'f')) && existsSync(join(work, 'one', 'f')));

  // Nothing else comes in between the question and the command.
  writeFileSync(join(home, 'approvals.json'), JSON.stringify({ channels: ['panel'], waitSeconds: 6 }));
  writeFileSync(join(work, 'two', 'f'), 'x');
  await c.run('cd ../one', { session: t });
  const call = c.run('rm f', { session: t });
  q = await ask('rm f');
  const other = c.run('cd ../two; pwd', { session: t });
  await sleep(300);
  at.answer(q.id, { yes: true, by: 'test' });
  await Promise.all([call, other]);
  check('nothing moves the session while the owner is asked', !existsSync(join(work, 'one', 'f')) && existsSync(join(work, 'two', 'f')));
  await c.end();
}

async function inThePanel(dir) {
  console.log('\n--- the panel, and one account next to another ---');
  const home = join(dir, 'panel');
  const work = join(realpathSync(dir), 'panel-work');
  mkdirSync(work);
  const cli = (args) => spawnSync(process.execPath, [ENTRY, ...args], { encoding: 'utf8', env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json' } }).stdout;
  cli(['setup', '--yes', '--person', 'anna']);
  cli(['setup', '--yes', '--person', 'bert', '--levels', 'shell']);
  const [anna, bert] = ['anna', 'bert'].map((p) => /tmcp_k_\S+/.exec(cli(['key', 'create', '--person', p]))[0]);
  const server = spawn(process.execPath, [ENTRY, '--http', '--port', String(PORT), '--panel-port', '0', '--cwd', work], { env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json' }, stdio: 'ignore' });
  started.add(server);
  const http = (port, method, path, body, headers = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const r = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => { let json = null; try { json = JSON.parse(t); } catch { /* not JSON */ } resolve({ status: res.statusCode, json }); }); });
    r.on('error', reject);
    r.end(payload);
  });
  await until(() => existsSync(join(home, 'run')) && readdirSync(join(home, 'run')).some((n) => n.endsWith('.json')));
  await until(async () => { try { return (await http(PORT, 'GET', '/health')).status === 200; } catch { return false; } });
  const as = (key) => async (args) => { const r = await http(PORT, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell_exec', arguments: args } }, { Accept: 'application/json', Authorization: `Bearer ${key}` }); return { text: r.json?.result?.content?.[0]?.text ?? '', isError: r.json?.result?.isError ?? !r.json?.result }; };
  const r = await as(anna)({ command: 'SECRET=1', session: 'new' });
  const s = nameIn(r);
  const theirs = await as(bert)({ command: 'echo "[$SECRET]"', session: s });
  check('the session of one person is not there for another', s && theirs.isError && theirs.text.includes('no shell session'), theirs.text);
  const { hash, port } = new URL(cli(['panel', '--no-open']).split('\n')[0]);
  const enter = await http(Number(port), 'POST', '/api/enter', { ticket: new URLSearchParams(hash.slice(1)).get('ticket') });
  const headers = { Authorization: `Bearer ${enter.json.session}` };
  const state = await http(Number(port), 'GET', '/api/state', undefined, headers);
  check('the panel shows it, with its folder and nothing of what is in it', state.json.sessions.length === 1 && state.json.sessions[0].id === s && state.json.sessions[0].user === 'anna' && state.json.sessions[0].cwd === work && !JSON.stringify(state.json).includes('SECRET=1,'), JSON.stringify(state.json.sessions));
  check('and can end it', !(await http(Number(port), 'POST', '/api/endsession', { id: s }, headers)).json.sessions.length && (await as(anna)({ command: 'true', session: s })).isError);
  check('once', (await http(Number(port), 'POST', '/api/endsession', { id: s }, headers)).status === 404);
  server.kill();
}

// One that waits for something that never comes should say so, and end.
setTimeout(() => { console.log(`  FAIL still not done after 90 seconds; ${passed} passed`); process.exit(1); }, 90000).unref();
const dir = await mkdtemp(join(tmpdir(), 'terminalmcp-sessions-'));
try {
  const parts = { everyShell, ...(POSIX ? { theTools, withApprovals, inThePanel } : {}) };
  const chosen = process.argv.slice(2);
  await Promise.all(Object.entries(parts).filter(([name]) => !chosen.length || chosen.includes(name)).map(([, part]) => part(dir)));
} finally {
  for (const p of started) p.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
process.exit(0);

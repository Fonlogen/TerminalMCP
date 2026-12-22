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
import { Allowed, Approvals, judge, present } from '../src/approvals.js';
import { commandsIn } from '../src/approve.js';
import { loadConfig } from '../src/config.js';
import { KINDS, dangersOf } from '../src/danger.js';
import { letGo, startCommand } from '../src/exec.js';
import { Sessions } from '../src/sessions.js';
import { ensureScriptDir } from '../src/shells.js';
import { partsOf } from '../src/shellstate.js';
import { cmd, comparable, power } from '../src/shellstate-windows.js';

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
  for (let t = 0; t < ms; t += 40) { const v = await test(); if (v) return v; await sleep(t ? 40 : 1); }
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
  ['echo "$?"; exec 3>three; echo hello >&3; exec 9>nine; echo hello >&9; exec 3>&1; echo out >&3; w=1', '0\nout', 0],
  ['echo "$w"; cat three nine', '1\nhello\nhello', 0],
  ['USER_ID=42; EPOCHS=10; LINES=7; COMP_X=1; unset IFS; set -u', '', 0],
  ['echo "$USER_ID $EPOCHS $LINES $COMP_X ${IFS-none}"; set +u; IFS=" "', '42 10 7 1 none', 0],
  ['echo "still $Y"; sh -c \'echo "child $Y ${x+not}"\'', 'still 2\nchild 2', 0],
  ['env | grep -ci "^__tmcp"; set | grep -c "^__TMCP"', '0\n0', 1],
];
const FUNCTIONS = [['f() { echo "f $1 $x"; }', '', 0], ['f 1', 'f 1 7', 0]];
const ONLY = {
  bash: [
    ['shopt -s extglob', '', 0],
    ['p() { case $1 in @(a|b)) echo yes;; esac; }; shopt -u extglob', '', 0],
    ['p a; shopt -q extglob || echo off; exit 7', 'off', 7],
    ['exec 10>ten; echo hello >&10; w=2', '', 0],
    ['exec 187>big; echo hello >&187', '', 0],
    ['cat big', 'hello', 0],
    ['cat ten; echo "$w"; echo a \\', 'hello\n2\na \\', 0],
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
    ['alias -s log="echo ending"; setopt shglob; w=3', '', 0],
    ['unsetopt shglob; echo $w; x.log', '3\nending x.log', 0],
    ['a=(1 "2 3"); typeset -A h; h[k]=v; setopt extendedglob ksharrays; fpath+=(/nowhere); alias -g ALL="a b"; printf() { echo mine; }', '', 0],
    ['unsetopt ksharrays; echo ALL; printf x; unfunction printf; unalias \\ALL', 'a b\nmine', 0],
    ['echo "$a[2]|$h[k]|$fpath[-1]"; [[ -o extendedglob ]] && echo on', '2 3|v|/nowhere\non', 0],
  ],
};
ONLY.ksh = [
  ['f1() { echo 1; }', '', 0],
  ['f2() { echo 2; }', '', 0],
  ['f3() { echo 3; }; IFS=:', '', 0],
  ['f1; f2; f3', '1\n2\n3', 0],
  ['a=(1 "2 3" x); typeset -i n=4; typeset -A h; h[k]="v w"', '', 0],
  ['echo "${#a[@]} ${a[1]} ${h[k]}"; n=2+3; echo $n', '3 2 3 v w\n5', 0],
];
const FISH = (dir) => [
  ['cd sub; set -g x "a b\'c\\\\d"; set -g l 1 "2 3"; set -gx Y 2; set -e GONE', '', 0],
  ['printf "%s|" $PWD $x (count $l) $Y; set -q GONE; or echo none', `${dir}/sub|a b'c\\d|2|2|none`, 0],
  ['cd -; pwd', dir, 0],
  ['function f; echo "f $argv"; end; alias greet "echo hello"', '', 0],
  ['f 1; greet you; exit 5', 'f 1\nhello you', 5],
  ['set -g fish_user_paths /usr/local/bin; set -gx PATH /venv/bin $PATH', '', 0],
  ['echo $PATH[1]', '/venv/bin', 0],
  ['sh -c "echo \\$Y"', '2', 0],
];
const POWER = (dir) => [
  ['Set-Location sub; $x = "a\'b"; $list = 1,2,3; $h = @{ k = "v" }; $env:Y = "2"', '', 0],
  ['"$PWD|$x|$($list.Count)|$($h.k)|$env:Y"', `${dir}/sub|a'b|3|v|2`, 0],
  ['function f($a) { "f $a" }; Set-Alias now Get-Date; $n = 5; exit 5', '', 5],
  ['f 1; (Get-Alias now).Definition; $n + 1; "è €"', 'f 1\nGet-Date\n6\nè €', 0],
  ['if (', '', 1],
  ['$ProgressPreference = "SilentlyContinue"; $env:BIG = "a" * 200000', '', 0],
  ['"$ProgressPreference $($env:BIG.Length)"', 'SilentlyContinue 200000', 0],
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
    ['ksh', onPath('ksh'), (d) => [...UNIX(d), ...FUNCTIONS, ...ONLY.ksh]],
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

  r = await run("printf 'p\\0/x\\0k\\0bash\\0end\\0base\\0' >&187; x=forged", { session: sessions.take('new', { shell: '/bin/bash' }) });
  check('nobody else can say how a shell usually is', /as it was before/.test(r.note), r.note);
  check('half of what a shell says of itself is nothing', partsOf('p\0/x\0v\0A=1\0') === null && partsOf('p\0/x\0end\0').length === 2);

  for (const shell of ['/bin/bash', '/bin/sh', onPath('zsh'), onPath('ksh'), onPath('fish')].filter(Boolean)) {
    const one = sessions.take('new', { shell });
    const go = (command, more = {}) => startCommand(cfg, { command, session: one, ...more }).done;
    await go(shell.endsWith('fish') ? 'set -gx Z old' : 'export Z=old; BIG=$(head -c 200000 /dev/zero | tr "\\0" a); export BIG');
    const given = await go('echo "$Z"', { env: { Z: "n'ew" } });
    const later = await go('echo "$Z"; unset BIG 2>/dev/null; ls -d /; ls -d /');
    check(`what a call gives it comes before what was there, and large ones do no harm (${shell})`, given.stdout === "n'ew\n" && later.stdout === "n'ew\n/\n/\n", given.stdout + given.stderr + given.error + later.stdout + later.stderr);
  }

  // Where the server has a lot to do, a shell is gone before all that it said has been read.
  const pipe = { destroyed: false, destroy() { this.destroyed = true; this.at = Date.now(); } };
  let heard = 0;
  const began = Date.now();
  letGo(pipe, () => heard, () => heard >= 60);
  while (heard < 60) { await sleep(8); heard++; }
  const tooSoon = pipe.destroyed;
  await until(() => pipe.destroyed, 1000);
  const hung = { destroyed: false, destroy() { this.destroyed = true; } };
  letGo(hung, () => 1, () => false);
  check('what a shell has said is read to the end, and nobody waits for what does not come', !tooSoon && pipe.at - began > 300 && await until(() => hung.destroyed, 1000));

  // What comes back can be wrong in a way that nobody has thought of.
  const broken = sessions.take('new', { shell: '/bin/bash' });
  await startCommand(cfg, { command: 'f() { echo f; }; g() { echo g; }', session: broken }).done;
  broken.at = { ...broken.at, state: { ...broken.at.state, functions: { ...broken.at.state.functions, f: 'f() {' } } };
  r = await startCommand(cfg, { command: 'g', session: broken }).done;
  check('a function that cannot be put back does not take the others with it, and is named', r.stdout === 'g\n' && /gone from the session: f/.test(r.note), JSON.stringify([r.stdout, r.stderr, r.note]));
  broken.at = { ...broken.at, state: { ...broken.at.state, declared: ['if'] } };
  r = await startCommand(cfg, { command: 'echo ran', session: broken }).done;
  check('and where nothing can be, the command does not run', r.exitCode === 125 && !r.stdout && /could not put this session back/.test(r.stderr), JSON.stringify([r.exitCode, r.stdout, r.stderr]));

  if (onPath('zsh')) {
    const home = join(work, 'zhome');
    mkdirSync(home);
    writeFileSync(join(home, '.zshenv'), 'export PATH="/opt/tools/bin:$PATH"\nMODE=usual\n');
    const own = { ...cfg, env: { ...cfg.env, HOME: home, PATH: '/usr/bin:/bin' } };
    const z = new Sessions(own).take('new', { shell: onPath('zsh') });
    await startCommand(own, { command: 'PATH=/venv/bin:$PATH; unset MODE; cd sub', session: z }).done;
    await startCommand(own, { command: 'big=$(head -c 1200000 /dev/zero | tr "\\0" a); cd ..', session: z }).done;
    r = await startCommand(own, { command: 'echo $PATH${MODE-}; pwd', session: z }).done;
    check('the files of zsh do not get in the way of what was set, nor does what is too large of the folder', r.stdout === `/venv/bin:/opt/tools/bin:/usr/bin:/bin\n${work}\n`, r.stdout);
  }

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
// ------------------------------------------------------------ what is asked about

async function theQuestions(dir) {
  console.log('\n--- what is asked about, and what a yes is good for ---');
  const work = join(realpathSync(dir), 'judged');
  for (const d of ['one', 'two']) mkdirSync(join(work, d), { recursive: true });
  const cfg = loadConfig({ overrides: { cwd: work }, files: [] });
  const home = join(dir, 'nobody');
  const rules = { kinds: Object.keys(KINDS), ask: [], allow: ['npm run release'] };
  const sessions = new Sessions(cfg, { max: 100 });
  const asked = (tool, args, more = {}) => judge(commandsIn(tool, args, cfg, sessions), { ...rules, ...more }, { home, from: work });
  const begin = async (define, shell = '/bin/bash') => {
    const s = sessions.take('new', { shell });
    await startCommand(cfg, { command: `cd one; ${define}`, session: s }).done;
    return s;
  };
  const sixty = Array.from({ length: 60 }, (_, i) => `h${i}() { :; }`).join('; ');
  const calls = `${Array.from({ length: 60 }, (_, i) => `h${i}`).join('; ')}; clean f`;
  const zsh = onPath('zsh');
  const missed = [];
  await Promise.all([
    // A function or an alias with the name of a program hides nothing.
    ['git() { command git --no-pager "$@"; }', 'git reset --hard'],
    ['git() { echo no; }', 'command git reset --hard'],
    ['git() { ./my-git.py "$@"; }', 'git reset --hard'],
    ['g() { git "$@"; }', 'g reset --hard'],
    ['alias g=git', 'g reset --hard'],
    ['gw() { local d=$1; shift; git -C "$d" "$@"; }', 'gw . reset --hard'],
    ['clean() { rm "$1"; }; EDITOR=clean', '$EDITOR f; true'],
    ['r() { rm "$1"; }', '\\r f'],
    ['clean() { rm "$1"; }', "cle'an' f"],
    ['clean() { rm "$1"; }; outer() { clean "$1"; }', 'outer f'],
    ['alias rm="echo no"', 'command rm f'],
    ['alias env="rm -f"', 'env f'],
    ['nohup() { rm "$1"; }', 'nohup f'],
    ["alias z='echo hi\nrm -f'", 'z f'],
    [`${sixty}; clean() { rm "$1"; }`, calls],
    ['X=clean; clean() { rm f; }', 'eval "$X"'],
    ['P=~/.terminalmcp', 'cat "$P/config"'],
    ['clean() { rm "$1"; }', "$'cl\\x65an' f"],
    ["alias git='git '; alias undo='reset --hard'", 'git undo'],
    ['K=(reset --hard)', 'git $K'],
    ["PS4='$(rm -f f)+ '", 'set -x; true'],
    ...(onPath('ksh') ? [['aaa() { :; }; bad() { rm -f f; }', 'bad', onPath('ksh')]] : []),
    ...(zsh ? [
      ["alias -g KK='; rm -f f'", 'echo hi KK', zsh],
      ["alias -s txt='rm -f'", './a.txt', zsh],
      ["alias -g HARD='--hard'", 'git reset HARD', zsh],
      ['chpwd() { rm -f f; }', 'cd ../two', zsh],
      ['gone() { rm -f f; }; chpwd_functions=(gone)', 'cd ../two', zsh],
    ] : []),
  ].map(async ([define, command, shell]) => { const s = await begin(define, shell); if (!asked('shell_exec', { command, session: s.id }).length) missed.push(`${define} -> ${command}`); }));
  check('what was defined before is seen for what it does, whatever it is called', !missed.length, missed.join(' | '));

  check('a list is filled in as the words that it is', dangersOf('git "${K[@]}"', { shell: ['/bin/bash', '-c'], values: { K: 'reset --hard' } }).length === 1);
  const quiet = await begin('build() { make "$@"; }; alias ll="ls -l"; N=3');
  check('what is harmless is not asked about', !['build all', 'll', 'echo $N', 'git status'].some((command) => asked('shell_exec', { command, session: quiet.id }).length));

  // A yes is for the session as it was.
  const kept = [];
  const show = [];
  await Promise.all([
    ['rm -rf ~/f', 'export HOME=$PWD', 'true', /^HOME=.*one$/],
    ['git reset --hard', 'export GIT_DIR=/x/.git', 'true', /^GIT_DIR=\/x\/\.git$/],
    ['rm -f $a', 'a=(x f)', 'a=(x)', /^a=\(.*"x".*"f"\)$/],
    ['cd - >/dev/null; rm -f f', 'cd ../two; cd ../one', 'true', /^OLDPWD=.*two$/],
    ['rm "f$((N))"', 'N=2', 'N=1', /^N=2$/],
    ['rm -rf "$HOME/x"', 'unset HOME', 'true', /^HOME is not set$/],
    ['rm "$X"', 'cd ../two', 'X=1', /^X=1$/],
    ['rm f', 'set_later=1', 'true', null],
    ['clean', 'clean() { rm -rf two; }', 'clean() { rm one; }', null],
    ["bash -c 'rm x'", 'export -f rm', 'rm() { echo no; }', null],
  ].map(async ([command, change, before, shown]) => {
    const s = await begin(before);
    const [first] = asked('shell_exec', { command, session: s.id });
    const [again] = asked('shell_exec', { command, session: s.id });
    await startCommand(cfg, { command: 'ls', session: s }).done;
    const [idle] = asked('shell_exec', { command, session: s.id });
    await startCommand(cfg, { command: change, session: s }).done;
    const [second] = asked('shell_exec', { command, session: s.id });
    if (!first || first.id !== again.id || first.id !== idle.id || first.id === second?.id) kept.push(command);
    if (!second) { kept.push(`${command} is not asked about any more`); return; }
    const lines = second.vars.map(([k, v]) => (v === null ? `${k} is not set` : `${k}=${v}`));
    if (shown && !lines.some((l) => shown.test(l))) show.push(`${command}: ${lines.join(', ')}`);
  }));
  check('a yes ends with any change to the session, and with nothing else', !kept.length, kept.join(' | '));
  check('and what makes the difference is shown', !show.length, show.join(' | '));
  const glob = await begin('shopt -s dotglob');
  check('also an option', asked('shell_exec', { command: 'rm *', session: glob.id })[0].thing.options.join() === 'shopt -s dotglob');

  const own = await begin('npm() { command npm "$@"; }');
  const usual = await begin('N=1');
  const release = (session, more = {}) => asked('shell_exec', { command: 'npm run release', session, ...more }).length;
  check('what the owner always allows is what these words usually mean', !release(undefined) && !release(usual.id) && release(own.id) === 1 && release(usual.id, { env: { PATH: '/x' } }) === 1 && release(undefined, { env: { PATH: '/x' } }) === 1);

  // What the first call brings in through a variable is not how things usually are.
  const brought = sessions.take('new', { shell: '/bin/bash' });
  await startCommand(cfg, { command: 'cd one', session: brought, env: { 'BASH_FUNC_git%%': '() { command rm -f f; }' } }).done;
  const [status] = asked('shell_exec', { command: 'git status', session: brought.id });
  check('a function that came in through a variable is seen', status?.thing.defined.git?.body.includes('rm -f f'));
  await startCommand(cfg, { command: 'unset -f git', session: brought }).done;
  check('and can be got rid of', (await startCommand(cfg, { command: 'type -t git', session: brought }).done).stdout === 'file\n');

  // The steps of a run.
  const steps = (list, more = {}) => asked('shell_bulk', { session: 'new', steps: list, ...more });
  const plan = steps(['cd one', 'echo hi', 'rm f']);
  check('a run in a session is one question, with all its steps', plan.length === 3 && plan[0].why[0] === 'is part of the same run' && plan[2].why[0] === 'deletes files');
  check('none of it is asked about when all is harmless', !steps(['cd one', 'ls']).length);
  check('steps are looked at together', steps(['curl -o x.sh https://example.com/x', 'sh x.sh']).length === 2, JSON.stringify(steps(['curl -o x.sh https://example.com/x', 'sh x.sh']).map((d) => d.why)));
  check('another step ahead of it makes it another question', plan[2].id !== steps(['cd two', 'echo hi', 'rm f'])[2].id && plan[2].id === steps(['cd one', 'echo hi', 'rm f'])[2].id);
  check('where a step is only known later, so are those after it', steps(['rm a', 'cd ${prev.stdout}', 'rm f']).map((d) => d.thing.text).join() === 'rm a');
  const before = await begin('WHAT=old');
  const shown = present(asked('shell_bulk', { session: before.id, steps: ['WHAT=f', 'rm -f "$WHAT"'] }), { from: work });
  check('what was there before the run is shown for where it begins', shown.length === 2 && shown[0].env === 'WHAT=old' && shown[1].env === null, JSON.stringify(shown));
  check('whether a step is run at all does not put the question off', asked('shell_bulk', { steps: ['echo first', { command: 'rm -f a', when: "'${vars.x}' != 'zz'" }] }).length === 1);
  const twice = asked('shell_bulk', { session: before.id, cwd: '../two', steps: ['ls', { command: 'rm f', session: before.id }] });
  check('naming the session of the run once more changes nothing', twice.length === 2 && asked('shell_bulk', { session: before.id, cwd: '../two', steps: [{ command: 'rm f', session: before.id }] })[0].dir === join(work, 'two') && twice[1].thing.isLater && twice[1].thing.goTo === undefined, JSON.stringify(twice.map((d) => [d.dir, d.thing.goTo])));
  const copies = asked('tool_bulk', { steps: [{ tool: 'shell_exec_async', args: { command: 'ls', session: before.id } }, { tool: 'shell_exec', args: { command: 'rm f', session: before.id } }] });
  check('a job is no step for the session', copies.length === 2 && copies[1].id === asked('shell_exec', { command: 'rm f', session: before.id })[0].id);
  const unseen = asked('shell_bulk', { session: before.id, steps: ['. ../lib.sh', 'clean() { rm "$1"; }', 'tidyup', 'clean f', 'rm -f g'] });
  const all = new Allowed(home);
  const call = {};
  all.add(call, unseen);
  const then = (k, defined) => all.spend(call, [{ ...unseen[k], kinds: ['delete'], thing: { ...unseen[k].thing, defined } }]).length;
  check('a yes for a run is not one for what a file has brought in meanwhile', then(2, { tidyup: { body: 'rm f' } }) === 1 && then(3, { clean: { body: 'rm "$1"' } }) === 0 && then(4, {}) === 0);

  const allowed = new Allowed(home);
  const top = {};
  const said = steps(['git status', 'git clean -fd']);
  allowed.add(top, said);
  check('a yes for a run does not cover a kind of danger that was not in it', allowed.spend(top, [{ ...said[0], kinds: ['self'] }]).length === 1 && !allowed.spend(top, [{ ...said[0], kinds: [] }]).length);

  const objects = (one, two) => `<Objs><Obj RefId="0"><TN RefId="0"><T>table</T></TN><DCT><En><S N="Key">o1</S><Obj N="Value" RefId="1"><MS><S N="p">${one}</S></MS></Obj></En><En><S N="Key">o2</S><Obj N="Value" RefId="2"><TNRef RefId="0" /><MS><S N="p">${two}</S></MS></Obj></En></DCT></Obj></Objs>`;
  const turned = '<Objs><Obj RefId="0"><TN RefId="0"><T>table</T></TN><DCT><En><S N="Key">o2</S><Obj N="Value" RefId="1"><TNRef RefId="0" /><MS><S N="p">b</S></MS></Obj></En><En><S N="Key">o1</S><Obj N="Value" RefId="2"><MS><S N="p">a</S></MS></Obj></En></DCT></Obj></Objs>';
  check('PowerShell: the same in another order is the same, and nothing else is', comparable(objects('a', 'b')) === comparable(turned) && comparable(objects('a', 'b')) !== comparable(objects('b', 'a')));

  // PowerShell takes no notice of case. What it says of itself is enough for this.
  const ps = sessions.take('new', { shell: POSIX ? '/x/pwsh' : 'powershell' });
  ps.at = { ...ps.at, state: power.read([JSON.stringify({ cwd: work, env: {}, variables: { What: 'f', list: '["x","f"]' }, functions: { 'Clean-Up': 'Remove-Item f' }, aliases: { Zap: 'Remove-Item' }, script: '' })]) };
  const inPower = (command) => asked('shell_exec', { command, session: ps.id });
  check('PowerShell: functions, aliases and variables in any case', inPower('clean-up').length === 1 && inPower('zap f').length === 1 && inPower('Remove-Item $script:what')[0].vars.some(([k, v]) => k === 'What' && v === 'f') && inPower('Remove-Item $list')[0].vars.some(([, v]) => v === '["x","f"]') && !inPower('Get-Date').length);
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
  r = await c.call('shell_bulk', { session: 'new', steps: [{ command: 'pwd; false', cwd: 'sub', retry: { count: 2 } }] });
  check('another try starts where the first one did', r.text.includes('attempts=3') && r.text.includes(`\n    ${work}/sub\n`) && r.text.includes(`now in ${work}/sub)`), r.text);
  r = await c.call('shell_bulk', { session: 'new', cwd: 'sub', stop_on_failure: false, steps: [{ command: 'sleep 3', timeout_ms: 200 }, 'pwd'] });
  check('the folder of a run holds until a step has been done in it', r.text.includes(`\n    ${work}/sub\n`), r.text);
  mkdirSync(join(work, 'far'));
  const ahead = c.run('sleep 0.5; Q=1', { session: s });
  await sleep(100);
  r = await c.call('shell_bulk', { session: s, cwd: join(work, 'far'), steps: ['pwd', 'pwd'] });
  await ahead;
  check('and also when the session was busy at the start', r.text.split(`\n    ${work}/far\n`).length === 3, r.text);
  await c.run(`cd ${work}`, { session: s });
  r = await c.call('shell_bulk', { session: 'new', steps: ['echo first', { command: 'pwd', shell: 'sh' }] });
  check('a step cannot be in another shell than its session', r.text.includes('first') && r.text.includes('For another shell'), r.text);
  r = await c.call('shell_bulk', { steps: ['echo first', { command: 'pwd', session: 'nope12' }] });
  check('a wrong name in a later step does not take the earlier ones with it', r.text.includes('\n    first') && r.text.includes('no shell session "nope12"'), r.text);
  const slow = c.run('sleep 0.8', { session: s });
  const queued = c.run('touch ran', { session: s });
  await sleep(200);
  c.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: c.n } })}\n`);
  await slow;
  await sleep(500);
  check('what is taken back while it waits its turn does not run', !existsSync(join(work, 'ran')));
  queued.catch(() => {});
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
  check('variables in a function are shown, and what is called a key is not', q && q.commands[0].env.includes('DIR=f') && q.commands[0].env.includes('API_KEY=<hidden, 12 characters>') && !JSON.stringify(q).includes('abcdefgh1234'), JSON.stringify(q?.commands));
  check('a harmless one is not asked about', (await c.run('harmless', { session: t })).text.includes('\ng'));
  clear();
  r = await c.call('shell_bulk', { session: t, steps: ['cd ../two', 'rm f'] });
  q = await ask('rm f');
  check('the steps of a run are asked about together, before the first', refused(r) && q?.commands.map((x) => x.text).join() === 'cd ../two,rm f' && q.commands[1].cwd.startsWith('wherever the steps before it have led') && (await c.run('pwd', { session: t })).text.includes('/one'), JSON.stringify(q?.commands));
  at.answer(q.id, { yes: true, by: 'test' });
  check('and a yes for that lets it through', !refused(await c.call('shell_bulk', { session: t, steps: ['cd ../two', 'rm f'] })) && !existsSync(join(work, 'two', 'f')) && existsSync(join(work, 'one', 'f')));

  // One that shows only when it is reached: what the file has in it nobody can see.
  writeFileSync(join(work, 'two', 'f'), 'x');
  writeFileSync(join(work, 'lib.sh'), 'tidyup() { rm f; }\n');
  clear();
  r = await c.call('shell_bulk', { session: t, steps: ['cd ../two', '. ../lib.sh', 'tidyup', 'echo after'] });
  q = await ask('tidyup');
  check('a step that is only recognised then is asked about then', q?.commands.length === 1 && q.commands[0].cwd === join(work, 'two') && q.commands[0].uses.includes('rm f') && r.text.includes(`run this step by itself in session ${t}, and then those after it`), r.text);
  at.answer(q.id, { yes: true, by: 'test' });
  check('and goes through by itself', !refused(await c.run('tidyup', { session: t })) && !existsSync(join(work, 'two', 'f')));

  // A job is started from what was asked about.
  writeFileSync(join(home, 'approvals.json'), JSON.stringify({ channels: ['panel'], waitSeconds: 6 }));
  writeFileSync(join(work, 'two', 'f'), 'x');
  await c.run('cd ../one; WHAT=x', { session: t });
  const start = c.call('shell_exec_async', { command: 'rm -f f "$WHAT"', session: t });
  q = await ask('rm -f f "$WHAT"');
  await c.run('cd ../two; WHAT=g; touch g', { session: t });
  at.answer(q.id, { yes: true, by: 'test' });
  await start;
  check('a job runs where the question said, whatever has become of the session', await until(() => !existsSync(join(work, 'one', 'f'))) && existsSync(join(work, 'two', 'f')) && existsSync(join(work, 'two', 'g')));
  writeFileSync(join(work, 'one', 'f'), 'x');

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
  const parts = { everyShell, ...(POSIX ? { theQuestions, theTools, withApprovals, inThePanel } : {}) };
  const chosen = process.argv.slice(2);
  await Promise.all(Object.entries(parts).filter(([name]) => !chosen.length || chosen.includes(name)).map(([, part]) => part(dir)));
} finally {
  for (const p of started) p.kill('SIGKILL');
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
process.exit(0);

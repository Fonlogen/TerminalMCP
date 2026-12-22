// `terminalmcp service`: start with the computer, and stay up.
//
// Two parts. The system starts one process at login — a systemd user unit, a
// LaunchAgent, or a Run entry in the Windows registry. That process is the
// supervisor below, the same on every platform: it starts the server, writes
// its log, and starts it again when it ends. So restarting, stopping and
// reading the log work the same way everywhere.
//
// Always as the user, never as root or a system service. On Windows and macOS
// a system service has no desktop, and `screen` and `input` need one; and what
// runs commands for an AI should not have more rights than its owner.

import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { isLoopbackName } from './auth/store.js';
import { RESTART_CODE } from './panel/server.js';

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const MAX_LOG = 5 * 1024 * 1024;

const files = (home) => ({
  config: join(home, 'service.json'),
  state: join(home, 'service-state.json'),
  lock: join(home, 'service.lock'),
  log: join(home, 'server.log'),
  script: join(home, 'service.ps1'),
});

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

/** What a process was started as, or null when the system will not say. */
function commandLine(pid) {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  } catch {
    return null;
  }
  const r = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    : spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * A number in a file says little: after a crash or a power cut it may belong to
 * something else by now. So it also has to look like what was written down —
 * and a hub and a server can live here side by side, so also like the right one.
 */
export const looksLike = (hub) => ({
  isSupervisor: (pid) => {
    const line = alive(pid) ? commandLine(pid) ?? (hub ? ' hub service run' : ' service run') : '';
    return / service run$/.test(line) && / hub service run$/.test(line) === hub;
  },
  isServer: (pid) => alive(pid) && (hub ? /\.js"? hub( |$)/ : /\.js"? (--http|agent)( |$)/).test(commandLine(pid) ?? (hub ? '.js hub' : '.js --http')),
});

// ---------------------------------------------------- what starts it at login

const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const systemdQuote = (s) => `"${String(s).replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
// PowerShell takes the typographic ones for quotes as well.
const psQuote = (s) => `'${String(s).replace(/['\u2018-\u201b]/g, '$&$&')}'`;

/**
 * The file each system wants, where it goes, and the commands that make it
 * notice. `best` marks a command whose failure does not matter.
 */
export function platformPlan({ platform = process.platform, node = process.execPath, entry, home, userHome = homedir(), uid = 0, hub = false }) {
  // A hub and a server can live on the same computer, so it has names of its own.
  const LABEL = hub ? 'app.terminalmcp.hub' : 'app.terminalmcp';
  const UNIT = hub ? 'terminalmcp-hub.service' : 'terminalmcp.service';
  const VALUE = hub ? 'TerminalMCP hub' : 'TerminalMCP';
  // Where it keeps its things. For a hub that is a folder in there, which the
  // word "hub" leads to.
  const base = hub ? dirname(home) : home;
  const run = [...(hub ? ['hub'] : []), 'service', 'run'];
  if (platform === 'win32') {
    const { script } = files(home);
    // The value of a Run entry may be 260 characters, so it only names a script.
    const start = `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${script}"`;
    return {
      path: script,
      content: [
        '# Started at login by TerminalMCP. Remove with: terminalmcp service uninstall',
        `$env:TERMINALMCP_HOME = ${psQuote(base)}`,
        `Start-Process -WindowStyle Hidden -FilePath ${psQuote(node)} -ArgumentList ${psQuote(`"${entry}" ${run.join(' ')}`)}`,
        '',
      ].join('\r\n'),
      install: [{ cmd: 'reg', args: ['add', RUN_KEY, '/v', VALUE, '/t', 'REG_SZ', '/d', start, '/f'] }],
      start: [{ cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script] }],
      // Nothing keeps the supervisor alive here, so stopping it is enough.
      stop: [],
      uninstall: [{ cmd: 'reg', args: ['delete', RUN_KEY, '/v', VALUE, '/f'], best: true }],
    };
  }
  if (platform === 'darwin') {
    const path = join(userHome, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const domain = `gui/${uid}`;
    return {
      path,
      content: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        `  <key>Label</key><string>${LABEL}</string>`,
        '  <key>ProgramArguments</key><array>',
        ...[node, entry, ...run].map((a) => `    <string>${xml(a)}</string>`),
        '  </array>',
        '  <key>EnvironmentVariables</key><dict>',
        `    <key>TERMINALMCP_HOME</key><string>${xml(base)}</string>`,
        '  </dict>',
        '  <key>RunAtLoad</key><true/>',
        // Again if it breaks, not if it was told to stop.
        '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
        // Without it, launchd treats it as background work and slows it down.
        '  <key>ProcessType</key><string>Interactive</string>',
        '</dict></plist>',
        '',
      ].join('\n'),
      install: [],
      start: [
        { cmd: 'launchctl', args: ['bootout', `${domain}/${LABEL}`], best: true },
        { cmd: 'launchctl', args: ['bootstrap', domain, path] },
      ],
      stop: [{ cmd: 'launchctl', args: ['bootout', `${domain}/${LABEL}`], best: true }],
      uninstall: [],
    };
  }
  return {
    path: join(userHome, '.config', 'systemd', 'user', UNIT),
    content: [
      '[Unit]',
      `Description=${VALUE}`,
      '',
      '[Service]',
      // Through env, because systemd is particular about the characters in the
      // name of the program itself, and not about those in its arguments.
      `ExecStart=/usr/bin/env ${[node, entry].map(systemdQuote).join(' ')} ${run.join(' ')}`,
      `Environment=${systemdQuote(`TERMINALMCP_HOME=${base}`).replace(/\$\$/g, '$')}`,
      'Restart=on-failure',
      'RestartSec=5',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
    install: [
      { cmd: 'systemctl', args: ['--user', 'daemon-reload'] },
      { cmd: 'systemctl', args: ['--user', 'enable', UNIT] },
    ],
    start: [{ cmd: 'systemctl', args: ['--user', 'restart', UNIT] }],
    stop: [{ cmd: 'systemctl', args: ['--user', 'stop', UNIT], best: true }],
    uninstall: [
      { cmd: 'systemctl', args: ['--user', 'disable', UNIT], best: true },
      { cmd: 'systemctl', args: ['--user', 'daemon-reload'], best: true, after: true },
    ],
  };
}

function execute(steps) {
  for (const { cmd, args, best } of steps) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if ((r.error || r.status !== 0) && !best) {
      const why = r.error?.code === 'ENOENT' ? `${cmd} is not installed` : (r.stderr || r.stdout || r.error?.message || `exit code ${r.status}`).trim();
      throw new Error(`${cmd} ${args.join(' ')}\n  ${why}`);
    }
  }
}

// ------------------------------------------------------------- the supervisor

/** Append to the log, starting a new one when it gets long. The last one is kept. */
class Log {
  constructor(file) {
    this.file = file;
    this.open();
  }

  open() {
    this.fd = openSync(this.file, 'a', 0o600);
    this.size = statSync(this.file).size;
  }

  write(chunk) {
    const data = Buffer.from(chunk);
    if (this.size + data.length > MAX_LOG) {
      closeSync(this.fd);
      renameSync(this.file, `${this.file}.1`);
      this.open();
    }
    writeSync(this.fd, data);
    this.size += data.length;
  }

  /** A full disk is no reason to take the server down. */
  put(chunk) {
    try { this.write(chunk); } catch { /* nowhere to say so */ }
  }

  line(text) { this.put(`${new Date().toISOString()} [service] ${text}\n`); }
}

/** How long to wait before starting it again: at once at first, a minute at most. */
export const backoff = (failures) => (failures === 0 ? 0 : Math.min(60000, 1000 * 2 ** (failures - 1)));

/** Be the only one. The file names whoever is; one that is gone does not count. */
async function claim(file, isSupervisor) {
  const mine = String(process.pid);
  const holder = () => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
  for (let i = 0; i < 5; i++) {
    try {
      writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const pid = Number(holder());
      if (pid && pid !== process.pid && isSupervisor(pid)) throw new Error(`The service is already running (pid ${pid}).`);
      rmSync(file, { force: true });
      continue;
    }
    // Two that found the same dead one may both have cleared it away, the
    // second taking the first one's file along. The last to write stays.
    await new Promise((r) => setTimeout(r, 300));
    if (holder() === mine) return;
  }
  throw new Error('Another copy of the service is starting.');
}

/** Runs until it is told to stop. This is what the system starts at login. */
export async function supervise({ home, entry, node = process.execPath }) {
  const f = files(home);
  const config = readJson(f.config);
  if (!config) throw new Error('The service is not installed: "service install" does that.');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  await claim(f.lock, looksLike(config.mode === 'hub').isSupervisor);
  const log = new Log(f.log);
  let child = null;
  let failures = 0;
  let stopping = false;
  let timer = null;

  const saveState = () => writeFileSync(f.state, JSON.stringify({ pid: process.pid, child: child?.pid ?? null, failures, startedAt }), { mode: 0o600 });
  const startedAt = Date.now();

  const start = () => {
    timer = null;
    const since = Date.now();
    child = spawn(node, [entry, config.mode ?? '--http', ...config.args], {
      cwd: existsSync(config.cwd) ? config.cwd : homedir(),
      env: { ...process.env, ...config.env, TERMINALMCP_HOME: config.mode === 'hub' ? dirname(home) : home, TERMINALMCP_SERVICE: '1' },
      // The last one is a line between the two: when this end goes, however it
      // goes, the server notices and does not stay behind on its own.
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    log.line(`started the server (pid ${child.pid})`);
    child.stdout.on('data', (d) => log.put(d));
    child.stderr.on('data', (d) => log.put(d));
    let ended = false;
    const over = (why, code) => {
      if (ended) return;
      ended = true;
      child = null;
      if (stopping) { log.line('stopped'); finish(); return; }
      // Asked for, or it had been fine for a while: no reason to hold back.
      failures = code === RESTART_CODE || Date.now() - since > 60000 ? 0 : failures + 1;
      const wait = backoff(failures);
      log.line(`the server ended (${why}); starting it again${wait ? ` in ${wait / 1000}s` : ''}`);
      saveState();
      timer = setTimeout(start, wait);
    };
    child.on('error', (err) => over(err.message, null));
    child.on('exit', (code, signal) => over(signal ? `signal ${signal}` : `code ${code}`, code));
    saveState();
  };

  const finish = () => {
    rmSync(f.state, { force: true });
    rmSync(f.lock, { force: true });
    process.exit(0);
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    if (!child) { finish(); return; }
    child.kill('SIGTERM');
    setTimeout(() => child?.kill('SIGKILL'), 8000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', stop);
  start();
}

// --------------------------------------------------------------- the command

/** Would this put a shell on the network without asking for a login? */
export function isExposed({ host, tunnel, noAuth }, settings) {
  if (settings?.enabled && !noAuth) return false;
  return Boolean(tunnel) || !isLoopbackName(host);
}

function killSupervisor(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else process.kill(pid, 'SIGTERM');
}

/** Wait until it no longer is what it was. One that has ended may still have its number. */
async function gone(pid, isIt, ms = 12000) {
  for (let t = 0; t < ms && isIt(pid); t += 200) await new Promise((r) => setTimeout(r, 200));
  return !isIt(pid);
}

function tail(file, lines) {
  if (!existsSync(file)) return '';
  const size = statSync(file).size;
  const length = Math.min(size, 256 * 1024);
  const buf = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try { readSync(fd, buf, 0, length, size - length); } finally { closeSync(fd); }
  return buf.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
}

/**
 * `argv` is everything after "service": the server's options are passed on as
 * they were written, and `understand` says what they come to.
 */
export async function runService({ store, argv, entry, understand, joined = null, output = process.stdout }) {
  const say = (line = '') => output.write(`${line}\n`);
  const { home } = store;
  const f = files(home);
  const [action = 'status', ...rest] = argv;
  const plan = () => platformPlan({ entry, home, uid: userInfo().uid, hub: store.hub });
  const me = `${store.command} `;
  const { isSupervisor, isServer } = looksLike(store.hub);
  const running = () => {
    const s = readJson(f.state);
    return s && isSupervisor(s.pid) ? s : null;
  };
  const stopNow = async (p) => {
    const was = running();
    const left = readJson(f.state)?.child;
    execute(p.stop);
    if (was && alive(was.pid)) killSupervisor(was.pid);
    if (was && !await gone(was.pid, isSupervisor)) throw new Error(`It is still running (pid ${was.pid}).`);
    // Normally it goes with the supervisor. Not if that one was killed.
    const orphan = Boolean(left) && isServer(left);
    if (orphan) {
      killSupervisor(left);
      if (!await gone(left, isServer)) throw new Error(`The server is still running (pid ${left}).`);
    }
    rmSync(f.state, { force: true });
    rmSync(f.lock, { force: true });
    return Boolean(was) || orphan;
  };
  const waitUntilUp = async () => {
    for (let i = 0; i < 60; i++) {
      const s = running();
      // It writes this when the server has been started; give that a moment to fail.
      if (s?.child && alive(s.child)) {
        await new Promise((r) => setTimeout(r, 1500));
        return (running()?.child === s.child) && alive(s.child);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  const report = async () => {
    if (await waitUntilUp()) { say(`Running. The panel: ${me}panel`); return 0; }
    say('It does not stay up. The end of its log:');
    say(tail(f.log, 15));
    return 1;
  };

  switch (action) {
    case 'run':
      await supervise({ home, entry });
      return undefined;

    case 'install': {
      const settings = store.settings();
      // Without a port of its own there is nothing to expose.
      const agent = rest.includes('--agent');
      const mode = store.hub ? 'hub' : agent ? 'agent' : '--http';
      if (agent && !joined) throw new Error('This machine has not joined a hub yet: terminalmcp join <address> <code>');
      if (store.hub && !settings?.enabled) throw new Error('Run "terminalmcp hub setup" first.');
      if (!agent && isExposed(understand(rest), settings)) {
        throw new Error(
          'That would leave a shell open to the network from every start of this computer, without a login.\n' +
          `Run "${me}setup" first, or install it without --host and --tunnel.`,
        );
      }
      const p = plan();
      const before = [p.path, f.config].map((file) => [file, existsSync(file) ? readFileSync(file) : null]);
      const wasRunning = await stopNow(p);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      // Started at login, a program gets a bare PATH and none of this program's
      // own variables. It should get what it would have had from here.
      const env = Object.fromEntries(Object.entries(process.env).filter(
        ([k]) => k.toUpperCase() === 'PATH' || (k.startsWith('TERMINALMCP_') && !['TERMINALMCP_HOME', 'TERMINALMCP_SERVICE'].includes(k)),
      ));
      writeFileSync(f.config, `${JSON.stringify({ mode, args: rest.filter((a) => a !== '--http' && a !== '--agent'), cwd: process.cwd(), env }, null, 2)}\n`, { mode: 0o600 });
      mkdirSync(dirname(p.path), { recursive: true });
      // PowerShell 5 reads a file without a mark as the old code page.
      writeFileSync(p.path, process.platform === 'win32' ? `\ufeff${p.content}` : p.content);
      try {
        execute(p.install);
        execute(p.start);
      } catch (err) {
        for (const [file, content] of before) {
          if (content === null) rmSync(file, { force: true });
          else writeFileSync(file, content, { mode: 0o600 });
        }
        if (wasRunning) try { execute(p.start); } catch { /* the reason below is the one that counts */ }
        throw new Error(
          `${err.message}\n${before[1][1] === null ? 'Nothing was installed.' : 'The service that was there has been left as it was.'}` +
          (process.platform === 'linux' ? ' This needs systemd with a user session, which containers and some distributions do not have.' : ''),
        );
      }
      say(`Installed: ${p.path}`);
      say(`It starts when you log in, in ${process.cwd()}.`);
      if (process.platform === 'linux') say('To have it start with the computer, before you log in:  loginctl enable-linger');
      if (process.platform === 'darwin' && !store.hub) say('macOS will ask again for Screen Recording and Accessibility: they are granted to node, not to your terminal.');
      const fromEnv = [
        ...Object.values(settings?.providers ?? {}).map((x) => x.clientSecret), settings?.tunnel?.token,
      ].filter((v) => typeof v === 'string' && v.startsWith('env:'));
      if (fromEnv.length) say(`Note: ${fromEnv.join(', ')} will not be set for a program started at login. Run "${me}setup" and give the value itself.`);
      if (!settings?.enabled && !agent) say('Note: there is no login. Every program and every account on this computer can use it.');
      return report();
    }

    case 'uninstall': {
      const p = plan();
      const was = existsSync(p.path) || existsSync(f.config);
      await stopNow(p);
      execute(p.uninstall.filter((s) => !s.after));
      rmSync(p.path, { force: true });
      rmSync(f.config, { force: true });
      execute(p.uninstall.filter((s) => s.after));
      say(was ? 'Removed. Settings, keys and logins are still there.' : 'It was not installed.');
      return 0;
    }

    case 'start':
    case 'stop':
    case 'restart': {
      if (!readJson(f.config)) throw new Error('The service is not installed: "service install" does that.');
      const p = plan();
      if (action === 'start' && running()) { say('It is already running.'); return 0; }
      const was = action === 'start' ? false : await stopNow(p);
      if (action === 'stop') { say(was ? `Stopped, until the next login or "${me}service start".` : 'It was not running.'); return 0; }
      execute(p.start);
      return report();
    }

    case 'status': {
      const config = readJson(f.config);
      const s = running();
      say(`installed  ${config ? `yes, starts at login: terminalmcp ${config.mode ?? '--http'} ${config.args.join(' ')}`.trimEnd() : 'no'}`);
      if (config) say(`folder     ${config.cwd}`);
      say(`running    ${s ? `yes, since ${new Date(s.startedAt).toLocaleString()} (pid ${s.pid})` : 'no'}${s && !s.child ? ', but the server keeps ending: see the log' : ''}`);
      say(`log        ${f.log}`);
      return s || !config ? 0 : 1;
    }

    case 'logs': {
      const n = rest.find((a) => /^\d+$/.test(a));
      say(tail(f.log, Number(n ?? 50)) || 'The log is empty.');
      return 0;
    }

    default:
      throw new Error(`Unknown command "service ${action}". Use install, uninstall, start, stop, restart, status or logs.`);
  }
}

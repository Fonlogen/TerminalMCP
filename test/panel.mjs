// The owner's side: the panel, the stop button, and the service. The panel can
// hand out a shell, so most of this is about who it does not answer.

import { spawn, spawnSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import v8 from 'node:v8';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { AuthStore } from '../src/auth/store.js';
import { createGate } from '../src/auth/gate.js';
import { Monitor, summarise } from '../src/monitor.js';
import { check as checkToken, mint, panelKey } from '../src/panel/server.js';
import { backoff, isExposed, platformPlan } from '../src/service.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');
const BASE_PORT = 22000 + Math.floor(Math.random() * 300) * 10;
const HOST = '127.0.0.1';
const POSIX = process.platform !== 'win32';

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failures.push(`${name} — ${detail}`); console.log(`  FAIL ${name} — ${detail}`); }
}
const sleep = (n) => new Promise((r) => setTimeout(r, n));
async function until(test, ms = 6000) {
  for (let t = 0; t < ms; t += 50) { if (await test()) return true; await sleep(50); }
  return false;
}

const started = new Set();
process.on('exit', () => { for (const p of started) try { p.kill('SIGKILL'); } catch { /* gone */ } });
const environment = (home, extra) => ({ ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json', ...extra });

function req(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const r = httpRequest({ host: HOST, port, path, method, headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
}

async function tool(port, name, args = {}, { token, client = 'tester' } = {}) {
  const V = '2026-07-28';
  const r = await req(port, 'POST', '/mcp', {
    headers: { 'MCP-Protocol-Version': V, 'Mcp-Method': 'tools/call', 'Mcp-Name': name, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: client, version: '1' } } } },
  });
  return { status: r.status, text: r.json?.result?.content?.[0]?.text ?? r.text };
}

function cli(home, args, options = {}) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], { encoding: 'utf8', timeout: 20000, env: environment(home, options.env), cwd: options.cwd });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function start(home, port, args = [], env = {}) {
  const proc = spawn(process.execPath, [ENTRY, '--http', '--port', String(port), '--tools', 'core', '--panel-port', '0', ...args], { stdio: ['ignore', 'ignore', 'pipe'], env: environment(home, env) });
  started.add(proc);
  const srv = { proc, stderr: '', exit: null };
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { srv.stderr += d; });
  proc.on('exit', (code) => { srv.exit = code; });
  await until(() => srv.exit !== null || / panel: |panel could not/.test(srv.stderr));
  return srv;
}

/** The panel as its page uses it. */
async function openPanel(home) {
  const out = cli(home, ['panel', '--no-open']).out;
  const [, port, ticket] = /^http:\/\/127\.0\.0\.1:(\d+)\/#ticket=(\S+)/m.exec(out);
  const entered = await req(port, 'POST', '/api/enter', { body: { ticket } });
  const headers = { Authorization: `Bearer ${entered.json?.session}` };
  return {
    port: Number(port), ticket, session: entered.json?.session, headers,
    get: (name, h = {}) => req(port, 'GET', `/api/${name}`, { headers: { ...headers, ...h } }),
    post: (name, body = {}, h = {}) => req(port, 'POST', `/api/${name}`, { body, headers: { ...headers, ...h } }),
  };
}

async function units(dir) {
  console.log('\n--- small things ---');
  const store = new AuthStore(join(dir, 'unit'));
  const key = panelKey(store);
  const now = Date.now();
  const t = mint(key, 'ticket', 1000, now);
  check('a ticket is good until it runs out', checkToken(key, 'ticket', t, now) === now + 1000 && checkToken(key, 'ticket', t, now + 1000) === null);
  check('...and is not a session', checkToken(key, 'session', t, now) === null);
  check('...nor good with another key, or a later date', checkToken(Buffer.alloc(32), 'ticket', t, now) === null && checkToken(key, 'ticket', t.replace(/^\d{13}/, String(now + 9e6)), now) === null);
  check('a call is described by what it is about', summarise({ command: 'npm test' }) === 'npm test' && summarise({ action: 'move', path: 'a', to: 'b' }) === 'move a -> b' && summarise({ steps: ['ls', { tool: 'git' }] }).startsWith('2 step(s): ls; git'));

  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const monitor = new Monitor();
  gc();
  const heap = process.memoryUsage().heapUsed;
  for (let i = 0; i < 60; i++) {
    // Not the same string each time, or it would only be kept once.
    await monitor.follow({ tool: 'file_write', describe: () => ({ path: `${i}`.repeat(4e6), nested: [{ deep: 'y'.repeat(1e6) + i }] }) }, async () => { throw new Error('z'.repeat(1e6) + i); }).catch(() => {});
  }
  // Older versions of Node let go of the last promises a moment later.
  gc();
  await sleep(20);
  gc();
  const grown = process.memoryUsage().heapUsed - heap;
  check('what is kept of a call is small, however big it was', grown < 20e6 && monitor.events.length === 60, `${Math.round(grown / 1e6)} MB`);
  for (const args of [{ to: { toString: 1 } }, { command: { a: 1 }, steps: [null, { command: {} }] }, { args: [{}, Symbol.iterator] }, null]) await monitor.follow({ tool: 't', describe: () => args }, async () => 'ok').catch(() => {});
  check('...and odd arguments do not stay behind', monitor.calls.size === 0 && monitor.events.length >= 63);

  let tunnel = false;
  let made = 0;
  const gate = createGate({ store, make: () => { made++; return { n: made }; }, tunnelOpen: () => tunnel });
  check('no settings, no door', gate() === null);
  store.updateSettings((s) => { s.people.push({ name: 'a', levels: ['read'], folders: [] }); });
  check('turning it on closes the door at once', gate()?.n === 1 && gate()?.n === 1);
  await rm(store.settingsFile);
  check('losing the settings does not open it', gate()?.n === 1);
  store.updateSettings((s) => { s.enabled = false; });
  tunnel = true;
  check('nor does turning it off with a tunnel open', gate()?.n === 1);
  tunnel = false;
  check('turning it off does', gate() === null);
  await writeFile(store.settingsFile, '{ broken');
  check('broken settings close it, even from open', gate() !== null);
  check('...unless the server was told not to ask', createGate({ store, make: () => 1, disabled: true })() === null);

  console.log('\n--- what starts it at login ---');
  const o = { node: '/opt/my node/bin/node', entry: '/srv/50% "x"/terminalmcp.js', home: '/home/a b/.terminalmcp', userHome: '/home/a b', uid: 501 };
  const linux = platformPlan({ ...o, platform: 'linux' });
  check('systemd: a user unit, quoted', linux.path === join('/home/a b', '.config', 'systemd', 'user', 'terminalmcp.service') && linux.content.includes('ExecStart=/usr/bin/env "/opt/my node/bin/node" "/srv/50%% \\"x\\"/terminalmcp.js" service run') && linux.content.includes('Environment="TERMINALMCP_HOME=/home/a b/.terminalmcp"'), linux.content);
  check('...never the whole system', linux.install.concat(linux.start, linux.stop, linux.uninstall).every((s) => s.args[0] === '--user'));
  const mac = platformPlan({ ...o, platform: 'darwin', entry: '/srv/a&b.js' });
  check('macOS: an agent of the desktop session', mac.content.includes('<string>/srv/a&amp;b.js</string>') && mac.start[1].args.join(' ') === `bootstrap gui/501 ${mac.path}`, mac.content);
  const win = platformPlan({ ...o, platform: 'win32', node: 'C:\\Program Files\\nodejs\\node.exe', entry: "C:\\Users\\D'Amico\\t.js", home: "C:\\Users\\D'Amico\\.terminalmcp" });
  check('Windows: the user\u2019s Run key, within its 260 characters', win.install[0].args[1].startsWith('HKCU\\') && win.install[0].args[7].length < 260 && win.content.includes("'\"C:\\Users\\D''Amico\\t.js\" service run'"), win.content);
  check('...with every kind of quote PowerShell knows', platformPlan({ ...o, platform: 'win32', home: 'C:\\Users\\O\u2019Brien' }).content.includes("'C:\\Users\\O\u2019\u2019Brien'"));
  check('it waits longer each time, up to a minute', [0, 1, 2, 3, 20].map(backoff).join() === '0,1000,2000,4000,60000');
  const on = { enabled: true };
  check('a shell on the network without a login counts as exposed', isExposed({ host: '0.0.0.0' }, null) && isExposed({ host: '127.0.0.1', tunnel: true }, null) && isExposed({ host: '0.0.0.0', noAuth: true }, on) && isExposed({ host: '0.0.0.0' }, { enabled: false }));
  check('...and the rest does not', !isExposed({ host: '127.0.0.1' }, null) && !isExposed({ host: '0.0.0.0' }, on));
}

async function panel(dir, port) {
  console.log('\n--- who the panel answers ---');
  const home = join(dir, 'panel-home');
  const work = join(dir, 'work');
  await mkdir(work, { recursive: true });
  const srv = await start(home, port, ['--cwd', work]);
  const P = await openPanel(home);
  check('the command gives a link that lets one in', Boolean(P.session));
  check('...once', (await req(P.port, 'POST', '/api/enter', { body: { ticket: P.ticket } })).status === 401);
  check('nobody else gets an answer', (await Promise.all(['state', 'settings', 'events'].map((n) => req(P.port, 'GET', `/api/${n}`)))).every((r) => r.status === 401)
    && (await req(P.port, 'POST', '/api/block', { body: { on: true } })).status === 401
    && (await req(P.port, 'GET', '/api/state', { headers: { Authorization: `Bearer ${P.ticket}` } })).status === 401);
  check('not even with the session, from another site', (await P.post('block', { on: true }, { Origin: 'https://evil.example' })).status === 403 && (await P.post('block', { on: true }, { Origin: `http://127.0.0.1:${port}` })).status === 403);
  check('nor under another name for this address', (await P.get('state', { Host: `evil.example:${P.port}` })).status === 403);
  const second = await start(home, port + 2, ['--cwd', work]);
  const fresh = cli(home, ['panel', '--no-open']).out;
  const [, itsPort, itsTicket] = /:(\d+)\/#ticket=(\S+)/.exec(fresh);
  check('a link is for one server, not for all of them', Number(itsPort) !== P.port && (await req(P.port, 'POST', '/api/enter', { body: { ticket: itsTicket } })).status === 401 && (await req(itsPort, 'POST', '/api/enter', { body: { ticket: itsTicket } })).status === 200);
  second.proc.kill();
  await until(() => second.exit !== null);
  if (POSIX) {
    const bin = join(dir, 'open-bin');
    await mkdir(bin);
    for (const name of ['xdg-open', 'open']) await writeFile(join(bin, name), `#!/bin/sh\necho "$*" > ${JSON.stringify(join(dir, 'opened'))}\n`, { mode: 0o755 });
    cli(home, ['panel'], { env: { PATH: `${bin}:${process.env.PATH}`, SSH_CONNECTION: '' } });
    await until(() => existsSync(join(dir, 'opened')));
    const opened = (await readFile(join(dir, 'opened'), 'utf8')).trim();
    check('the link is not on a command line, where every account can read it', !opened.includes('ticket') && ((await stat(opened)).mode & 0o077) === 0 && (await readFile(opened, 'utf8')).includes('#ticket='), opened);
  }
  const page = await req(P.port, 'GET', '/');
  check('the page runs only its own script', /script-src 'self'/.test(page.headers['content-security-policy']) && /frame-ancestors 'none'/.test(page.headers['content-security-policy']) && !/<script>|onclick|style="/.test(page.text));
  check('none of it is on the port that may be public', (await req(port, 'GET', '/api/state', { headers: P.headers })).status === 404 && (await req(port, 'POST', '/api/enter', { body: { ticket: P.ticket } })).status === 404);
  check('it listens on this machine only, whatever the server does', /http:\/\/127\.0\.0\.1/.test(cli(home, ['panel', '--no-open']).out));

  console.log('\n--- what it shows ---');
  const lines = [];
  const stream = httpRequest({ host: HOST, port: P.port, path: '/api/events', headers: P.headers }, (res) => { res.setEncoding('utf8'); res.on('data', (d) => lines.push(d)); });
  stream.on('error', () => {});
  stream.end();
  await until(() => lines.length);
  await tool(port, 'vars', { action: 'set', name: 's', value: 'hunter2-hunter2', secret: true });
  await tool(port, 'shell_exec', { command: 'echo ${vars.s}; exit 3' }, { client: 'Claude' });
  await tool(port, 'tool_bulk', { steps: [{ tool: 'file_read', args: { path: 'missing' } }] });
  const ended = () => lines.join('').split('\n').slice(0, -1).filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.type === 'end').map((m) => m.event);
  await until(() => ended().some((e) => e.tool === 'tool_bulk'));
  const seen = ended();
  const ran = seen.find((e) => e.tool === 'shell_exec');
  check('every call, as it happens', ran?.client === 'Claude' && ran.summary === 'echo <secret>; exit 3', JSON.stringify(ran));
  check('...with how the command ended', ran.exit === '3');
  check('...without the secrets in it', !lines.join('').includes('hunter2'));
  check('the steps of a bulk call are told apart', seen.some((e) => e.tool === 'file_read' && e.parent !== null && !e.ok) && seen.some((e) => e.tool === 'tool_bulk' && e.parent === null));
  let s = (await P.get('state')).json;
  check('who has been connected', s.clients.some((c) => c.client === 'Claude' && c.calls === 1) && s.server.address === `http://127.0.0.1:${port}/mcp`, JSON.stringify(s.clients));

  console.log('\n--- stopping one thing, and everything ---');
  const long = tool(port, 'shell_bulk', { steps: ['sleep 20', `echo went-on > ${join(work, 'went-on')}`], stop_on_failure: false });
  await tool(port, 'shell_exec_async', { command: 'sleep 20', name: 'server' });
  await until(async () => (await P.get('state')).json.calls.length);
  s = (await P.get('state')).json;
  check('what runs is listed, in front and behind', s.calls.length === 1 && s.jobs.length === 1 && s.jobs[0].name === 'server', JSON.stringify([s.calls, s.jobs]));
  await P.post('stop', { call: s.calls[0].id });
  check('one call can be stopped', /The owner of this machine stopped/.test((await long).text), (await long).text);
  check('...with the steps that would have followed', !existsSync(join(work, 'went-on')));
  check('...and nothing else', (await P.get('state')).json.jobs.length === 1);
  await P.post('stop', { job: s.jobs[0].id });
  check('so can a background job', await until(async () => !(await P.get('state')).json.jobs.length));
  check('what is over cannot', (await P.post('stop', { call: 999999 })).status === 404);

  const stdio = spawn(process.execPath, [ENTRY, '--tools', 'core'], { env: environment(home), stdio: ['pipe', 'pipe', 'ignore'] });
  started.add(stdio);
  let said = '';
  stdio.stdout.on('data', (d) => { said += d; });
  const ask = (id, command) => stdio.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'shell_exec', arguments: { command } } })}\n`);
  const running = tool(port, 'shell_exec', { command: 'sleep 20' });
  ask(1, 'sleep 20');
  await until(async () => (await P.get('state')).json.calls.length);
  await sleep(300);
  const pressed = Date.now();
  s = (await P.post('block', { on: true })).json;
  check('the stop button stops what runs', /blocked|stopped|killed/i.test((await running).text) && Date.now() - pressed < 5000 && s.blockedSince > 0, (await running).text);
  check('...in the other servers of this machine too', await until(() => said.includes('"id":1')) && Date.now() - pressed < 5000);
  check('nothing runs after it', /The owner of this machine has blocked/.test((await tool(port, 'shell_exec', { command: 'echo x' })).text));
  ask(2, 'echo x');
  check('...anywhere', await until(() => /"id":2.*blocked TerminalMCP/.test(said)), said);
  const again = await start(home, port + 1);
  check('...not after a restart either', /blocked/.test((await tool(port + 1, 'shell_exec', { command: 'echo x' })).text) && /BLOCKED/.test(again.stderr));
  again.proc.kill();
  check('the command line releases it', cli(home, ['unblock']).code === 0 && (await tool(port, 'shell_exec', { command: 'echo free' })).text.includes('free'));
  cli(home, ['block']);
  check('...and presses it', /blocked/.test((await tool(port, 'shell_exec', { command: 'echo x' })).text));
  await P.post('block', { on: false });
  stdio.kill();

  await tool(port, 'file_read', { path: 'x', to: { toString: 1, valueOf: 1 } });
  check('odd arguments do not break the panel', (await P.get('state')).status === 200);
  if (POSIX) {
    // Two ways to outlive the command: closing its output, and not listening.
    const beat = (n) => join(work, `beat-${n}`);
    await tool(port, 'shell_exec', { command: `(for i in $(seq 300); do echo x >> '${beat(1)}'; sleep 0.1; done) >/dev/null 2>&1 &` });
    await tool(port, 'shell_exec_async', { command: `trap '' TERM; for i in $(seq 300); do echo x >> '${beat(2)}'; sleep 0.1; done` });
    const fake = join(dir, 'fake-browser');
    await writeFile(fake, `#!/bin/sh\necho $$ > '${join(work, 'browser-pid')}'\nexec sleep 30\n`, { mode: 0o755 });
    const other = await start(home, port + 1, ['--tools', 'core,browser,net', '--browser-path', fake]);
    const launching = tool(port + 1, 'browser', { action: 'launch' });
    const slow = createServer((q, s) => setTimeout(() => s.end('late'), 1500));
    await new Promise((r) => { slow.listen(0, HOST, r); });
    const fetching = tool(port + 1, 'http_request', { url: `http://${HOST}:${slow.address().port}/`, assign: 'late' });
    const waiting = tool(port + 1, 'shell_bulk', { steps: ['true', { command: 'true', delay_before_ms: 60000 }] });
    await until(() => existsSync(join(work, 'browser-pid')) && existsSync(beat(1)) && existsSync(beat(2)));
    const at = Date.now();
    // Released at once, so that only having been told can stop the other one.
    cli(home, ['block']);
    await sleep(700);
    const said_ = await waiting;
    check('a wait ends with the block', /blocked TerminalMCP/.test(said_.text) && Date.now() - at < 4000, said_.text);
    const launched = await launching;
    check('so does a browser that was still starting', /blocked TerminalMCP/.test(launched.text) && Date.now() - at < 5000 && !alive(Number(await readFile(join(work, 'browser-pid'), 'utf8'))));
    await fetching;
    // Half a second to notice, two to be asked nicely first.
    await sleep(3200 - Math.min(3200, Date.now() - at));
    const size = async (n) => (await stat(beat(n))).size;
    const sizes = [await size(1), await size(2)];
    await sleep(500);
    check('nothing outlives it by closing its output, or by ignoring it', sizes[0] === await size(1) && sizes[1] === await size(2));
    cli(home, ['unblock']);
    check('and nothing is stored afterwards', !/late/.test((await tool(port + 1, 'vars', { action: 'list' })).text));
    slow.close();
    const brief = tool(port + 1, 'shell_exec', { command: 'sleep 20' });
    await sleep(400);
    cli(home, ['block']);
    cli(home, ['unblock']);
    const after = tool(port + 1, 'shell_exec', { command: 'sleep 0.8; echo unharmed' });
    check('a block released right away was still a block', await Promise.race([brief.then(() => true), sleep(3000).then(() => false)]));
    check('...for what ran before it, not for what came after', (await after).text.includes('unharmed'));
    other.proc.kill();
  }

  console.log('\n--- settings from the page ---');
  const form = (over = {}) => ({
    enabled: true, address: 'local', sessionDays: 30, providers: {}, orgs: [],
    people: [{ was: null, name: 'boss', levels: ['shell', 'desktop'], folders: [''], accounts: {} }], ...over,
  });
  const wrong = async (over) => (await P.post('settings', form(over))).json.field;
  check('a mistake says where it is', await wrong({ people: [{ name: 'a b', levels: ['read'] }] }) === 'people.0.name'
    && await wrong({ people: [{ name: 'a', levels: ['read'], folders: [] }] }) === 'people.0.folders'
    && await wrong({ people: [{ name: 'a', levels: [] }] }) === 'people.0.levels'
    && await wrong({ address: 'own', publicUrl: 'http://x.example' }) === 'publicUrl'
    && await wrong({ address: 'named', publicUrl: 'https://x.example' }) === 'tunnelToken'
    && await wrong({ providers: { github: { on: true, clientId: 'x' } } }) === 'providers.github.clientSecret'
    && await wrong({ orgs: [{ provider: 'github', org: 'x', levels: ['shell'] }] }) === 'orgs.0.provider'
    && await wrong({ sessionDays: -1 }) === 'sessionDays'
    && await wrong({ people: [] }) === 'people');
  check('...and changes nothing', !existsSync(join(home, 'auth.json')) && (await tool(port, 'shell_info')).status === 200);
  // One that is already on its way when the login is turned on.
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell_exec', arguments: { command: 'echo slipped-in' } } });
  const late = connect(port, HOST);
  let answer = '';
  late.on('data', (d) => { answer += d; });
  late.on('error', () => {});
  late.write(`POST /mcp HTTP/1.1\r\nHost: ${HOST}:${port}\r\nContent-Type: application/json\r\nContent-Length: ${payload.length}\r\n\r\n${payload.slice(0, 10)}`);
  await sleep(200);
  const saved = await P.post('settings', form({ providers: { github: { on: true, clientId: 'id', clientSecret: 'top-secret-value' } }, people: [{ ...form().people[0], accounts: { github: 'Boss:12' } }, { name: 'kid', levels: ['read'], folders: [work], accounts: {} }] }));
  check('saving turns the login on, without a restart', saved.status === 200 && (await tool(port, 'shell_info')).status === 401, saved.text.slice(0, 300));
  await tool(port, 'shell_info');
  const back = await P.get('settings');
  check('secrets do not come back', back.json.providers[0].hasSecret === true && !back.text.includes('top-secret-value'));
  let made = await P.post('key', { name: 'k', person: 'boss', levels: ['shell'], days: 0 });
  const bossKey = made.json.secret;
  late.write(payload.slice(10));
  await until(() => answer.includes('HTTP/1.1'));
  check('a request that was on its way when it was turned on is asked too', /^HTTP\/1\.1 401/.test(answer) && !answer.includes('slipped-in'), answer.slice(0, 200));
  late.destroy();
  const twin = (await P.post('key', { name: 'twin', person: 'boss', levels: ['shell'], days: 0 })).json.secret;
  await tool(port, 'shell_info', {}, { token: bossKey });
  await tool(port, 'tool_bulk', { steps: ['shell_info'] }, { token: twin });
  await until(() => ended().some((e) => e.tool === 'tool_bulk' && e.client === 'twin'));
  check('a step is put down to who asked for it', ended().filter((e) => e.via === 'tool_bulk').at(-1)?.client === 'twin', JSON.stringify(ended().at(-2)));
  const kidKey = (await P.post('key', { name: 'k2', person: 'kid', levels: ['read'], days: 1 })).json.secret;
  check('a key made here works', (await tool(port, 'shell_exec', { command: 'echo in' }, { token: bossKey })).text.includes('in') && !JSON.stringify((await P.get('state')).json).includes(bossKey));
  const row = (n, over = {}) => ({ ...back.json.people.find((p) => p.name === n), was: n, accounts: {}, ...over });
  await P.post('settings', form({ providers: { github: { on: true, clientId: 'id' } }, people: [row('boss', { name: 'chief', accounts: { github: 'boss' } }), row('kid')] }));
  const file = JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'));
  check('a field left empty keeps the secret, a name left alone its id', file.providers.github.clientSecret === 'top-secret-value' && file.people[0].accounts.github.id === 12, JSON.stringify(file.people[0]));
  check('a new name keeps the keys', (await tool(port, 'shell_info', {}, { token: bossKey })).status === 200);
  await P.post('settings', form({ people: [row('boss', { was: 'chief', name: 'chief' })] }));
  await P.post('settings', form({ people: [row('boss', { was: 'chief', name: 'chief' }), row('kid', { was: null })] }));
  check('somebody removed and added again starts without theirs', (await tool(port, 'shell_info', {}, { token: kidKey })).status === 401);
  const kid2 = (await P.post('key', { name: 'k3', person: 'kid', levels: ['read'], days: 1 })).json.secret;
  await P.post('settings', form({ people: [row('boss', { was: 'chief', name: 'chief' }), row('kid', { was: null })] }));
  check('...also when both happen at once', (await tool(port, 'shell_info', {}, { token: kid2 })).status === 401);
  made = (await P.get('state')).json.keys[0];
  await P.post('revoke', { id: made.id });
  check('a key can be revoked', (await tool(port, 'shell_info', {}, { token: bossKey })).status === 401);
  check('restarting is for a service', (await P.post('restart')).status === 409);
  await P.post('settings', { enabled: false });
  check('and the login turned off again, keeping the rest', (await tool(port, 'shell_info')).status === 200 && JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')).people.length === 2);

  const taken = cli(home, ['--http', '--port', String(port), '--no-panel']);
  check('a taken port is an error, in words', taken.code === 1 && /is taken/.test(taken.err) && !/at Server/.test(taken.err), `${taken.code} ${taken.err.slice(-200)}`);
  srv.proc.kill();
  await until(() => srv.exit !== null);
  const alone = spawn(process.execPath, [ENTRY, 'setup', '--web', '--no-open', '--panel-port', '0'], { env: environment(home), stdio: ['ignore', 'pipe', 'ignore'] });
  started.add(alone);
  let shown = '';
  alone.stdout.on('data', (d) => { shown += d; });
  await until(() => shown.includes('Ctrl+C'));
  check('without a server there is still a panel, for the settings', /#ticket=\S+&view=settings/.test(shown), shown);
  const A = await openPanel(home);
  check('...which knows there is none', (await A.get('state')).json.server.running === false && (await A.get('settings')).status === 200);
  alone.kill();
}

async function tunnelling(dir, port) {
  const home = join(dir, 'tunnel-home');
  const stub = join(dir, 'cloudflared');
  await writeFile(stub, `#!/bin/sh\nsleep 2\necho "INF |  https://slow-lemon-rally-pine.trycloudflare.com  |" >&2\nfor i in $(seq 60); do sleep 1; done\n`, { mode: 0o755 });
  cli(home, ['setup', '--yes', '--quick-tunnel']);
  const srv = await start(home, port, ['--cloudflared', stub]);
  const P = await openPanel(home);
  const off = await P.post('settings', { enabled: false });
  cli(home, ['setup', '--disable']);
  await req(port, 'GET', '/health');
  await until(() => srv.stderr.includes('PUBLIC URL'));
  check('the login cannot be turned off under a tunnel, not even one still opening', off.status === 400 && (await tool(port, 'shell_info')).status === 401, `${off.status} ${srv.stderr.slice(-200)}`);
  srv.proc.kill();
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function service(dir, port) {
  console.log('\n--- the service ---');
  const home = join(dir, 'service-home');
  const bin = join(dir, 'bin');
  const work = join(dir, 'work');
  await mkdir(bin, { recursive: true });
  // systemd, as far as this needs it: "restart" starts the unit's program.
  await writeFile(join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(join(dir, 'calls'))}\n[ -e ${JSON.stringify(join(dir, 'no-bus'))} ] && { echo "Failed to connect to bus" >&2; exit 1; }\ncase "$*" in "--user restart"*) TERMINALMCP_HOME=${JSON.stringify(home)} PATH=/usr/bin:/bin ${JSON.stringify(process.execPath)} ${JSON.stringify(ENTRY)} service run >/dev/null 2>&1 & ;; esac\nexit 0\n`);
  await chmod(join(bin, 'systemctl'), 0o755);
  const env = { HOME: dir, PATH: `${bin}:${process.env.PATH}` };
  const run = (...args) => cli(home, ['service', ...args], { env, cwd: work });
  const unit = join(dir, '.config', 'systemd', 'user', 'terminalmcp.service');
  const pids = async () => JSON.parse(await readFile(join(home, 'service-state.json'), 'utf8'));
  const up = async () => { try { return (await req(port, 'GET', '/health')).status === 200; } catch { return false; } };

  let r = run('install', '--host', '0.0.0.0', '--port', String(port));
  check('it will not leave an open shell on the network at every start', r.code === 1 && /terminalmcp setup/.test(r.err) && !existsSync(unit), r.err);
  const exposing = join(dir, 'exposing.json');
  await writeFile(exposing, JSON.stringify({ http: { host: '0.0.0.0' } }));
  check('...however that is asked for', run('install', '--config', exposing).code === 1 && run('install', '--host=0.0.0.0', '--no-auth=1').code === 1 && cli(home, ['service', 'install'], { env: { ...env, TERMINALMCP_HTTP_HOST: '0.0.0.0' }, cwd: work }).code === 1);
  await writeFile(join(dir, 'no-bus'), '');
  r = run('install', '--port', String(port));
  check('where it cannot work it says so and leaves nothing', r.code === 1 && /Nothing was installed/.test(r.err) && !existsSync(unit) && !existsSync(join(home, 'service.json')), r.err);
  await rm(join(dir, 'no-bus'));

  // Numbers in files from before a crash, which are somebody else's now.
  const bystander = spawn('sleep', ['60']);
  started.add(bystander);
  await writeFile(join(home, 'service-state.json'), JSON.stringify({ pid: bystander.pid, child: bystander.pid }));
  await writeFile(join(home, 'service.lock'), String(bystander.pid));
  r = cli(home, ['service', 'install', '--port', String(port), '--tools', 'core', '--panel-port', '0'], { env: { ...env, TERMINALMCP_TIMEOUT_MS: '4321' }, cwd: work });
  check('a number that is somebody else\u2019s by now is left alone', bystander.exitCode === null && bystander.signalCode === null && alive(bystander.pid));
  check('installed, it runs', r.code === 0 && /Running/.test(r.out) && existsSync(unit) && await up(), r.out + r.err);
  check('...with the options it was given', /--port \d+ --tools core/.test(run('status').out));
  check('...and the variables of this program that were set', JSON.parse(await readFile(join(home, 'service.json'), 'utf8')).env.TERMINALMCP_TIMEOUT_MS === '4321' && !/WORD/.test(await readFile(join(home, 'service.json'), 'utf8')));
  await writeFile(join(dir, 'no-bus'), '');
  const unitBefore = await readFile(unit, 'utf8');
  r = run('install', '--port', '1');
  check('an install that fails leaves the one there was', r.code === 1 && /left as it was/.test(r.err) && await readFile(unit, 'utf8') === unitBefore && run('status').out.includes(String(port)), r.err);
  await rm(join(dir, 'no-bus'));
  run('start');
  check('...which still starts', await until(up));
  const first = await pids();
  process.kill(first.child, 'SIGKILL');
  check('it comes back when it dies', await until(async () => { try { return (await pids()).child !== first.child && await up(); } catch { return false; } }));
  const P = await openPanel(home);
  const before = await pids();
  await P.post('restart');
  check('the panel can start it again', await until(async () => { try { const p = await pids(); return p.child && p.child !== before.child && await up(); } catch { return false; } }));
  const next = await openPanel(home);
  check('...and a page that was open goes on', (await req(next.port, 'GET', '/api/state', { headers: P.headers })).status === 200 && next.port !== P.port);
  const two = [1, 2].map(() => spawn(process.execPath, [ENTRY, 'service', 'run'], { env: environment(home), stdio: 'ignore' }));
  two.forEach((p) => started.add(p));
  check('there is only ever one', await until(() => two.every((p) => p.exitCode === 1)));
  const last = await pids();
  process.kill(last.pid, 'SIGKILL');
  check('the server does not stay behind when the service is killed', await until(() => !alive(last.child)));
  const pair = [1, 2].map(() => spawn(process.execPath, [ENTRY, 'service', 'run'], { env: environment(home), stdio: 'ignore' }));
  pair.forEach((p) => started.add(p));
  await until(up);
  check('...nor are there two when they start at the same moment', await until(() => pair.filter((p) => p.exitCode === null).length === 1));
  r = run('stop');
  check('it stops, and stays stopped', r.code === 0 && !await up() && /running +no/.test(run('status').out), r.out + r.err);
  check('its log says what happened', /started the server/.test(run('logs').out) && /stopped/.test(run('logs', '3').out));
  r = run('uninstall');
  check('and it can be removed', r.code === 0 && !existsSync(unit) && !existsSync(join(home, 'service.json')) && /--user disable/.test(await readFile(join(dir, 'calls'), 'utf8')), r.out + r.err);
  check('a mistyped command is explained', run('instal').code === 1);
}

async function main() {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'tmcp-panel-')));
  try {
    await units(dir);
    // They share nothing, so they need not wait for each other.
    await Promise.all([
      panel(dir, BASE_PORT),
      ...(POSIX ? [tunnelling(dir, BASE_PORT + 4)] : []),
      ...(process.platform === 'linux' ? [service(dir, BASE_PORT + 5)] : []),
    ]);
  } finally {
    for (const p of started) p.kill('SIGKILL');
    await sleep(200);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  if (!POSIX || process.platform !== 'linux') console.log('  (the service was not started: that part is for Linux)');
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { failures.forEach((f) => console.log(`  - ${f}`)); process.exit(1); }
  process.exit(0);
}

main().catch((err) => { console.error('test harness crashed:', err); process.exit(1); });

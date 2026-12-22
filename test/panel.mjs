// The owner's side: the panel, the stop button, and the service. The panel can
// hand out a shell, so most of this is about who it does not answer.

import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { AuthStore } from '../src/auth/store.js';
import { createGate } from '../src/auth/gate.js';
import { summarise } from '../src/monitor.js';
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
  check('systemd: a user unit, quoted', linux.path === join('/home/a b', '.config', 'systemd', 'user', 'terminalmcp.service') && linux.content.includes('ExecStart="/opt/my node/bin/node" "/srv/50%% \\"x\\"/terminalmcp.js" service run') && linux.content.includes('Environment="TERMINALMCP_HOME=/home/a b/.terminalmcp"'), linux.content);
  check('...never the whole system', linux.install.concat(linux.start, linux.stop, linux.uninstall).every((s) => s.args[0] === '--user'));
  const mac = platformPlan({ ...o, platform: 'darwin', entry: '/srv/a&b.js' });
  check('macOS: an agent of the desktop session', mac.content.includes('<string>/srv/a&amp;b.js</string>') && mac.start[1].args.join(' ') === `bootstrap gui/501 ${mac.path}`, mac.content);
  const win = platformPlan({ ...o, platform: 'win32', node: 'C:\\Program Files\\nodejs\\node.exe', entry: "C:\\Users\\D'Amico\\t.js", home: "C:\\Users\\D'Amico\\.terminalmcp" });
  check('Windows: the user\u2019s Run key, within its 260 characters', win.install[0].args[1].startsWith('HKCU\\') && win.install[0].args[7].length < 260 && win.content.includes("'\"C:\\Users\\D''Amico\\t.js\" service run'"), win.content);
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
  const saved = await P.post('settings', form({ providers: { github: { on: true, clientId: 'id', clientSecret: 'top-secret-value' } }, people: [{ ...form().people[0], accounts: { github: 'Boss:12' } }, { name: 'kid', levels: ['read'], folders: [work], accounts: {} }] }));
  check('saving turns the login on, without a restart', saved.status === 200 && (await tool(port, 'shell_info')).status === 401, saved.text.slice(0, 300));
  const back = await P.get('settings');
  check('secrets do not come back', back.json.providers[0].hasSecret === true && !back.text.includes('top-secret-value'));
  let made = await P.post('key', { name: 'k', person: 'boss', levels: ['shell'], days: 0 });
  const bossKey = made.json.secret;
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
  await writeFile(join(dir, 'no-bus'), '');
  r = run('install', '--port', String(port));
  check('where it cannot work it says so and leaves nothing', r.code === 1 && /Nothing was installed/.test(r.err) && !existsSync(unit) && !existsSync(join(home, 'service.json')), r.err);
  await rm(join(dir, 'no-bus'));

  r = run('install', '--port', String(port), '--tools', 'core', '--panel-port', '0');
  check('installed, it runs', r.code === 0 && /Running/.test(r.out) && existsSync(unit) && await up(), r.out + r.err);
  check('...with the options it was given', /--port \d+ --tools core/.test(run('status').out));
  const first = await pids();
  process.kill(first.child, 'SIGKILL');
  check('it comes back when it dies', await until(async () => { try { return (await pids()).child !== first.child && await up(); } catch { return false; } }));
  const P = await openPanel(home);
  const before = await pids();
  await P.post('restart');
  check('the panel can start it again', await until(async () => { try { const p = await pids(); return p.child && p.child !== before.child && await up(); } catch { return false; } }));
  const next = await openPanel(home);
  check('...and a page that was open goes on', (await req(next.port, 'GET', '/api/state', { headers: P.headers })).status === 200 && next.port !== P.port);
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
    await Promise.all([panel(dir, BASE_PORT), ...(process.platform === 'linux' ? [service(dir, BASE_PORT + 3)] : [])]);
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

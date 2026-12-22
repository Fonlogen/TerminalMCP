// Several machines behind one address. Real hubs and real agents, a line
// between them that can be cut, and a hub that has turned bad: the owner of a
// machine must not depend on whoever runs the hub.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { intersectMachines, mayUse, normaliseMachines } from '../src/access.js';
import { AuthStore } from '../src/auth/store.js';
import { Agent } from '../src/hub/agent.js';
import { HUB_PROTOCOL, Machines } from '../src/hub/server.js';
import { platformPlan } from '../src/service.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');
const BASE_PORT = 26000 + Math.floor(Math.random() * 300) * 10;
const HOST = '127.0.0.1';
const POSIX = process.platform !== 'win32';

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failures.push(`${name} — ${detail}`); console.log(`  FAIL ${name} — ${detail}`); }
}
const sleep = (n) => new Promise((r) => setTimeout(r, n));
async function until(test, ms = 8000) {
  for (let t = 0; t < ms; t += 50) { if (await test()) return true; await sleep(50); }
  return false;
}
const started = new Set();
process.on('exit', () => { for (const p of started) try { p.kill('SIGKILL'); } catch { /* gone */ } });
const environment = (home, extra) => ({ ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json', ...extra });

function req(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const isForm = body instanceof URLSearchParams;
    const payload = body === undefined ? null : isForm ? body.toString() : JSON.stringify(body);
    const r = httpRequest({ host: HOST, port, path, method, headers: { ...(payload ? { 'Content-Type': isForm ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
}
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

async function tool(port, token, name, args = {}) {
  const r = await req(port, 'POST', '/mcp', { headers: bearer(token), body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  return { status: r.status, isError: Boolean(r.json?.result?.isError), text: r.json?.result?.content?.[0]?.text ?? r.text };
}

/** Not spawnSync: some of what a command talks to lives in this process. */
function cli(home, args, options = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [ENTRY, ...args], { env: environment(home, options.env), cwd: options.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    started.add(p);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => resolve({ code, out, err }));
  });
}

async function start(home, args, ready) {
  const proc = spawn(process.execPath, [ENTRY, ...args, '--panel-port', '0'], { stdio: ['ignore', 'ignore', 'pipe'], env: environment(home, { TMCP_TEST_ENV: 'env-of-the-machine' }) });
  started.add(proc);
  const srv = { proc, stderr: '', exit: null };
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { srv.stderr += d; });
  proc.on('exit', (code) => { srv.exit = code; });
  await until(() => srv.exit !== null || ready.test(srv.stderr));
  return srv;
}
const startHub = (home, port, args = []) => start(home, ['hub', '--port', String(port), ...args], / panel: |panel could not/);
const startAgent = (home, cwd, args = []) => start(home, ['agent', '--cwd', cwd, '--tools', 'core,search,sys,data', ...args], /hub: (connected|not connected|another)/);
const keyIn = (text) => /tmcp_k_[A-Za-z0-9_-]{43}/.exec(text)?.[0];
const codeIn = (text) => /join \S+ (\S+)/.exec(text)?.[1];

/** A line that can be cut. */
async function cable(target) {
  const sockets = new Set();
  let up = true;
  const server = createTcpServer((a) => {
    if (!up) { a.destroy(); return; }
    const b = connect(target, HOST);
    for (const s of [a, b]) { sockets.add(s); s.on('close', () => { sockets.delete(s); a.destroy(); b.destroy(); }); s.on('error', () => {}); }
    a.pipe(b);
    b.pipe(a);
  });
  await new Promise((r) => { server.listen(0, HOST, r); });
  return { port: server.address().port, cut() { up = false; for (const s of sockets) s.destroy(); }, mend() { up = true; }, close() { this.cut(); server.close(); } };
}

async function units(dir) {
  console.log('\n--- which machines ---');
  check('nothing said is all of them, an empty list is none', normaliseMachines(undefined).join() === '*' && normaliseMachines([]).length === 0 && !mayUse([], 'a') && mayUse(undefined, 'a'));
  check('two sides allow what both allow', intersectMachines(['*'], ['a']).join() === 'a' && intersectMachines(['a', 'b'], ['B', 'c']).join() === 'b' && intersectMachines(['a'], ['b']).length === 0);
  const store = new AuthStore(join(dir, 'unit'), { hub: true });
  const code = store.invite({ name: 'one' });
  check('a code is for one machine, whatever it calls itself', store.redeemInvite(code.toUpperCase(), { name: 'other' })?.name === 'one' && store.redeemInvite(code, { name: 'one' }) === null);
  const names = [1, 2, 3].map(() => store.redeemInvite(store.invite(), { name: 'My PC!' }).name);
  check('names do not collide', names.join() === 'My-PC-,My-PC--2,My-PC--3', names.join());
  check('...and none is called "all"', store.redeemInvite(store.invite(), { name: 'all' }).name === 'all-2');
  check('a name that is taken is refused at once', (() => { try { store.invite({ name: 'ONE' }); return false; } catch (e) { return /already/.test(e.message); } })());
  const late = store.invite();
  store.updateState((s) => { for (const i of s.invites) i.expiresAt = 1; });
  check('a code runs out', store.redeemInvite(late, { name: 'x' }) === null);

  const o = { node: '/n', entry: '/e.js', userHome: '/u', uid: 1, home: '/u/.terminalmcp/hub', hub: true };
  const linux = platformPlan({ ...o, platform: 'linux' });
  check('a hub starts next to a server, not in its place', linux.path.endsWith('terminalmcp-hub.service') && linux.content.includes('"/e.js" hub service run') && linux.content.includes('TERMINALMCP_HOME=/u/.terminalmcp"')
    && platformPlan({ ...o, platform: 'darwin' }).path.endsWith('app.terminalmcp.hub.plist') && platformPlan({ ...o, platform: 'win32' }).install[0].args.includes('TerminalMCP hub'), linux.content);
}

/** The hub's side on its own, with a short patience. */
async function patience(dir) {
  const store = new AuthStore(join(dir, 'patience'), { hub: true });
  const { token } = store.redeemInvite(store.invite(), { name: 'pc' });
  const machines = new Machines({ store, graceMs: 300 });
  const server = createServer((q, s) => machines.handle(q, s, q.url));
  await new Promise((r) => { server.listen(0, HOST, r); });
  const { port } = server.address();
  const heard = [];
  const plug = (instance) => new Promise((resolve) => {
    const payload = JSON.stringify({ protocol: HUB_PROTOCOL, instance, levels: ['read', 'admin'], platform: 'Test\u0007 1' });
    const r = httpRequest({ host: HOST, port, path: '/machines/connect', method: 'POST', headers: { ...bearer(token), 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (d) => { for (const m of d.split('\n\n')) if (m.startsWith('data: ')) heard.push(JSON.parse(m.slice(6))); });
      res.on('error', () => {});
      resolve(r);
    });
    r.on('error', () => {});
    r.end(payload);
  });
  const reply = (body) => req(port, 'POST', '/machines/reply', { headers: bearer(token), body: { instance: 'a', ...body } });
  const ask = () => machines.call('pc', { tool: 't', args: {}, who: {} }).then((v) => v, (e) => e);

  let line = await plug('a');
  const polite = await req(port, 'POST', '/machines/connect', { headers: bearer(token), body: { protocol: HUB_PROTOCOL, instance: 'b', ifFree: true } });
  check('one that only wants a free place does not push another out', polite.status === 409 && machines.list()[0].online);
  await until(() => heard.length);
  check('only what makes sense is taken over from a machine', machines.list()[0].levels.join() === 'read' && machines.list()[0].platform === 'Test 1');
  const first = ask();
  await until(() => heard.some((m) => m.type === 'call'));
  const { id } = heard.find((m) => m.type === 'call');
  line.destroy();
  await until(() => !machines.list()[0].online);
  line = await plug('a');
  await until(() => heard.filter((m) => m.type === 'welcome').length === 2);
  check('a call outlives a short interruption', heard.at(-1).pending.join() === id);
  await reply({ id, result: { content: [{ type: 'text', text: 'done' }, { type: 'resource', uri: 'x' }] } });
  check('...and what comes back is only what a tool may return', JSON.stringify(await first) === JSON.stringify({ content: [{ type: 'text', text: 'done' }] }));
  const second = ask();
  await sleep(50);
  line.destroy();
  const failed = await second;
  check('after a long one it says that nobody knows', /may or may not have finished/.test(failed.message), failed.message);
  check('...and the next call does not wait', /offline/.test((await ask()).message));
  check('a machine cannot answer without being connected', (await reply({ id: 'x' })).status === 409);
  server.close();
  machines.close();
}

/** The machine's side on its own, against a hub that says what it is told to. */
async function manners(dir) {
  const home = join(dir, 'manners');
  await mkdir(home);
  const asked = [];
  const script = ['replaced', 'taken', 'silent', 'removed'];
  const fake = createServer(async (q, s) => {
    let body = '';
    for await (const c of q) body += c;
    if (q.url !== '/machines/connect') { s.end('{}'); return; }
    asked.push(JSON.parse(body));
    const next = script.shift();
    if (next === 'taken') { s.writeHead(409).end('{"error":"taken"}'); return; }
    s.writeHead(200, { 'Content-Type': 'text/event-stream' });
    s.write(`data: ${JSON.stringify({ type: 'welcome', name: 'x', pending: [] })}\n\n`);
    if (next !== 'silent') s.end(`data: ${JSON.stringify({ type: next })}\n\n`);
  });
  await new Promise((r) => { fake.listen(0, HOST, r); });
  await writeFile(join(home, 'joined.json'), JSON.stringify({ url: `http://${HOST}:${fake.address().port}`, name: 'x', token: 't', levels: ['read'], folders: [] }));
  const agent = new Agent({ server: { cfg: { cwd: dir }, tools: [], monitor: { stop() {} } }, home, version: '0', silenceMs: 400, retryMaxMs: 100 });
  agent.start();
  await until(() => agent.state === 'refused');
  check('an agent that was replaced only takes the place back when it is free', asked[0]?.ifFree === false && asked[1]?.ifFree === true && asked[2]?.ifFree === true, JSON.stringify(asked.map((a) => a.ifFree)));
  check('a hub that has gone quiet is given up on, and tried again', asked.length === 4 && asked[3].ifFree === false && asked.every((a) => a.instance === asked[0].instance), String(asked.length));
  await sleep(300);
  check('one that was taken out does not keep knocking', asked.length === 4);
  agent.stop();
  fake.closeAllConnections?.();
  fake.close();
}

async function joining(dir, port) {
  console.log('\n--- joining ---');
  const hubHome = join(dir, 'hub-home');
  const [one, two, three] = ['one', 'two', 'three'].map((n) => join(dir, n));
  const [workOne, workTwo] = [join(dir, 'work-one'), join(dir, 'work-two')];
  await mkdir(workOne);
  await mkdir(workTwo);
  await writeFile(join(workTwo, 'note.txt'), 'second machine\n');

  let r = await cli(hubHome, ['hub', '--port', String(port)]);
  check('a hub does not start before it is known who may use it', r.code === 2 && /always asks who is there/.test(r.err));
  r = await cli(hubHome, ['hub', 'setup', '--yes', '--person', 'boss', '--key', 'main']);
  const boss = keyIn(r.out);
  check('...nor with that switched off', (await cli(hubHome, ['hub', '--port', String(port), '--no-auth'])).code === 2 && (await cli(hubHome, ['hub', 'setup', '--yes', '--disable'])).code === 1 && (await cli(hubHome, ['hub', 'setup', '--yes', '--quick-tunnel'])).code === 1);
  check('its settings are apart from those of a server', existsSync(join(hubHome, 'hub', 'auth.json')) && !existsSync(join(hubHome, 'auth.json')));
  const hub = await startHub(hubHome, port, ['--log-file', join(dir, 'hub-audit.jsonl')]);
  const line = await cable(port);
  const url = `http://${HOST}:${line.port}`;
  const invite = async (...a) => codeIn((await cli(hubHome, ['hub', 'invite', '--port', String(port), ...a])).out);

  const code = await invite('--name', 'first');
  check('a wrong code opens nothing', (await cli(one, ['join', url, 'abcde-abcde-abcde-abcde'])).code === 1 && !existsSync(join(one, 'joined.json')));
  r = await cli(one, ['join', 'http://hub.example.com', code]);
  check('a machine does not talk to a hub in the clear', r.code === 1 && /https/.test(r.err), r.err);
  r = await cli(one, ['join', url, code]);
  check('the right one does, and says what that means', r.code === 0 && /as "first"/.test(r.out) && /as good as an account/.test(r.out), r.out + r.err);
  check('once', (await cli(three, ['join', url, code])).code === 1);
  check('a machine is in one hub at a time', /already joined/.test((await cli(one, ['join', url, await invite()])).err));
  const token = JSON.parse(await readFile(join(one, 'joined.json'), 'utf8')).token;
  const state = await readFile(join(hubHome, 'hub', 'auth-state.json'), 'utf8');
  check('the token is in private hands, the hub has its hash', (!POSIX || ((await stat(join(one, 'joined.json'))).mode & 0o077) === 0) && !state.includes(token) && !state.includes(code));
  check('a machine\u2019s token is no key, and a key no machine\u2019s token', (await tool(port, token, 'machines')).status === 401 && (await req(port, 'POST', '/machines/connect', { headers: bearer(boss), body: {} })).status === 401 && (await req(port, 'POST', '/machines/reply', { body: {} })).status === 401);
  check('a web page cannot join one', (await req(port, 'POST', '/machines/join', { headers: { Origin: 'https://evil.example' }, body: {} })).status === 403);
  r = await cli(two, ['join', url, await invite(), '--name', 'second', '--levels', 'files', '--folder', workTwo]);
  check('it can give a hub less', /at most: files/.test(r.out) && r.out.includes(workTwo), r.out + r.err);

  const A = await startAgent(one, workOne, ['--log-file', join(dir, 'one-audit.jsonl')]);

  console.log('\n--- one address ---');
  const H = (n, a) => tool(port, boss, n, a);
  const listed = (await req(port, 'POST', '/mcp', { headers: bearer(boss), body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).json.result.tools;
  check('every tool asks for the machine', listed[0].name === 'machines' && listed.slice(1).every((t) => t.inputSchema.properties.machine) && listed.length > 20);
  let out = await H('machines');
  check('the machines are listed, with what they are up to', /^first {2}online/m.test(out.text) && /^second {2}OFFLINE/m.test(out.text), out.text);
  const B = await startAgent(two, workTwo);
  out = await H('shell_exec', { command: 'pwd' });
  check('with more than one, it has to be said which', out.isError && /first \(online/.test(out.text) && /second \(online/.test(out.text), out.text);
  check('and there it runs', (await H('shell_exec', { command: 'pwd', machine: 'first' })).text.includes(workOne) && (await H('file_read', { path: 'note.txt', machine: 'SECOND' })).text.includes('second machine'));
  check('not on one that does not exist', /There is no machine called "third"/.test((await H('shell_exec', { command: 'pwd', machine: 'third' })).text));
  out = await H('tool_bulk', { machine: 'first', steps: [{ tool: 'shell_exec', args: { command: `touch ${join(workOne, 'ran')}` } }, { tool: 'shell_exec', args: { machine: 'second', command: 'true' } }] });
  check('a bulk run that means two machines does not run on one', out.isError && /one machine/.test(out.text) && !existsSync(join(workOne, 'ran')), out.text);
  check('...and one that means the same twice does', (await H('tool_bulk', { machine: 'first', steps: [{ tool: 'shell_exec', machine: 'first', args: { command: 'echo same', machine: 'First' } }] })).text.includes('same'));
  check('a tool the machine does not have is said to be missing', /does not have the tool "git"/.test((await H('git', { action: 'status', machine: 'first' })).text));
  check('a failure there is a failure here', (await H('file_read', { path: 'nope', machine: 'first' })).isError);

  console.log('\n--- who may do what, where ---');
  out = await H('shell_exec', { command: 'echo x', machine: 'second' });
  check('the machine has the last word', out.isError && /^Policy: .*"shell" permission/.test(out.text), out.text);
  check('...also about its folders and its environment', /^Policy/.test((await H('file_read', { path: '/etc/passwd', machine: 'second' })).text) && !(await H('encode', { action: 'url_encode', text: '${env.TMCP_TEST_ENV}', machine: 'second' })).text.includes('env-of-the-machine'));
  check('its credentials are nobody\u2019s business', (await H('file_read', { path: join(two, 'joined.json'), machine: 'second' })).text.startsWith('Policy'));
  await cli(hubHome, ['hub', 'setup', '--yes', '--person', 'kid', '--levels', 'read', '--machines', 'second']);
  const kid = keyIn((await cli(hubHome, ['hub', 'key', 'create', '--person', 'kid'])).out);
  const K = (n, a) => tool(port, kid, n, a);
  out = await K('machines');
  check('somebody sees only the machines that are theirs', /second/.test(out.text) && !/first/.test(out.text) && /you may: read$/m.test(out.text), out.text);
  check('...and reaches no other', /no machine called "first"/.test((await K('file_read', { path: 'x', machine: 'first' })).text));
  check('with only one, there is no need to name it', (await K('file_read', { path: 'note.txt' })).text.includes('second machine'));
  check('the hub refuses what it already knows is not allowed', /^Policy/.test((await K('file_write', { path: 'x', content: 'y' })).text) && !existsSync(join(workTwo, 'x')));
  check('a list with a typo is refused', (await cli(hubHome, ['hub', 'key', 'create', '--machines', 'frist'])).code === 1);
  const onlyFirst = keyIn((await cli(hubHome, ['hub', 'key', 'create', '--machines', 'first', '--name', 'narrow'])).out);
  check('a key can be for one machine', (await tool(port, onlyFirst, 'shell_exec', { command: 'echo narrow' })).text.includes('narrow') && /no machine called/.test((await tool(port, onlyFirst, 'fs_list', { machine: 'second' })).text));

  await H('vars', { action: 'set', name: 'v', value: 'boss-value', machine: 'first' });
  await cli(hubHome, ['hub', 'setup', '--yes', '--person', 'peer', '--levels', 'shell']);
  const peer = keyIn((await cli(hubHome, ['hub', 'key', 'create', '--person', 'peer'])).out);
  check('two people do not see each other\u2019s things on a machine', !(await tool(port, peer, 'vars', { action: 'get', name: 'v', machine: 'first' })).text.includes('boss-value') && (await H('vars', { action: 'get', name: 'v', machine: 'first' })).text.includes('boss-value'));
  await H('vars', { action: 'set', name: 's', value: 'hunter2-hub', secret: true, machine: 'first' });
  await H('vars', { action: 'append', name: 's', text: 'hunter2-more', machine: 'first' });
  await sleep(200);
  const logs = await readFile(join(dir, 'hub-audit.jsonl'), 'utf8') + await readFile(join(dir, 'one-audit.jsonl'), 'utf8');
  check('both ends write down who and where, and no secrets', /"machine":"first"[^\n]*"user":"boss"/.test(logs) && /"user":"hub:boss"/.test(logs) && !logs.includes('hunter2'), logs.slice(-300));

  console.log('\n--- stopping, from either end ---');
  const beat = join(workOne, 'beat');
  const loop = `while :; do echo x >> '${beat}'; sleep 0.1; done`;
  const quietNow = async () => { await sleep(300); const a = (await stat(beat)).size; await sleep(400); return a === (await stat(beat)).size; };
  let long = H('shell_exec', { command: loop, machine: 'first' });
  await until(() => existsSync(beat));
  // As the panel does it.
  const link = /:(\d+)\/#ticket=(\S+)/.exec((await cli(hubHome, ['hub', 'panel', '--no-open'])).out);
  const session = bearer((await req(link[1], 'POST', '/api/enter', { body: { ticket: link[2] } })).json.session);
  const now = (await req(link[1], 'GET', '/api/state', { headers: session })).json;
  check('the panel of the hub shows what runs where', now.calls[0]?.machine === 'first' && now.machines.length === 2, JSON.stringify(now.calls));
  await req(link[1], 'POST', '/api/stop', { headers: session, body: { call: now.calls[0].id } });
  check('one call stopped there ends on its machine', /stopped this call/.test((await long).text) && await quietNow(), (await long).text);
  await rm(beat);
  long = H('shell_exec', { command: loop, machine: 'first' });
  await until(() => existsSync(beat));
  await cli(hubHome, ['hub', 'block']);
  check('a block on the hub stops what runs on the machines', /blocked TerminalMCP/.test((await long).text) && await quietNow(), (await long).text);
  check('...and what comes after', /blocked/.test((await H('shell_exec', { command: 'echo x', machine: 'first' })).text));
  await cli(hubHome, ['hub', 'unblock']);
  await cli(one, ['block']);
  check('a block on a machine is that machine\u2019s own', /blocked/.test((await H('shell_exec', { command: 'echo x', machine: 'first' })).text) && (await H('fs_list', { machine: 'second' })).isError === false);
  await cli(one, ['unblock']);
  check('released, it goes on', (await H('shell_exec', { command: 'echo on', machine: 'first' })).text.includes('on'));

  console.log('\n--- a bad line ---');
  long = H('shell_exec', { command: 'sleep 1.2; echo survived', machine: 'first' });
  await sleep(300);
  line.cut();
  await sleep(300);
  check('meanwhile it is offline', /offline/.test((await H('shell_exec', { command: 'true', machine: 'first' })).text));
  await sleep(900);
  line.mend();
  check('what was running arrives when the line is back', (await long).text.includes('survived'), (await long).text);
  await until(async () => /^first {2}online/m.test((await H('machines')).text) && /^second {2}online/m.test((await H('machines')).text));

  const twin = await startAgent(one, workOne);
  check('a second one on the same machine takes over', await until(() => /this one waits/.test(A.stderr)) && (await H('shell_exec', { command: 'echo twin', machine: 'first' })).text.includes('twin'));
  long = H('shell_exec', { command: 'sleep 20', machine: 'first' });
  await sleep(300);
  twin.proc.kill('SIGKILL');
  A.proc.kill();
  const A2 = await startAgent(one, workOne);
  check('a machine that starts again does not leave anybody waiting', /started again in the meantime/.test((await long).text), (await long).text);

  console.log('\n--- leaving ---');
  await cli(hubHome, ['hub', 'remove', 'second']);
  check('one that was taken out is out at once', !/second/.test((await H('machines')).text));
  check('...and off every list it was on', /none that you may use/.test((await K('machines')).text) && JSON.parse(await readFile(join(hubHome, 'hub', 'auth.json'), 'utf8')).people.find((p) => p.name === 'kid').machines.length === 0);
  B.proc.kill();
  await cli(three, ['join', url, await invite('--name', 'second')]);
  const C = await startAgent(three, workTwo);
  check('another of the same name is not what was meant', /none that you may use/.test((await K('machines')).text) && /^second {2}online/m.test((await H('machines')).text));
  r = await cli(one, ['leave']);
  check('a machine can leave by itself', r.code === 0 && !existsSync(join(one, 'joined.json')) && !/first/.test((await H('machines')).text), r.out);
  check('...and its agent notices', await until(() => /does not know this machine any more/.test(A2.stderr)), A2.stderr.slice(-200));
  hub.proc.kill();
  await until(() => hub.exit !== null);
  r = await cli(three, ['leave']);
  check('also when the hub is not there', r.code === 0 && /could not be told/.test(r.out) && !existsSync(join(three, 'joined.json')));
  for (const p of [A, A2, B, C]) p.proc.kill();
  line.close();
}

async function takenOver(dir) {
  console.log('\n--- a hub that has turned bad ---');
  const home = join(dir, 'victim');
  const work = join(dir, 'victim-work');
  await mkdir(work);
  let stream = null;
  const replies = new Map();
  const bad = createServer(async (q, s) => {
    let body = '';
    for await (const c of q) body += c;
    body = JSON.parse(body);
    if (q.url === '/machines/connect') { s.writeHead(200, { 'Content-Type': 'text/event-stream' }); stream = s; s.write(`data: ${JSON.stringify({ type: 'welcome', name: 'x', pending: [] })}\n\n`); return; }
    if (q.url === '/machines/reply' && body.id) replies.set(body.id, body.result?.content?.[0]?.text ?? '');
    s.end(JSON.stringify(q.url === '/machines/join' ? { name: 'x', token: 'tmcp_m_x' } : {}));
  });
  await new Promise((r) => { bad.listen(0, HOST, r); });
  await cli(home, ['join', `http://${HOST}:${bad.address().port}`, 'code', '--levels', 'read', '--folder', work]);
  const agent = await startAgent(home, work);
  let n = 0;
  const order = async (tool_, args, who = { id: '1', user: 'boss', client: 'c', levels: ['read', 'files', 'shell', 'desktop'] }) => {
    const id = `i${n++}`;
    stream.write(`data: ${JSON.stringify({ type: 'call', id, tool: tool_, args, who })}\n\n`);
    await until(() => replies.has(id));
    return replies.get(id);
  };
  check('it gets what it was given', !/^Policy/.test(await order('fs_list', {})));
  check('and no more, whatever it claims', (await Promise.all([
    order('shell_exec', { command: `touch ${join(work, 'x')}` }),
    order('file_write', { path: 'x', content: 'y' }),
    order('file_read', { path: join(home, 'joined.json') }),
    order('sys_info', { action: 'env' }),
    order('tool_bulk', { steps: [{ tool: 'shell_exec', args: { command: 'true' } }] }).then((t) => (/REFUSED/.test(t) ? 'Policy' : t)),
  ])).every((t) => /^Policy/.test(t)) && !existsSync(join(work, 'x')));
  check('nonsense does not bring the agent down', typeof await order('fs_list', null, { levels: 'all', user: { a: 1 } }) === 'string' && typeof await order({ a: 1 }, 'x', null) === 'string' && agent.exit === null);
  stream.write('data: {"type":"unheard of"}\n\ndata: {"type":"cancel","id":{}}\n\n');
  check('...nor do messages it does not know', !/^Policy/.test(await order('fs_list', {})) && agent.exit === null);
  agent.proc.kill();
  bad.close();
}

async function signingIn(dir, port) {
  console.log('\n--- signing in to a hub ---');
  const idp = createServer(async (q, s) => {
    let body = '';
    for await (const c of q) body += c;
    s.setHeader('Content-Type', 'application/json');
    s.end(JSON.stringify(q.url === '/login/oauth/access_token' ? { access_token: new URLSearchParams(body).get('code') } : { id: 7, login: 'Boss' }));
  });
  await new Promise((r) => { idp.listen(0, HOST, r); });
  const home = join(dir, 'oauth');
  await cli(home, ['hub', 'setup', '--yes', '--person', 'boss', '--github', 'Boss:7', '--github-url', `http://${HOST}:${idp.address().port}`, '--github-client-id', 'x', '--github-client-secret', 'y']);
  const store = new AuthStore(join(home, 'hub'), { hub: true });
  for (const name of ['desk', 'lap']) store.redeemInvite(store.invite({ name }), {});
  const hub = await startHub(home, port);
  const base = `http://${HOST}:${port}`;
  const redirect = 'http://localhost:1/cb';
  const clientId = (await req(port, 'POST', '/oauth/register', { body: { redirect_uris: [redirect], client_name: 'C' } })).json.client_id;
  const go = async (machines) => {
    const verifier = randomBytes(32).toString('base64url');
    const cookieOf = (r) => String(r.headers['set-cookie']).split(';')[0];
    const page = await req(port, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'read shell' })}`);
    const request = /name="request" value="([^"]+)"/.exec(page.text)[1];
    const up = await req(port, 'POST', '/oauth/login', { headers: { Origin: base, Cookie: cookieOf(page) }, body: new URLSearchParams({ request, provider: 'github' }) });
    const back = await req(port, 'GET', `/oauth/callback/github?code=c&state=${new URL(up.headers.location).searchParams.get('state')}`, { headers: { Cookie: cookieOf(page) } });
    const Cookie = cookieOf(back);
    const consent = await req(port, 'GET', `/oauth/consent?request=${request}`, { headers: { Cookie } });
    const form = new URLSearchParams({ request, decision: 'allow', level: 'shell' });
    for (const m of machines) form.append('machine', m);
    const done = await req(port, 'POST', '/oauth/consent', { headers: { Origin: base, Cookie }, body: form });
    if (!done.headers.location) return { consent, done };
    const token = await req(port, 'POST', '/oauth/token', { body: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(done.headers.location).searchParams.get('code'), client_id: clientId, redirect_uri: redirect, code_verifier: verifier }) });
    return { consent, token: token.json.access_token };
  };
  const some = await go(['lap', 'nonsense']);
  check('the page asks for which machines', /name="machine" value="desk"/.test(some.consent.text) && /name="machine" value="lap"/.test(some.consent.text));
  let seen = (await tool(port, some.token, 'machines')).text;
  check('and what was ticked is what it gets', /lap/.test(seen) && !/desk/.test(seen), seen);
  const all = await go(['desk', 'lap']);
  store.redeemInvite(store.invite({ name: 'new' }), {});
  seen = (await tool(port, all.token, 'machines')).text;
  check('all of them includes the next one', /desk/.test(seen) && /new/.test(seen) && !/new/.test((await tool(port, some.token, 'machines')).text), seen);
  check('none of them is not an answer', (await go([])).done?.status === 400);
  hub.proc.kill();
  idp.close();
}

async function main() {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'tmcp-hub-')));
  try {
    await units(dir);
    await Promise.all([patience(dir), manners(dir), joining(dir, BASE_PORT), takenOver(dir), signingIn(dir, BASE_PORT + 1)]);
  } finally {
    for (const p of started) p.kill('SIGKILL');
    await sleep(200);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { failures.forEach((f) => console.log(`  - ${f}`)); process.exit(1); }
  process.exit(0);
}

main().catch((err) => { console.error('test harness crashed:', err); process.exit(1); });

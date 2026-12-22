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
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { intersectMachines, levelsOn, limitRights, mayUse, normaliseMachines } from '../src/access.js';
import { AuthStore, whoIs } from '../src/auth/store.js';
import { Authenticator } from '../src/auth/index.js';
import { Agent } from '../src/hub/agent.js';
import { loadConfig } from '../src/config.js';
import { HUB_PROTOCOL, HubServer, Machines } from '../src/hub/server.js';
import { isQuick, tester, within } from '../src/regex.js';
import { looksLike, platformPlan } from '../src/service.js';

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

async function start(home, args, ready, env = {}) {
  const proc = spawn(process.execPath, [ENTRY, ...args, '--panel-port', '0'], { stdio: ['ignore', 'ignore', 'pipe'], env: environment(home, { TMCP_TEST_ENV: 'env-of-the-machine', ...env }) });
  started.add(proc);
  const srv = { proc, stderr: '', exit: null };
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { srv.stderr += d; });
  proc.on('exit', (code) => { srv.exit = code; });
  await until(() => srv.exit !== null || ready.test(srv.stderr));
  return srv;
}
const startHub = (home, port, args = []) => start(home, ['hub', '--port', String(port), ...args], / panel: |panel could not/);
const startAgent = (home, cwd, args = []) => start(home, ['agent', '--cwd', cwd, '--tools', 'core,search,sys,data,watch', ...args], /hub: (connected|not connected|another)/);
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

  // Two organizations at once.
  const orgs = (list) => ({ people: [], orgs: list.map((x) => ({ provider: 'github', folders: [], ...x })) });
  const both = whoIs(orgs([{ org: 'staff', levels: ['read'], machines: ['prod'] }, { org: 'interns', levels: ['shell'], machines: ['sandbox'] }]), { provider: 'github', id: 1, orgs: ['staff', 'interns'] });
  const rights = limitRights(both.rules, { levels: ['shell'], machines: ['*'] });
  check('two organizations do not add up to more than each', levelsOn(rights, 'prod').join() === 'read' && levelsOn(rights, 'SANDBOX').includes('shell') && !levelsOn(rights, 'other').length);
  check('...and a key narrows both', levelsOn(limitRights(both.rules, { levels: ['read'], machines: ['sandbox'] }), 'prod').length === 0 && levelsOn(limitRights(both.rules, { levels: ['read'], machines: ['sandbox'] }), 'sandbox').join() === 'read');
  const [look, change] = [join(dir, 'look'), join(dir, 'change')];
  const plain = new Authenticator({ store: new AuthStore(join(dir, 'unit-plain')) });
  const reach = plain._reach([{ levels: ['read'], folders: [look] }, { levels: ['files'], folders: [change] }], { levels: ['files'] });
  check('...nor do the folders of a server without a hub', reach.levels.includes('files') && reach.writable.join() === change && !('writable' in plain._reach([{ levels: ['read'], folders: [look] }, { levels: ['shell'], folders: [] }], { levels: ['files'] })));

  const hub = new HubServer(loadConfig({ files: [], overrides: { varsFile: join(dir, 'not-the-hubs.json') } }), undefined, { store });
  const passed_ = [];
  hub.machines.close();
  Object.assign(hub.machines, {
    list: () => ['prod', 'sandbox', 'secret'].map((name) => ({ name, online: true, platform: 'x', cwd: '/', levels: ['shell'], busy: 0 })),
    call: async (name, c) => { passed_.push([name, c.who.levels.join()]); return { out: { content: [{ type: 'text', text: 'ran' }] } }; },
  });
  const mia = hub.viewFor({ id: '1', user: 'mia', client: 'c', via: 'key', levels: ['read', 'files', 'shell'], rights });
  const said = await Promise.all(['prod', 'sandbox', 'secret'].map(async (machine) => (await mia.call('shell_exec', { command: 'x', machine })).content[0].text));
  check('...which the hub looks at before anything is sent', /^Policy/.test(said[0]) && said[1] === 'ran' && /no machine called/.test(said[2]) && JSON.stringify(passed_) === '[["sandbox","read,files,shell"]]', JSON.stringify([said, passed_]));
  check('a hub has no file for variables', hub.cfg.varsFile === null);

  const t0 = Date.now();
  const gaveUp = (fn) => { try { fn(); return false; } catch (e) { return /takes too long/.test(e.message); } };
  check('a pattern that never ends is ended', gaveUp(() => within(150, () => /^(a+)+$/.test(`${'a'.repeat(40)}b`))) && gaveUp(() => tester(/^(x*)*$/, 150)(`${'x'.repeat(40)}y`)) && Date.now() - t0 < 1500);
  check('...also one that is only slow when a match may begin anywhere', !isQuick(/a.*b/, 20000) && isQuick(/^a.*b/, 20000) && isQuick(/plain/, 2e6) && !isQuick(/^(a|b)+$/, 30));
  const ways = '(a|a)'.repeat(33);
  check('...or that only chooses, but often', !isQuick(new RegExp(`^${ways}b`), 40) && gaveUp(() => tester(new RegExp(`^${ways}b`), 150)('a'.repeat(40))) && !isQuick(/^a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?a?$/, 30));
  const many = tester(/^(a|b|ab)*$/, 60);
  const from = Date.now();
  let tries = 0;
  for (; tries < 200; tries++) try { many(`${'ab'.repeat(18)}c`); } catch { /* one after the other */ }
  check('many that are slow are not allowed the time of each', Date.now() - from < 2500, `${Date.now() - from} ms`);
  check('...while the globs people write stay quick', [/^(?:.*\/)?src\/.*$/, /^src\/(?:.*\/)?[^/]*\.(?:js|ts)$/].every((re) => isQuick(re, 80)));
  check('...and ordinary ones are not', tester(/^[^/]*\.js$/)('a.js') && within(100, () => 'a1b22'.match(/\d+/g)).length === 2);

  const o = { node: '/n', entry: '/e.js', userHome: '/u', uid: 1, home: '/u/.terminalmcp/hub', hub: true };
  const linux = platformPlan({ ...o, platform: 'linux' });
  check('a hub starts next to a server, not in its place', linux.path.endsWith('terminalmcp-hub.service') && linux.content.includes('"/e.js" hub service run') && linux.content.includes('TERMINALMCP_HOME=/u/.terminalmcp"')
    && platformPlan({ ...o, platform: 'darwin' }).path.endsWith('app.terminalmcp.hub.plist') && platformPlan({ ...o, platform: 'win32' }).install[0].args.includes('TerminalMCP hub'), linux.content);

  // A number left behind by a crash can be the other service's by now.
  const posing = (...words) => { const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '/x/terminalmcp.js', ...words], { stdio: 'ignore' }); started.add(p); return p; };
  const [ofHub, ofServer] = [posing('hub', 'service', 'run'), posing('service', 'run')];
  await sleep(300);
  check('the service of a hub and that of a server are not taken for each other', looksLike(true).isSupervisor(ofHub.pid) && !looksLike(false).isSupervisor(ofHub.pid) && looksLike(false).isSupervisor(ofServer.pid) && !looksLike(true).isSupervisor(ofServer.pid));
  ofHub.kill();
  ofServer.kill();
}

/** The hub's side on its own, with a short patience. */
async function patience(dir) {
  const store = new AuthStore(join(dir, 'patience'), { hub: true });
  let { token } = store.redeemInvite(store.invite(), { name: 'pc' });
  const notes = [];
  const machines = new Machines({ store, graceMs: 300, note: (_, text) => notes.push(text) });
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
  const reply = ({ id, ...body }) => req(port, 'POST', '/machines/reply', { headers: { ...bearer(token), 'X-TerminalMCP-Instance': 'a', ...(id ? { 'X-TerminalMCP-Call': id } : {}) }, body });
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
  check('...and what comes back is only what a tool may return', JSON.stringify((await first).out) === JSON.stringify({ content: [{ type: 'text', text: 'done' }] }));
  check('an answer nobody waits for is not even read', (await reply({ id, result: {} })).status === 404);
  const second = ask();
  await sleep(50);
  line.destroy();
  await until(() => !machines.list()[0].online);
  check('a second program does not slip into the gap', (await req(port, 'POST', '/machines/connect', { headers: bearer(token), body: { protocol: HUB_PROTOCOL, instance: 'b', ifFree: true } })).status === 409);
  const failed = await second;
  check('after a long one it says that nobody knows', /may or may not have finished/.test(failed.message), failed.message);
  check('...and the next call does not wait', /offline/.test((await ask()).message));
  // Taken out, and another one in under its name, before anybody could notice.
  line = await plug('a');
  store.removeMachine('pc');
  const next = store.redeemInvite(store.invite({ name: 'pc' }), {});
  const sent = heard.length;
  const meant = await ask();
  await sleep(100);
  check('a call for the new machine of a name does not go to the old one', /offline/.test(meant.message) && !heard.slice(sent).some((m) => m.type === 'call') && heard.at(-1).type === 'removed', `${meant.message} ${JSON.stringify(heard.slice(sent))}`);
  ({ token } = next);

  // Seen from the panel, and from the disk, a bad line is not worth a book.
  const before = notes.length;
  for (let i = 0; i < 12; i++) (await plug(`n${i}`)).destroy();
  const many = await Promise.all([1, 2, 3].map(() => req(port, 'POST', '/machines/connect', { headers: bearer(token), body: {} })));
  check('a machine that keeps connecting is slowed down', many.some((x) => x.status === 429) && notes.slice(before).filter((x) => x === 'connected').length <= 1, notes.join());
  check('a machine cannot answer without being connected', (await reply({ id: 'x' })).status === 409);
  // One that stops reading: what it does not take must not pile up here.
  const deaf = store.redeemInvite(store.invite(), { name: 'deaf' });
  const small = new Machines({ store, maxBodyBytes: 256 * 1024 });
  const front = createServer((q, s) => small.handle(q, s, q.url));
  await new Promise((r) => { front.listen(0, HOST, r); });
  const socket = connect(front.address().port, HOST);
  const hello = JSON.stringify({ protocol: HUB_PROTOCOL, instance: 'd' });
  socket.on('error', () => {});
  socket.write(`POST /machines/connect HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${deaf.token}\r\nContent-Length: ${hello.length}\r\n\r\n${hello}`);
  socket.pause();
  await until(() => small.list().find((m) => m.name === 'deaf').online);
  const big = 'x'.repeat(1024 * 1024);
  const calls = [];
  for (let i = 0; i < 40; i++) { calls.push(small.call('deaf', { tool: 't', args: { big }, who: {} }).catch((e) => e.message)); await sleep(2); }
  check('a machine that does not read is let go', /does not keep up|offline/.test(await calls.at(-1)), String(await calls.at(-1)).slice(0, 200));
  small.close();
  socket.destroy();
  front.closeAllConnections?.();
  front.close();
  server.closeAllConnections?.();
  server.close();
  machines.close();
}

/** The machine's side on its own, against a hub that says what it is told to. */
async function manners(dir) {
  const home = join(dir, 'manners');
  await mkdir(home);
  const asked = [];
  const ended = [];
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
  const agent = new Agent({ server: { cfg: { cwd: dir }, tools: [], monitor: { stop() {} }, stopEverything: (o) => ended.push(o) }, home, version: '0', silenceMs: 1500, retryMaxMs: 100, lookMs: 50 });
  // With memory being collected all the while: then an aborted request does
  // not always tell those who wait for it.
  setFlagsFromString('--expose-gc');
  const collecting = setInterval(runInNewContext('gc'), 15);
  agent.start();
  await until(() => agent.state === 'refused');
  clearInterval(collecting);
  check('an agent that was replaced only takes the place back when it is free', asked[0]?.ifFree === false && asked[1]?.ifFree === true && asked[2]?.ifFree === true, JSON.stringify(asked.map((a) => a.ifFree)));
  check('a hub that has gone quiet is given up on, and tried again', asked.length === 4 && asked[3].ifFree === false && asked.every((a) => a.instance === asked[0].instance), String(asked.length));
  await sleep(300);
  check('one that was taken out does not keep knocking', asked.length === 4);
  check('whoever the hub cannot reach any more, it leaves nothing running for', ended.length >= 2 && ended.every((e) => e.leftover && e.whose('hub:x') && !e.whose('local')));
  script.push('silent');
  await writeFile(join(home, 'joined.json'), JSON.stringify({ url: `http://${HOST}:${fake.address().port}`, name: 'x', token: 'new', levels: ['read'], folders: [] }));
  check('joining again is noticed without a restart', await until(() => asked.length >= 5));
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
  const hub = await startHub(hubHome, port, ['--log-file', join(dir, 'hub-audit.jsonl'), '--max-body-bytes', '2000000']);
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
  r = await cli(two, ['join', url, code, '--folder', workTwo]);
  check('a folder that would limit nothing is not accepted in silence', r.code === 1 && /limits nothing/.test(r.err), r.err);
  r = await cli(two, ['join', url, await invite(), '--name', 'second', '--levels', 'files', '--folder', workTwo]);
  check('it can give a hub less', /at most: files/.test(r.out) && r.out.includes(workTwo), r.out + r.err);

  const A = await startAgent(one, workOne, ['--log-file', join(dir, 'one-audit.jsonl')]);

  console.log('\n--- one address ---');
  const H = (n, a) => tool(port, boss, n, a);
  const begun = await H('shell_exec', { command: 'KEPT=yes; cd /', session: 'new', machine: 'first' });
  const kept = /session=(\w+)/.exec(begun.text)?.[1];
  check('a shell session is on the machine it was started on', (await H('shell_exec', { command: 'echo "$KEPT $PWD"', session: kept, machine: 'first' })).text.includes('yes /'), begun.text);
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
  out = await H('tool_bulk', { machine: 'first', steps: [{ tool: 'shell_bulk', args: { steps: ['true', { command: `touch ${join(workOne, 'deep')}`, machine: 'second' }] } }] });
  check('...however deep it says so', out.isError && /steps\[0\]\.steps\[1\] is for "second"/.test(out.text) && !existsSync(join(workOne, 'deep')), out.text);
  check('...and one that means the same twice does', (await H('tool_bulk', { machine: 'first', steps: [{ tool: 'shell_exec', machine: 'first', args: { command: 'echo same', machine: 'First' } }] })).text.includes('same'));
  check('a tool the machine does not have is said to be missing', /does not have the tool "git"/.test((await H('git', { action: 'status', machine: 'first' })).text));
  out = await H('shell_exec', { command: "head -c 3000000 /dev/zero | tr '\\0' x", max_output_bytes: 4000000, machine: 'first' });
  check('a result that is too large is said to be, and does not hang', out.isError && /too large to pass on/.test(out.text), out.text.slice(0, 200));
  check('a machine is named, not described', (await H('shell_exec', { command: 'pwd', machine: ['first'] })).isError);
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
  r = await cli(hubHome, ['hub', 'key', 'create', '--machine', 'first']);
  check('so is an option that does not exist, or has no value', r.code === 1 && /mean --machines/.test(r.err) && (await cli(hubHome, ['hub', 'key', 'create', '--machines'])).code === 1, r.err);
  check('a list with a typo is refused', (await cli(hubHome, ['hub', 'key', 'create', '--machines', 'frist'])).code === 1);
  r = await cli(hubHome, ['hub', 'key', 'create', '--machines', 'first', '--name', 'narrow']);
  const onlyFirst = keyIn(r.out);
  check('what a key is for is said, then and later', /desktop on first$/m.test(r.out) && /narrow — boss: .* on first;/.test((await cli(hubHome, ['hub', 'key', 'list'])).out), r.out);
  check('a key can be for one machine', (await tool(port, onlyFirst, 'shell_exec', { command: 'echo narrow' })).text.includes('narrow') && /no machine called/.test((await tool(port, onlyFirst, 'fs_list', { machine: 'second' })).text));

  await H('vars', { action: 'set', name: 'v', value: 'boss-value', machine: 'first' });
  await cli(hubHome, ['hub', 'setup', '--yes', '--person', 'peer', '--levels', 'shell']);
  const peer = keyIn((await cli(hubHome, ['hub', 'key', 'create', '--person', 'peer'])).out);
  check('two people do not see each other\u2019s things on a machine', !(await tool(port, peer, 'vars', { action: 'get', name: 'v', machine: 'first' })).text.includes('boss-value') && (await H('vars', { action: 'get', name: 'v', machine: 'first' })).text.includes('boss-value'));
  await H('vars', { action: 'set', name: 's', value: 'hunter2-hub', secret: true, machine: 'first' });
  await H('vars', { action: 'append', name: 's', text: 'hunter2-more', machine: 'first' });
  await H('file_read', { path: '/nope/${vars.s}', machine: 'first' });
  await sleep(200);
  const logs = await readFile(join(dir, 'hub-audit.jsonl'), 'utf8') + await readFile(join(dir, 'one-audit.jsonl'), 'utf8');
  check('both ends write down who and where, and no secrets', /"machine":"first"[^\n]*"user":"boss"/.test(logs) && /"user":"hub:boss"/.test(logs) && !logs.includes('hunter2'), logs.slice(-300));

  console.log('\n--- stopping, from either end ---');
  const beat = join(workOne, 'beat');
  // Ends by itself in the end, should this program not get to see to it.
  const loop = `for i in $(seq 300); do echo x >> '${beat}'; sleep 0.1; done`;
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
  const quietly = [join(workOne, 'beat-job'), join(workOne, 'beat-left')];
  await H('shell_exec_async', { command: loop.replace(beat, quietly[0]), machine: 'first' });
  await H('shell_exec', { command: `(${loop.replace(beat, quietly[1])}) >/dev/null 2>&1 &`, machine: 'first' });
  await H('watch', { action: 'start', path: '.', recursive: false, machine: 'first' });
  await until(() => [beat, ...quietly].every((f) => existsSync(f)));
  r = await cli(hubHome, ['hub', 'block']);
  check('it says how to release it', /terminalmcp hub unblock/.test(r.out), r.out);
  check('a block on the hub stops what runs on the machines', /blocked TerminalMCP/.test((await long).text) && await quietNow(), (await long).text);
  const sizes = () => Promise.all(quietly.map(async (f) => (await stat(f)).size));
  const then = await sizes();
  await sleep(400);
  check('...in the background as well', (await sizes()).join() === then.join());
  check('...and what comes after', /hub unblock/.test((await H('shell_exec', { command: 'echo x', machine: 'first' })).text));
  await cli(hubHome, ['hub', 'unblock']);
  const left = [(await H('watch', { action: 'list', machine: 'first' })).text, (await H('shell_job', { action: 'list', machine: 'first' })).text];
  check('nothing of it is left', /No active watchers/.test(left[0]) && !/running/.test(left[1]), left.join(' | '));
  await cli(one, ['block']);
  check('a block on a machine is that machine\u2019s own', /blocked/.test((await H('shell_exec', { command: 'echo x', machine: 'first' })).text) && (await H('fs_list', { machine: 'second' })).isError === false);
  await cli(one, ['unblock']);
  check('released, it goes on', (await H('shell_exec', { command: 'echo on', machine: 'first' })).text.includes('on'));

  const brief = keyIn((await cli(hubHome, ['hub', 'key', 'create', '--name', 'brief'])).out);
  const id = /([0-9a-f]{8}) {2}brief/.exec((await cli(hubHome, ['hub', 'key', 'list'])).out)[1];
  long = tool(port, brief, 'shell_exec', { command: 'sleep 15; echo finished', machine: 'first' });
  await sleep(300);
  await cli(hubHome, ['hub', 'key', 'revoke', id]);
  check('a revoked key does not get to finish either', await Promise.race([long.then((x) => !/finished/.test(x.text)), sleep(4000).then(() => false)]));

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
  await H('shell_exec', { command: `echo here > ${join(workOne, 'mark')}`, machine: 'first' });
  long = H('watch', { action: 'start', path: '.', recursive: false, machine: 'second' }).then((x) => H('watch', { action: 'poll', watch_id: /watch\d+/.exec(x.text)?.[0], wait_ms: 15000, machine: 'second' }));
  await sleep(400);
  await cli(hubHome, ['hub', 'remove', 'second']);
  check('one that was taken out is out at once', !/second/.test((await H('machines')).text));
  const ending = await Promise.race([long.then((x) => x.text), sleep(3000).then(() => 'still running')]);
  check('...also for what is running there', /removed from the hub/.test(ending), ending);
  check('...and off every list it was on', /none that you may use/.test((await K('machines')).text) && JSON.parse(await readFile(join(hubHome, 'hub', 'auth.json'), 'utf8')).people.find((p) => p.name === 'kid').machines.length === 0);
  await cli(three, ['join', url, await invite('--name', 'second')]);
  out = await H('file_read', { path: 'note.txt', machine: 'second' });
  check('the next one of that name does not stand for the old one', out.isError && /offline/.test(out.text) && /^second {2}OFFLINE/m.test((await H('machines')).text), out.text);
  B.proc.kill();
  const C = await startAgent(three, workTwo);
  check('another of the same name is not what was meant', /none that you may use/.test((await K('machines')).text) && /^second {2}online/m.test((await H('machines')).text));
  r = await cli(one, ['leave']);
  check('a machine can leave by itself', r.code === 0 && !existsSync(join(one, 'joined.json')) && !/first/.test((await H('machines')).text), r.out);
  check('...and its agent notices', await until(() => /left http.*has been stopped/.test(A2.stderr)), A2.stderr.slice(-200));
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
  const answered = { pings: 0 };
  let r = null;
  const bad = createServer(async (q, s) => {
    let body = '';
    for await (const c of q) body += c;
    body = JSON.parse(body);
    if (q.url === '/machines/connect') { s.writeHead(200, { 'Content-Type': 'text/event-stream' }); stream = s; s.write(`data: ${JSON.stringify({ type: 'welcome', name: 'x\nFAKE line\u001b[2J\u0007', pending: [] })}\n\n`); return; }
    const call = q.headers['x-terminalmcp-call'];
    if (q.url === '/machines/reply') { if (call === undefined) answered.pings++; else replies.set(call, body.result?.content?.[0]?.text ?? ''); }
    // Keeps the line open whatever it is told, and has nothing good to say.
    if (q.url === '/machines/leave') { s.writeHead(500).end('{"error":"no"}'); return; }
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
  const text = `${'a'.repeat(60)}b`;
  await writeFile(join(work, 'long.txt'), text);
  await writeFile(join(work, `${'a'.repeat(60)}b.txt`), '');
  const from = Date.now();
  const slow = await Promise.all([
    order('search_text', { pattern: '^(a+)+$' }),
    order('file_read', { path: 'long.txt', match: '^(a+)+$' }),
    order('search_files', { name: '^(a+)+$' }),
    order('tool_bulk', { steps: [{ tool: 'fs_list', when: `matches("${text}", "^(a+)+$")` }] }),
  ]);
  check('nor does a pattern that never ends', slow.every((t) => /takes too long/.test(t)) && Date.now() - from < 8000, `${Date.now() - from} ms: ${slow.map((t) => t.slice(0, 60)).join(' | ')}`);

  const memory = async () => Number(/VmRSS:\s+(\d+)/.exec(await readFile(`/proc/${agent.proc.pid}/status`, 'utf8'))?.[1]) / 1024;
  if (process.platform === 'linux') {
    const pings = answered.pings;
    stream.write('data: {"type":"ping"}\n\n'.repeat(30000));
    await order('fs_list', {});
    check('a flood of pings gets few answers', answered.pings - pings < 2000 && await memory() < 400, `${answered.pings - pings}, ${await memory()} MB`);
    const value = 'v'.repeat(900 * 1024);
    let full = '';
    for (let i = 0; i < 12 && !/together/.test(full); i++) {
      full = (await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((k) => order('vars', { action: 'set', name: `n${k}`, value }, { id: `u${i}`, user: `made-up-${i}`, client: 'c', levels: ['read'] })))).join();
    }
    check('nor can it fill the memory with people it makes up', /may keep here together/.test(full), full.slice(0, 200));
  }
  const id = 'twice-1';
  stream.write(`data: ${JSON.stringify({ type: 'call', id, tool: 'watch', args: { action: 'start', path: '.', recursive: false }, who: { id: 'w', user: 'w', levels: ['read'] } })}\n\n`.repeat(2));
  await until(() => replies.has(id));
  await sleep(100);
  check('the same call twice runs once', (await order('watch', { action: 'list' }, { id: 'w', user: 'w', levels: ['read'] })).trim().split('\n').length === 1);

  // It does not care what "leave" tells it, and keeps the line open.
  r = await cli(home, ['leave']);
  const later = `i${n++}`;
  if (!stream.destroyed) stream.write(`data: ${JSON.stringify({ type: 'call', id: later, tool: 'fs_list', args: {}, who: { id: '1', user: 'boss', client: 'c', levels: ['read'] } })}\n\n`);
  check('leaving does not depend on the hub', r.code === 0 && await until(() => /what was running for it has been stopped/.test(agent.stderr)) && stream.destroyed !== false && !replies.has(later), agent.stderr.slice(-300));
  await sleep(300);
  check('...and what it still asks for is not done', !replies.has(later) && agent.exit === null);
  check('what a hub says does not reach the terminal as it is', !/[\x1b\x07]/.test(agent.stderr) && !/^FAKE/m.test(agent.stderr) && /FAKE/.test(agent.stderr), JSON.stringify(agent.stderr.slice(0, 400)));
  agent.proc.kill();
  bad.closeAllConnections?.();
  bad.close();
}

/** What a hub cannot do, and what must not get lost between it and a server next to it. */
async function nextDoor(dir, port) {
  const home = join(dir, 'next-door');
  await cli(home, ['hub', 'setup', '--yes', '--key', 'k']);
  for (const [args, env] of [[['--read-only']], [['--allowed-root', dir]], [[], { TERMINALMCP_READ_ONLY: '1' }]]) {
    const r = await cli(home, ['hub', '--port', String(port), ...args], { env });
    check(`a hub does not pretend to apply ${args[0] ?? 'TERMINALMCP_READ_ONLY'}`, r.code === 2 && /runs nothing itself/.test(r.err), r.err);
  }
  await mkdir(join(home, 'hub'), { recursive: true });
  await writeFile(join(home, 'hub', 'config.json'), '{ "timeoutMs": 60000 }');
  let r = await cli(home, ['hub', 'invite'], { env: { TERMINALMCP_CONFIG: join(home, 'hub', 'config.json') } });
  check('a config file does not change the port by not mentioning it', /127\.0\.0\.1:8790 /.test(r.out), r.out);

  const file = join(dir, 'shared-vars.json');
  const saved = JSON.stringify({ version: 1, vars: { keep: { value: 'me' } } });
  await writeFile(file, saved);
  const hub = await start(home, ['hub', '--port', String(port)], / panel: /, { TERMINALMCP_VARS_FILE: file });
  await writeFile(file, saved.replace('me', 'newer'));
  r = await cli(home, ['hub', 'invite']);
  check('the address that is printed is that of the hub that runs', r.out.includes(`127.0.0.1:${port} `), r.out);
  hub.proc.kill();
  await until(() => hub.exit !== null);
  check('a hub leaves the variables of a server alone', (await readFile(file, 'utf8')).includes('newer'));

  // Permissions that were narrowed stay that way when something else changes.
  const store = new AuthStore(join(home, 'hub'), { hub: true });
  for (const name of ['prod', 'sandbox']) store.redeemInvite(store.invite({ name }), {});
  await cli(home, ['hub', 'setup', '--yes', '--org', 'github:interns', '--org-levels', 'shell', '--org-machines', 'sandbox', '--github-client-id', 'x', '--github-client-secret', 'y']);
  await cli(home, ['hub', 'setup', '--yes', '--org', 'github:interns', '--org-levels', 'files']);
  const [rule] = store.settings().orgs;
  check('changing one thing about an organization does not widen another', rule.levels.join() === 'files' && rule.machines.join() === 'sandbox', JSON.stringify(rule));

  // A code issued for one machine is not one for the next of its name.
  const auth = new Authenticator({ store });
  const hashes = auth._hashesOf(['sandbox']);
  store.removeMachine('sandbox');
  store.redeemInvite(store.invite({ name: 'sandbox' }), {});
  check('a machine is known by more than its name', hashes.sandbox && auth._hashesOf(['sandbox']).sandbox !== hashes.sandbox);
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
    await Promise.all([patience(dir), manners(dir), joining(dir, BASE_PORT), takenOver(dir), signingIn(dir, BASE_PORT + 1), nextDoor(dir, BASE_PORT + 2)]);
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

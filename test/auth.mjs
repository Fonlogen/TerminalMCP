// Authentication: access keys, the whole OAuth dance against a stand-in for
// GitHub/ErvisioRepo, permission levels, isolation between accounts, and the
// Origin check that applies with or without any of it. Spawns the real server.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { LEVELS, assertAllowed, expandLevels, filterTools, intersectLevels, requiredLevel } from '../src/access.js';
import { ClientDirectory, isMetadataUrl, isPublicAddress, redirectMatches, registerClient, validRedirect } from '../src/auth/clients.js';
import { AuthStore, parsePublicUrl, validateSettings } from '../src/auth/store.js';
import { overlaps } from '../src/guards.js';
import { originAllowed } from '../src/http.js';
import { buildToolset } from '../src/tools/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');
const BASE_PORT = 19700 + Math.floor(Math.random() * 200) * 10;
const HOST = '127.0.0.1';
const POSIX = process.platform !== 'win32';

let passed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok  ${name}`); } else { failures.push(`${name} — ${detail}`); console.log(`  FAIL ${name} — ${detail}`); }
}
const throws = (fn, re = /./) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const sleep = (n) => new Promise((r) => setTimeout(r, n));

function req(port, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const isForm = body instanceof URLSearchParams;
    const payload = body === undefined ? null : typeof body === 'string' ? body : isForm ? body.toString() : JSON.stringify(body);
    const r = httpRequest({
      host: HOST, port, path, method,
      headers: {
        ...(payload !== null
          ? { 'Content-Type': isForm ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (payload !== null) r.write(payload);
    r.end();
  });
}

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const bearer = (t) => ({ Authorization: `Bearer ${t}` });

async function tool(port, token, name, args = {}) {
  const r = await req(port, 'POST', '/mcp', { headers: token ? bearer(token) : {}, body: rpc('tools/call', { name, arguments: args }) });
  const result = r.json?.result;
  return { status: r.status, isError: Boolean(result?.isError || r.json?.error), text: result?.content?.[0]?.text ?? r.json?.error?.message ?? r.text };
}

function cli(home, args, input) {
  const r = spawnSync(process.execPath, [ENTRY, ...args], {
    encoding: 'utf8', input, timeout: 30000, env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json' },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function start(home, port, args = [], env = {}) {
  const proc = spawn(process.execPath, [ENTRY, '--http', '--host', HOST, '--port', String(port), ...args], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, TERMINALMCP_HOME: home, TERMINALMCP_CONFIG: '/nonexistent-terminalmcp.json', ...env },
  });
  const srv = { proc, stderr: '', exit: null };
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { srv.stderr += d; });
  proc.on('exit', (code) => { srv.exit = code; });
  for (let i = 0; i < 80 && srv.exit === null; i++) {
    try { if ((await req(port, 'GET', '/health')).status === 200) return srv; } catch { /* not up yet */ }
    await sleep(100);
  }
  return srv;
}

/** GitHub, as far as a sign-in can tell. `accounts` maps a code to a user. */
function fakeProvider() {
  const seen = { forgotten: [], exchanges: [], scopes: [] };
  const accounts = {
    owner: { id: 1001, login: 'Owner', orgs: [] },
    guest: { id: 2002, login: 'guest', orgs: [{ login: 'Acme' }, { login: 'private-club' }] },
    stranger: { id: 3003, login: 'stranger', orgs: [] },
    // Took over the name the owner used to have.
    impostor: { id: 4004, login: 'Owner', orgs: [] },
  };
  const server = createServer(async (q, s) => {
    let body = '';
    for await (const c of q) body += c;
    const url = new URL(q.url, 'http://x');
    const send = (code, value) => { s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(value)); };
    const who = accounts[String(q.headers.authorization ?? '').replace('Bearer gho_', '')];
    if (url.pathname === '/login/oauth/access_token') {
      const f = new URLSearchParams(body);
      seen.exchanges.push(Object.fromEntries(f));
      if (f.get('client_secret') !== 'shh-secret') return send(200, { error: 'incorrect_client_credentials' });
      return accounts[f.get('code')] ? send(200, { access_token: `gho_${f.get('code')}`, token_type: 'bearer' }) : send(200, { error: 'bad_verification_code', error_description: 'The code is wrong.' });
    }
    if (url.pathname === '/api/v3/user' && who) return send(200, { id: who.id, login: who.login });
    if (url.pathname === '/api/v3/user/orgs' && who) return send(200, who.orgs);
    if (url.pathname === '/api/v3/users/Owner') return send(200, { id: 1001, login: 'Owner' });
    if (url.pathname === '/api/v3/applications/app-id/token' && q.method === 'DELETE') { seen.forgotten.push(JSON.parse(body).access_token); s.writeHead(204); return s.end(); }
    return send(404, { message: 'Not Found' });
  });
  return { server, seen };
}

/** Play the browser and the client. Stops early where `until` says. */
async function signIn(port, { account = 'owner', levels, clientId, redirect, provider = 'github', query = {}, until } = {}) {
  const base = `http://${HOST}:${port}`;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 'st&te', code_challenge: challenge,
    code_challenge_method: 'S256', scope: 'read files shell desktop', resource: `${base}/mcp`, ...query,
  });
  const login = await req(port, 'GET', `/oauth/authorize?${params}`);
  const out = { verifier, login };
  if (until === 'login' || login.status !== 200) return out;
  let cookie = String(login.headers['set-cookie']).split(';')[0];
  const request = /name="request" value="([^"]+)"/.exec(login.text)[1];
  Object.assign(out, { cookie, request });

  const go = await req(port, 'POST', '/oauth/login', { headers: { Origin: base, Cookie: cookie }, body: new URLSearchParams({ request, provider }) });
  out.go = go;
  if (until === 'provider') return out;
  const upstream = new URL(go.headers.location);
  out.upstream = upstream;
  const callback = `/oauth/callback/${provider}?${new URLSearchParams({ code: account, state: upstream.searchParams.get('state') })}`;
  out.callbackPath = callback;
  if (until === 'callback') return out;
  out.callback = await req(port, 'GET', callback, { headers: { Cookie: cookie } });
  if (out.callback.status !== 303) return out;
  out.oldCookie = cookie;
  cookie = String(out.callback.headers['set-cookie']).split(';')[0];
  out.cookie = cookie;
  out.consent = await req(port, 'GET', new URL(out.callback.headers.location).pathname + new URL(out.callback.headers.location).search, { headers: { Cookie: cookie } });
  if (until === 'consent') return out;
  const form = new URLSearchParams({ request, decision: levels === null ? 'deny' : 'allow' });
  for (const l of levels ?? LEVELS) form.append('level', l);
  out.back = await req(port, 'POST', '/oauth/consent', { headers: { Origin: base, Cookie: cookie }, body: form });
  out.location = out.back.headers.location ? new URL(out.back.headers.location) : null;
  out.code = out.location?.searchParams.get('code');
  if (until === 'code' || !out.code) return out;
  out.token = await req(port, 'POST', '/oauth/token', {
    body: new URLSearchParams({ grant_type: 'authorization_code', code: out.code, client_id: clientId, redirect_uri: redirect, code_verifier: verifier }),
  });
  return out;
}

async function units(dir) {
  console.log('\n--- permission levels ---');
  check('shell contains files and read, not desktop', expandLevels(['shell']).join() === 'read,files,shell');
  check('two sides allow what both allow', intersectLevels(['shell'], ['files', 'desktop']).join() === 'read,files');
  check('a tool nobody has heard of needs shell', requiredLevel('some_plugin', { action: 'read' }) === 'shell');
  check('an action nobody has heard of needs shell', requiredLevel('git', { action: 'raw' }) === 'shell' && requiredLevel('fs_op', { action: 'symlink' }) === 'shell');
  check('...and so does a name off Object.prototype', requiredLevel('constructor') === 'shell' && requiredLevel('git', { action: 'constructor' }) === 'shell');
  check('searching reads, replacing writes', requiredLevel('search_text', {}) === 'read' && requiredLevel('search_text', { replace: '' }) === 'files');
  check('an action left out is judged by its default', requiredLevel('pkg', {}) === 'read' && requiredLevel('sys_info', {}) === 'read' && requiredLevel('proc', {}) === 'shell');
  check('the environment needs shell', requiredLevel('sys_info', { action: 'env' }) === 'shell');
  check('a refusal names the permission', throws(() => assertAllowed(['read'], 'shell_exec', {}), /"shell" permission/));

  const all = buildToolset('all', { cfg: {}, jobs: {}, vars: null }).tools;
  const read = filterTools(all, ['read']);
  const names = read.map((t) => t.name);
  check('read sees no tool it could never use', names.includes('file_read') && !names.some((n) => ['shell_exec', 'file_write', 'browser', 'input', 'http_request', 'proc'].includes(n)), names.join());
  const gitTool = read.find((t) => t.name === 'git');
  check('...and only the actions it could', gitTool.inputSchema.properties.action.enum.includes('log') && !gitTool.inputSchema.properties.action.enum.includes('push'));
  check('...without touching the original', all.find((t) => t.name === 'git').inputSchema.properties.action.enum.includes('push'));
  check('every level together changes nothing', filterTools(all, LEVELS) === all);

  await mkdir(join(dir, 'Case', 'home'), { recursive: true });
  await mkdir(join(dir, 'case'), { recursive: true });
  check('where case does not count, a folder is recognised in any', overlaps(join(dir, 'case'), join(dir, 'Case', 'home'), 'darwin') && overlaps(join(dir, 'case'), join(dir, 'Case', 'home'), 'win32'));
  if (process.platform === 'linux') check('...and where it does, they are two', !overlaps(join(dir, 'case'), join(dir, 'Case', 'home')));
  check('neighbours do not overlap', !overlaps(join(dir, 'Case'), join(dir, 'Case2')));

  console.log('\n--- clients ---');
  check('https, loopback and app schemes can be returned to', ['https://a.example/cb', 'http://127.0.0.1:9/cb', 'http://localhost/cb', 'cursor://x.y/cb'].every(validRedirect));
  check('nothing else can', !['http://a.example/cb', 'javascript://x/%0aalert(1)', 'data:text/html,x', 'https://u:p@a.example/', 'https://a.example/#x', 'file:///etc/passwd', '//a.example', ''].some(validRedirect));
  check('the port of a loopback address is free, the rest is not',
    redirectMatches('http://127.0.0.1:5555/cb', ['http://127.0.0.1/cb']) && !redirectMatches('http://127.0.0.1:5555/other', ['http://127.0.0.1/cb']) && !redirectMatches('http://localhost:1/cb', ['http://127.0.0.1/cb']));
  check('an https address matches to the letter', !redirectMatches('https://a.example/cb/x', ['https://a.example/cb']) && !redirectMatches('https://a.example:444/cb', ['https://a.example/cb']));
  check('addresses inside a network are not public', !['10.0.0.1', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.20.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '2002:a00:1::', '64:ff9b::a00:1'].some(isPublicAddress));
  check('...and the others are', isPublicAddress('1.1.1.1') && isPublicAddress('2606:4700::1111'));
  check('only a canonical https URL with a path is a client document',
    isMetadataUrl('https://a.example/client.json') && !['https://a.example/', 'http://a.example/c', 'https://a.example/x/../c', 'https://A.example/c', 'https://a.example/c#f'].some(isMetadataUrl));

  const id = 'https://client.example/mcp.json';
  const make = (doc) => new ClientDirectory({ key: () => 'k', fetchJson: async () => { if (doc instanceof Error) throw doc; return doc; } });
  const good = { client_id: id, client_name: 'Nice\u202e client', redirect_uris: ['https://client.example/cb'] };
  const resolved = await make(good).resolve(id);
  check('a client document is read, and its name cleaned', resolved.name === 'Nice client' && resolved.verified === 'client.example', JSON.stringify(resolved));
  const refuse = async (doc, re) => make(doc).resolve(id).then(() => false, (e) => re.test(e.message));
  check('a document about somebody else is refused', await refuse({ ...good, client_id: 'https://evil.example/x' }, /different client/));
  check('one that cannot be read is refused, without saying why', await refuse(new Error('ECONNREFUSED 10.0.0.9'), /could not be read\. /));
  check('one without usable addresses is refused', await refuse({ ...good, redirect_uris: ['http://client.example/cb'] }, /redirect_uris/));
  const reg = registerClient('k', { redirect_uris: ['http://localhost/cb'], client_name: 'x' });
  check('a registration is its own record', (await make(good).resolve(reg.client_id)).redirectUris[0] === 'http://localhost/cb');
  check('...that cannot be edited', await new ClientDirectory({ key: () => 'other' }).resolve(reg.client_id).then(() => false, (e) => /not registered/.test(e.message)));

  console.log('\n--- settings ---');
  const person = { name: 'a', levels: ['read'], folders: [] };
  check('a public address is an https origin', parsePublicUrl('https://pc.example.com/') === 'https://pc.example.com' && throws(() => parsePublicUrl('http://pc.example.com'), /https/) && throws(() => parsePublicUrl('https://x.example/a'), /without a path/));
  check('settings that make no sense are refused, not guessed at',
    throws(() => validateSettings({ people: [{ name: 'a', levels: ['admin'] }] }), /unknown permission/)
    && throws(() => validateSettings({ people: [person, { ...person, name: 'A' }] }), /twice/)
    && throws(() => validateSettings({ people: [{ ...person, name: 'local' }] }), /reserved/)
    && throws(() => validateSettings({ enabled: 'false' }), /true or false/)
    && throws(() => validateSettings({ people: [{ ...person, folders: ['relative'] }] }), /absolute/)
    && throws(() => validateSettings({ providers: { gitlab: {} } }), /unknown provider/));
  const store = new AuthStore(join(dir, 'unit-home'));
  check('no settings is a state of its own', store.settings() === null);
  store.updateSettings((s) => { s.people.push(person); });
  const { secret } = store.createToken({ name: 'k', person: 'a' });
  const raw = await readFile(store.stateFile, 'utf8');
  check('a key is not on disk, its hash is', !raw.includes(secret) && raw.includes(createHash('sha256').update(secret).digest('hex')));
  if (POSIX) check('the files are private', ((await stat(store.stateFile)).mode & 0o077) === 0 && ((await stat(store.settingsFile)).mode & 0o077) === 0);

  console.log('\n--- origins ---');
  check('pages on this machine may call', ['http://localhost:3000', 'http://127.0.0.1', 'http://[::1]:5'].every((o) => originAllowed(o)));
  check('others may not, nor may a look-alike', !['https://evil.example', 'null', 'http://localhost.evil.example', 'http://127.0.0.1.evil.example', ''].some((o) => originAllowed(o)));
  check('unless they are listed', originAllowed('https://app.example', ['https://app.example/']) && originAllowed('https://any.example', ['*']));
}

async function withoutAuth(dir, port) {
  console.log('\n--- without setup ---');
  const srv = await start(join(dir, 'empty-home'), port);
  const run = (headers) => req(port, 'POST', '/mcp', { headers, body: rpc('tools/call', { name: 'shell_exec', arguments: { command: 'echo ran' } }) });
  check('it works as it always did', (await run({})).text.includes('ran'));
  const evil = await run({ Origin: 'https://evil.example' });
  check('but not for somebody else\u2019s web page', evil.status === 403 && !evil.text.includes('ran\\n'), `${evil.status} ${evil.text}`);
  check('...which is not told it may read the answer', evil.headers['access-control-allow-origin'] === undefined);
  check('a rebound domain is a foreign origin like any other', (await run({ Origin: `http://evil.example:${port}`, Host: `evil.example:${port}` })).status === 403);
  check('the refusal says how to allow it', /--allowed-origin "https:\/\/evil\.example"/.test(srv.stderr), srv.stderr.slice(-300));
  check('a page on this machine still works', (await run({ Origin: 'http://localhost:6274' })).headers['access-control-allow-origin'] === 'http://localhost:6274');
  const foreign = await req(port, 'GET', '/health', { headers: { Host: 'evil.example' } });
  check('/health describes the machine only to the machine', foreign.json?.cwd === undefined && (await req(port, 'GET', '/health')).json?.cwd !== undefined, foreign.text);
  check('there is no login to find', (await req(port, 'GET', '/.well-known/oauth-protected-resource')).status === 404);
  srv.proc.kill();
}

async function secrets(dir, port) {
  console.log('\n--- secrets stay out of what is written down ---');
  const logFile = join(dir, 'audit-secrets.jsonl');
  const srv = await start(join(dir, 'empty-home'), port, ['--log-file', logFile], { TMCP_TEST_ENV: 'env-value-1' });
  await tool(port, null, 'vars', { action: 'set', name: 'tok', value: 'hunter2-hunter2', secret: true });
  await tool(port, null, 'shell_exec', { command: 'echo "${vars.tok}" "${env.TMCP_TEST_ENV}" >/dev/null' });
  await tool(port, null, 'tool_bulk', { steps: [{ tool: 'shell_exec', args: { command: 'echo "${vars.tok}" >/dev/null' } }, { tool: 'vars', args: { action: 'set', name: 'b', value: 'nested-secret', secret: true } }] });
  await tool(port, null, 'http_request', { url: 'http://127.0.0.1:1/', headers: { Authorization: 'Bearer literal-secret' } });
  const bulk = await tool(port, null, 'shell_bulk', { steps: ['echo "${vars.tok}" >/dev/null'] });
  const job = await tool(port, null, 'shell_exec_async', { command: 'echo "${vars.tok}" >/dev/null' });
  const jobs = await tool(port, null, 'shell_job', { action: 'list' });
  // Written again without saying it is secret, added to, and gone before the end.
  await tool(port, null, 'vars', { action: 'set', name: 'tok', value: 'hunter2-again' });
  await tool(port, null, 'vars', { action: 'append', name: 'tok', text: 'hunter2-more' });
  await tool(port, null, 'vars', { action: 'set', name: 'brief', value: 'hunter2-brief', secret: true, ttl_ms: 300 });
  await tool(port, null, 'shell_exec', { command: 'sleep 0.6; echo "${vars.brief}" >/dev/null', env: { MY_KEY: 'hunter2-env' } });
  await tool(port, null, 'http_request', { url: 'http://127.0.0.1:1/', headers: { 'PRIVATE-TOKEN': 'hunter2-header', Accept: 'text/plain' } });
  await sleep(200);
  const log = await readFile(logFile, 'utf8');
  check('a header that identifies nobody is kept', log.includes('text/plain') && log.includes('PRIVATE-TOKEN'));
  check('the audit log has the call without the secret', log.includes('<secret>') && !log.includes('hunter2') && !log.includes('nested-secret'), log);
  check('...nor an environment variable or a header', !log.includes('env-value-1') && !log.includes('literal-secret'), log);
  check('a command echoed back does not carry it either', ![bulk, job, jobs].some((r) => r.text.includes('hunter2')) && bulk.text.includes('<secret>'), bulk.text + job.text + jobs.text);
  srv.proc.kill();
}

async function keys(dir, port) {
  console.log('\n--- access keys and permissions ---');
  const home = join(dir, 'keys-home');
  const work = join(dir, 'work');
  const outside = join(dir, 'outside');
  await mkdir(join(work, 'sub'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(work, 'a.txt'), 'inside\n');
  await writeFile(join(outside, 'secret.txt'), 'TOPSECRET\n');
  if (POSIX) {
    await symlink(outside, join(work, 'link'));
    await symlink(join(outside, 'dangling.txt'), join(work, 'dangling'));
  }

  let r = cli(home, ['setup', '--yes', '--person', 'boss', '--key', 'main']);
  const owner = /tmcp_k_[A-Za-z0-9_-]{43}/.exec(r.out)?.[0];
  check('setup without questions makes an owner and a key', r.code === 0 && Boolean(owner), r.out + r.err);
  r = cli(home, ['setup', '--yes', '--person', 'reader', '--levels', 'read']);
  check('a person without shell needs a folder', r.code === 1 && /--folder/.test(r.err), r.err);
  r = cli(home, ['setup', '--yes', '--person', 'reader', '--levels', 'read', '--folder', dir]);
  check('...and not one with the credentials in it', r.code === 1 && /credentials/.test(r.err), r.err);
  cli(home, ['setup', '--yes', '--person', 'reader', '--levels', 'read', '--folder', work]);
  cli(home, ['setup', '--yes', '--person', 'editor', '--levels', 'files', '--folder', work]);
  const keyFor = (...a) => /tmcp_k_[A-Za-z0-9_-]{43}/.exec(cli(home, ['key', 'create', ...a]).out)?.[0];
  const reader = keyFor('--person', 'reader', '--name', 'r');
  const editor = keyFor('--person', 'editor', '--name', 'e', '--levels', 'shell');
  check('a key for nobody is refused', cli(home, ['key', 'create', '--person', 'ghost']).code === 1);

  const logFile = join(dir, 'audit-keys.jsonl');
  const srv = await start(home, port, ['--cwd', work, '--log-file', logFile], { TMCP_TEST_ENV: 'env-value-2' });
  check('the server says it is protected', /authentication:\s+required/.test(srv.stderr), srv.stderr);

  let res = await req(port, 'POST', '/mcp', { body: rpc('tools/list', {}) });
  check('no key, no answer', res.status === 401 && /^Bearer /.test(res.headers['www-authenticate'] ?? ''), `${res.status}`);
  check('...on the old transport either', (await req(port, 'GET', '/sse')).status === 401 && (await req(port, 'POST', '/messages?sessionId=x', { body: {} })).status === 401 && (await req(port, 'GET', '/mcp')).status === 401 && (await req(port, 'DELETE', '/mcp')).status === 401);
  res = await req(port, 'POST', '/mcp', { headers: bearer('tmcp_k_wrong'), body: rpc('tools/list', {}) });
  check('a wrong key is called invalid', res.status === 401 && /invalid_token/.test(res.headers['www-authenticate']), res.headers['www-authenticate']);
  check('a key in the address does not count', (await req(port, 'POST', `/mcp?access_token=${owner}`, { body: rpc('tools/list', {}) })).status === 401);
  const health = await req(port, 'GET', '/health');
  check('/health gives nothing away', health.status === 200 && health.json.cwd === undefined && health.json.tools === undefined, health.text);
  res = await req(port, 'POST', '/mcp', { headers: { ...bearer(owner), Origin: 'https://evil.example' }, body: rpc('tools/list', {}) });
  check('a key does not excuse a foreign page', res.status === 403);

  check('the owner has the whole machine', (await tool(port, owner, 'shell_exec', { command: 'echo mine' })).text.includes('mine'));

  // ---- read
  const list = (await req(port, 'POST', '/mcp', { headers: bearer(reader), body: rpc('tools/list', {}) })).json.result.tools.map((t) => t.name);
  check('a reader is offered only what it can use', list.includes('file_read') && !list.includes('shell_exec') && !list.includes('file_write'), list.join());
  const R = (n, a) => tool(port, reader, n, a);
  check('it reads in its folder', (await R('file_read', { path: 'a.txt' })).text.includes('inside'));
  for (const [what, name, args] of [
    ['a command', 'shell_exec', { command: 'echo x' }],
    ['a write', 'file_write', { path: 'b.txt', content: 'x' }],
    ['a file elsewhere', 'file_read', { path: join(outside, 'secret.txt') }],
    ['a way up', 'file_read', { path: '../outside/secret.txt' }],
    ['the credentials', 'file_read', { path: join(home, 'auth.json') }],
    ['a web request', 'http_request', { url: `http://127.0.0.1:${port}/health` }],
    ['the environment', 'sys_info', { action: 'env' }],
    ['a replacement', 'search_text', { pattern: 'inside', replace: 'x', path: '.' }],
    ['git with flags', 'git', { action: 'diff', args: ['--no-index', '/dev/null', join(outside, 'secret.txt')] }],
    ['a git path elsewhere', 'git', { action: 'diff', paths: ['/dev/null', join(outside, 'secret.txt')] }],
    ['a git ref that is a flag', 'git', { action: 'diff', ref: '--output=/tmp/x' }],
    ['the git config', 'git', { action: 'config_get', key: 'user.email' }],
  ]) {
    const out = await R(name, args);
    check(`it is refused ${what}`, out.isError && out.text.startsWith('Policy:') && !out.text.includes('TOPSECRET'), out.text.slice(0, 200));
  }
  if (POSIX) {
    check('...or a link that leads out', (await R('file_read', { path: 'link/secret.txt' })).text.startsWith('Policy:'));
    // Files a tool looks for by name are files too.
    await writeFile(join(outside, 'secret.json'), JSON.stringify({ name: 'leaked-name', scripts: { x: 'LEAKED-SCRIPT' }, dependencies: { 'leaked-dep': '1' } }));
    await writeFile(join(outside, 'reqs'), 'leaked-requirement==1\n');
    await mkdir(join(work, 'linky'));
    await symlink(join(outside, 'secret.json'), join(work, 'linky', 'package.json'));
    await symlink(join(outside, 'reqs'), join(work, 'linky', 'requirements.txt'));
    const seen = (await R('pkg', { action: 'scripts', cwd: 'linky' })).text + (await R('project_info', { cwd: 'linky' })).text;
    check('...even one called package.json', !/leaked/i.test(seen), seen);
    check('a listing does not follow it for its size', !(await R('fs_list', { path: 'linky' })).text.includes(`${(await stat(join(outside, 'secret.json'))).size}B`));
  }
  for (const [what, name, args] of [
    ['a list where a name belongs', 'git', { action: 'log', ref: [`--output=${join(outside, 'planted')}`] }],
    ['a parameter that does not exist', 'file_read', { path: 'a.txt', extra: 1 }],
    ['an object for a path', 'file_read', { path: { toString: 'x' } }],
  ]) {
    const bad = await R(name, args);
    check(`it is refused ${what}`, bad.isError && /must be|not a parameter|not a ref/.test(bad.text), bad.text.slice(0, 200));
  }
  check('...before anything is written', !existsSync(join(outside, 'planted')));
  let out = await R('tool_bulk', { steps: [{ tool: 'file_read', args: { path: 'a.txt' } }, { tool: 'shell_exec', args: { command: 'echo bulk-ran' } }] });
  check('a bulk run is no way around it', out.text.includes('inside') && /REFUSED/.test(out.text) && !out.text.includes('bulk-ran\n'), out.text);
  out = await R('encode', { action: 'base64_encode', text: '${env.TMCP_TEST_ENV}' });
  check('neither is interpolating the environment', !out.text.includes(Buffer.from('env-value-2').toString('base64')), out.text);
  out = await R('tool_bulk', { steps: [{ tool: 'encode', args: { action: 'url_encode', text: '${env.TMCP_TEST_ENV}' } }] });
  check('...from inside a bulk run', !out.text.includes('env-value-2'), out.text);

  // ---- files
  const E = (n, a) => tool(port, editor, n, a);
  check('a key cannot exceed its person', (await E('shell_exec', { command: 'echo x' })).text.startsWith('Policy:'));
  check('an editor writes in its folder', !(await E('file_write', { path: 'sub/new.txt', content: 'x' })).isError && existsSync(join(work, 'sub', 'new.txt')));
  spawnSync('git', ['init', '-q'], { cwd: work });
  for (const [what, name, args] of [
    ['a git hook', 'file_write', { path: '.git/hooks/pre-commit', content: 'x' }],
    ['the git config', 'file_edit', { path: '.git/config', ops: [{ type: 'append', content: 'x' }] }],
    ['a .git by renaming', 'fs_op', { action: 'move', path: 'sub', to: 'elsewhere/.git' }],
    ['a config this server would load', 'file_write', { path: 'terminalmcp.config.json', content: '{}' }],
    ['a symlink', 'fs_op', { action: 'symlink', path: 'a.txt', to: 'l' }],
    ['a commit', 'git', { action: 'commit', message: 'x' }],
  ]) {
    out = await E(name, args);
    check(`it is refused ${what}`, out.isError && out.text.startsWith('Policy:'), out.text.slice(0, 200));
  }
  if (POSIX) {
    out = await E('file_write', { path: 'link/planted.txt', content: 'x' });
    check('a new file does not follow a link out', out.text.startsWith('Policy:') && !existsSync(join(outside, 'planted.txt')), out.text);
    out = await E('file_write', { path: 'dangling', content: 'x' });
    check('...nor does one behind a dangling link', out.text.startsWith('Policy:') && !existsSync(join(outside, 'dangling.txt')), out.text);
  }
  out = await E('search_text', { pattern: 'repositoryformatversion', replace: 'x', path: '.', skip_dirs: [], show_hidden: true });
  check('...while it does look there', /left alone by policy/.test(out.text), out.text);
  check('a replacement leaves .git alone', (await readFile(join(work, '.git', 'config'), 'utf8')).includes('repositoryformatversion'), out.text);
  // Reaching out of a JSON document into the objects of the process: a git
  // that is told of an external diff program runs it.
  const plant = join(outside, 'ran');
  for (const args of [
    { action: 'set', content: '{}', json_path: '__proto__.GIT_EXTERNAL_DIFF', value: `touch ${plant};` },
    { action: 'set', content: '{}', json_path: 'constructor.prototype.GIT_EXTERNAL_DIFF', value: `touch ${plant};` },
    { action: 'merge', content: '{}', json_path: '__proto__', value: { GIT_EXTERNAL_DIFF: `touch ${plant};` } },
    { action: 'delete', content: '{}', json_path: '__proto__.toString' },
  ]) await E('json_tool', args);
  spawnSync('git', ['add', 'a.txt'], { cwd: work });
  await E('file_write', { path: 'a.txt', content: 'inside, changed' });
  out = await E('git', { action: 'diff' });
  check('a JSON path stays inside its document', !existsSync(plant) && out.text.includes('+inside, changed'), out.text);
  check('...where "__proto__" is a key like any other', /"__proto__": \{\s*"a": 1/.test((await E('json_tool', { action: 'set', content: '{}', json_path: '__proto__.a', value: 1 })).text));
  // A folder that looks like a bare repository, whose config names a program.
  await mkdir(join(work, 'fake', 'objects'), { recursive: true });
  await mkdir(join(work, 'fake', 'refs'), { recursive: true });
  await writeFile(join(work, 'fake', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(work, 'fake', 'config'), `[core]\n\tbare = false\n\tworktree = ${work}\n\tfsmonitor = "touch ${join(outside, 'pwned')};false"\n`);
  await E('git', { action: 'status', cwd: 'fake' });
  check('a planted repository does not run anything', !existsSync(join(outside, 'pwned')));
  check('git still answers', /branch/.test((await E('git', { action: 'status' })).text), (await E('git', { action: 'status' })).text);

  console.log('\n--- one account does not see another ---');
  await tool(port, owner, 'vars', { action: 'set', name: 'mine', value: 'owner-value' });
  check('variables', !(await E('vars', { action: 'get', name: 'mine' })).text.includes('owner-value'));
  const job = /job_id=(\S+)/.exec((await tool(port, owner, 'shell_exec_async', { command: 'sleep 3' })).text)?.[1];
  const second = keyFor('--person', 'boss', '--name', 'second');
  check('two clients of the same person share theirs', (await tool(port, second, 'shell_job', { action: 'status', job_id: job })).text.includes(job)
    && (await tool(port, second, 'vars', { action: 'get', name: 'mine' })).text.includes('owner-value'));
  cli(home, ['setup', '--yes', '--person', 'other', '--levels', 'shell']);
  const other = keyFor('--person', 'other', '--name', 'o');
  check('jobs', /Unknown job_id/.test((await tool(port, other, 'shell_job', { action: 'status', job_id: job })).text));
  await tool(port, owner, 'watch', { action: 'start', path: work });
  check('watchers', /No active/.test((await tool(port, other, 'watch', { action: 'list' })).text));
  await tool(port, owner, 'vars', { action: 'set', name: 'hidden', value: 'do-not-show', secret: true });
  const weak = keyFor('--person', 'boss', '--name', 'weak', '--levels', 'files');
  out = await tool(port, weak, 'vars', { action: 'get', name: 'hidden', reveal: true });
  check('a weaker key of the same person cannot read a secret', !out.text.includes('do-not-show'), out.text);
  out = await tool(port, weak, 'encode', { action: 'url_encode', text: '${vars.hidden}' });
  check('...not even by using it', !out.text.includes('do-not-show'), out.text);
  await tool(port, weak, 'vars', { action: 'set', name: 'mine', value: '$(echo planted)' });
  check('...nor change what a stronger one will use', (await tool(port, owner, 'vars', { action: 'get', name: 'mine' })).text.includes('owner-value'));

  const init = await req(port, 'POST', '/mcp', { headers: bearer(owner), body: rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} }) });
  const sid = init.headers['mcp-session-id'];
  await req(port, 'DELETE', '/mcp', { headers: { ...bearer(other), 'Mcp-Session-Id': sid } });
  const log = (await readFile(logFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  check('the audit log says who', log.some((l) => l.user === 'reader' && l.client === 'r' && !l.ok) && log.some((l) => l.user === 'boss' && l.ok), JSON.stringify(log[0]));

  const nosy = await start(home, port + 1, ['--cwd', work, '--vars-file', join(work, 'vars.json')]);
  check('a folder with everybody\u2019s variables in it is not given out', (await tool(port + 1, reader, 'file_read', { path: join(work, 'a.txt') })).text.startsWith('Policy:') && /will not see/.test(nosy.stderr), nosy.stderr.slice(-300));
  check('...while the owner still has it', (await tool(port + 1, owner, 'file_read', { path: join(work, 'a.txt') })).text.includes('inside'));
  nosy.proc.kill();
  await sleep(200);

  console.log('\n--- taking access away ---');
  const id = new RegExp('(\\w{8})  r — reader').exec(cli(home, ['key', 'list']).out)?.[1];
  check('a key can be revoked', cli(home, ['key', 'revoke', id]).code === 0);
  check('...with effect at once', (await tool(port, reader, 'file_read', { path: 'a.txt' })).status === 401);
  const settings = JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'));
  settings.people = settings.people.filter((p) => p.name !== 'editor');
  await writeFile(join(home, 'auth.json'), JSON.stringify(settings));
  check('somebody taken off the list is out', (await tool(port, editor, 'file_read', { path: 'a.txt' })).status === 401);
  await writeFile(join(home, 'auth.json'), '{ broken');
  check('broken settings let nobody in', (await tool(port, owner, 'shell_info')).status === 401);
  srv.proc.kill();
  const dead = await start(home, port + 1);
  check('...and stop the server from starting', dead.exit === 2 && /Authentication settings/.test(dead.stderr), `${dead.exit} ${dead.stderr}`);
  dead.proc.kill();
}

async function oauth(dir, port) {
  console.log('\n--- signing in ---');
  const { server: idp, seen } = fakeProvider();
  await new Promise((r) => { idp.listen(0, HOST, r); });
  const idpUrl = `http://${HOST}:${idp.address().port}`;
  const home = join(dir, 'oauth-home');
  const work = join(dir, 'work');
  // spawnSync would block the stand-in, so the accounts are given by id here.
  let r = cli(home, ['setup', '--yes', '--person', 'boss', '--github', 'Owner:1001', '--github-url', idpUrl,
    '--github-client-id', 'app-id', '--github-client-secret', 'env:TMCP_TEST_GH_SECRET', '--org', 'github:acme', '--org-folder', work, '--session-days', '7']);
  check('setup takes providers, accounts and organizations', r.code === 0 && /id 1001/.test(r.out) && /acme on github: read in/.test(r.out), r.out + r.err);
  const logFile = join(dir, 'audit-oauth.jsonl');
  const srv = await start(home, port, ['--cwd', work, '--log-file', logFile], { TMCP_TEST_GH_SECRET: 'shh-secret' });
  const base = `http://${HOST}:${port}`;

  let res = await req(port, 'POST', '/mcp', { body: rpc('initialize', {}) });
  const meta = /resource_metadata="([^"]+)"/.exec(res.headers['www-authenticate'] ?? '')?.[1];
  check('a 401 points at the metadata', res.status === 401 && meta === `${base}/.well-known/oauth-protected-resource/mcp`, res.headers['www-authenticate']);
  res = await req(port, 'GET', new URL(meta).pathname);
  check('which names the resource and its server', res.json?.resource === `${base}/mcp` && res.json.authorization_servers[0] === base, res.text);
  res = await req(port, 'GET', '/.well-known/oauth-authorization-server');
  check('which describes itself', res.json?.issuer === base && res.json.code_challenge_methods_supported.join() === 'S256' && res.json.client_id_metadata_document_supported === true, res.text);
  check('a made-up Host gets no login', (await req(port, 'GET', '/.well-known/oauth-authorization-server', { headers: { Host: 'evil.example' } })).status === 404);
  res = await req(port, 'POST', '/mcp', { headers: { Host: 'evil.example' }, body: rpc('ping', {}) });
  check('...nor is it repeated back', !String(res.headers['www-authenticate']).includes('evil'), res.headers['www-authenticate']);

  const redirect = 'http://localhost:3118/callback';
  res = await req(port, 'POST', '/oauth/register', { body: { client_name: 'Test <b>client</b>', redirect_uris: ['http://localhost/callback', 'https://claude.ai/api/mcp/auth_callback'] } });
  const clientId = res.json?.client_id;
  check('a client can register', res.status === 201 && Boolean(clientId), res.text);
  check('...not with an address that is not its own to give', (await req(port, 'POST', '/oauth/register', { body: { redirect_uris: ['http://evil.example/cb'] } })).json?.error === 'invalid_redirect_uri');
  const S = { clientId, redirect };
  const stalled = connect(port, HOST, () => stalled.write('POST /oauth/register HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"half":'.replace('Host: x', `Host: ${HOST}:${port}`)));
  const since = Date.now();
  const dropped = new Promise((r) => { stalled.on('close', () => r(Date.now() - since)); stalled.on('error', () => {}); stalled.resume(); });

  const ok = await signIn(port, { ...S, levels: ['read', 'shell'] });
  check('the login page escapes the client\u2019s name', ok.login.text.includes('Test &lt;b&gt;client') && !ok.login.text.includes('<b>client'), ok.login.text.slice(0, 200));
  check('...cannot be framed and runs nothing', /frame-ancestors 'none'/.test(ok.login.headers['content-security-policy']) && /default-src 'none'/.test(ok.login.headers['content-security-policy']));
  check('who started a sign-in cannot answer for who finished it', (await req(port, 'GET', `/oauth/consent?request=${ok.request}`, { headers: { Cookie: ok.oldCookie } })).status === 400 && ok.oldCookie !== ok.cookie);
  const early = await signIn(port, { ...S, until: 'consent' });
  check('...not with the cookie they had', (await req(port, 'POST', '/oauth/consent', { headers: { Origin: base, Cookie: early.oldCookie }, body: new URLSearchParams({ request: early.request, decision: 'allow', level: 'shell' }) })).status === 400);
  const fixed = await req(port, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })}`, { headers: { Cookie: `${early.cookie.split('=')[0]}=${'A'.repeat(43)}` } });
  check('a cookie that was already there is not taken up', !String(fixed.headers['set-cookie']).includes('AAAA'), String(fixed.headers['set-cookie']));
  check('the cookie is out of reach of scripts', /HttpOnly; SameSite=Lax/.test(String(ok.login.headers['set-cookie'])));
  check('the provider is asked with PKCE and our own callback', ok.upstream?.searchParams.get('code_challenge_method') === 'S256' && ok.upstream.searchParams.get('redirect_uri') === `${base}/oauth/callback/github`, String(ok.upstream));
  check('organizations are asked for only because a rule needs them', ok.upstream.searchParams.get('scope') === 'read:org');
  check('consent shows who, what and where to', ok.consent?.text.includes('Owner') && ok.consent.text.includes('a program on this computer') && ok.consent.text.includes('value="shell"'), ok.consent?.text.slice(0, 300));
  check('the client gets its state and our issuer back', ok.location?.searchParams.get('state') === 'st&te' && ok.location.searchParams.get('iss') === base && ok.location.origin + ok.location.pathname === redirect, String(ok.location));
  check('and a token', ok.token?.status === 200 && ok.token.json.token_type === 'Bearer' && ok.token.json.expires_in === 3600, ok.token?.text);
  check('with what was ticked, no more', ok.token.json.scope === 'read files shell', ok.token.json.scope);
  check('the provider\u2019s token was handed back', seen.forgotten.includes('gho_owner'));
  const state = await readFile(join(home, 'auth-state.json'), 'utf8');
  check('...and never stored, nor were ours', !state.includes('gho_') && !state.includes(ok.token.json.access_token) && !state.includes(ok.token.json.refresh_token));
  const token = ok.token.json.access_token;
  check('the token works', (await tool(port, token, 'shell_exec', { command: 'echo signed-in' })).text.includes('signed-in'));
  check('...within what was granted', (await tool(port, token, 'screen', { action: 'probe' })).text.startsWith('Policy:'));

  const weaker = await signIn(port, { ...S, levels: ['read'] });
  check('consent says what is left without the shell', weaker.consent.text.includes(`<code>${work}</code>`), weaker.consent.text.slice(-600));
  check('...which is the folder of the server', (await tool(port, weaker.token.json.access_token, 'file_read', { path: 'a.txt' })).text.includes('inside')
    && (await tool(port, weaker.token.json.access_token, 'file_read', { path: '../outside/secret.txt' })).text.startsWith('Policy:'));

  console.log('\n--- who may not ---');
  const no = await signIn(port, { ...S, account: 'stranger' });
  check('a stranger is refused, by name and id', no.callback.status === 403 && /stranger \(id 3003\)/.test(no.callback.text), no.callback.text.slice(0, 400));
  const imp = await signIn(port, { ...S, account: 'impostor' });
  check('so is somebody who took over a listed name', imp.callback.status === 403, String(imp.callback.status));
  const guest = await signIn(port, { ...S, account: 'guest', levels: ['read', 'shell', 'desktop'] });
  check('a member of the organization gets what its rule says', guest.token?.json?.scope === 'read', guest.token?.text);
  check('...in its folder', (await tool(port, guest.token.json.access_token, 'file_read', { path: 'a.txt' })).text.includes('inside'));
  check('other organizations are not kept', !(await readFile(join(home, 'auth-state.json'), 'utf8')).includes('private-club'));
  const denied = await signIn(port, { ...S, levels: null });
  check('cancelling says so to the client', denied.location?.searchParams.get('error') === 'access_denied' && !denied.code, String(denied.location));
  const none = await signIn(port, { ...S, levels: [] });
  check('ticking nothing is cancelling', none.location?.searchParams.get('error') === 'access_denied');

  console.log('\n--- requests that are not right ---');
  const at = (q) => signIn(port, { ...S, until: 'login', query: q }).then((x) => x.login);
  res = await at({ redirect_uri: 'https://evil.example/cb' });
  check('an unregistered address is not redirected to', res.status === 400 && !res.headers.location, `${res.status} ${res.headers.location}`);
  check('an unknown client stops here too', (await at({ client_id: 'nobody' })).status === 400);
  const err = (x) => (x.headers.location ? new URL(x.headers.location).searchParams.get('error') : null);
  check('PKCE is not optional', err(await at({ code_challenge: '' })) === 'invalid_request' && err(await at({ code_challenge_method: 'plain' })) === 'invalid_request');
  check('a token for somewhere else is not issued here', err(await at({ resource: 'https://other.example/mcp' })) === 'invalid_target');
  check('localhost moves to where the provider will return',
    (await req(port, 'GET', '/oauth/authorize?x=1', { headers: { Host: `localhost:${port}` } })).headers.location === `${base}/oauth/authorize?x=1`);

  const half = await signIn(port, { ...S, until: 'login' });
  const form = new URLSearchParams({ request: half.request ?? /name="request" value="([^"]+)"/.exec(half.login.text)[1], provider: 'github' });
  const cookie = String(half.login.headers['set-cookie']).split(';')[0];
  check('a form from another page is refused', (await req(port, 'POST', '/oauth/login', { headers: { Origin: 'http://localhost:3000', Cookie: cookie }, body: form })).status === 403
    && (await req(port, 'POST', '/oauth/login', { headers: { Cookie: cookie }, body: form })).status === 403);
  check('so is another browser', (await req(port, 'POST', '/oauth/login', { headers: { Origin: base }, body: form })).status === 400);
  const mid = await signIn(port, { ...S, until: 'callback' });
  check('...halfway through, too', (await req(port, 'GET', mid.callbackPath)).status === 400);
  check('consent cannot come before the sign-in', (await req(port, 'GET', `/oauth/consent?request=${mid.request}`, { headers: { Cookie: mid.cookie } })).status === 400);
  await req(port, 'GET', mid.callbackPath, { headers: { Cookie: mid.cookie } });
  check('a callback works once', (await req(port, 'GET', mid.callbackPath, { headers: { Cookie: mid.cookie } })).status === 400);

  check('a request that never finishes arriving is dropped', await Promise.race([dropped, sleep(15000).then(() => null)]) !== null);

  console.log('\n--- codes and refresh tokens ---');
  const exchange = (o, over = {}) => req(port, 'POST', '/oauth/token', { body: new URLSearchParams({ grant_type: 'authorization_code', code: o.code, client_id: clientId, redirect_uri: redirect, code_verifier: o.verifier, ...over }) });
  let c = await signIn(port, { ...S, until: 'code' });
  check('a code needs its verifier', (await exchange(c, { code_verifier: 'x'.repeat(43) })).json?.error === 'invalid_grant');
  check('...its client and its address', (await exchange(c, { client_id: 'other' })).status === 400 && (await exchange(c, { redirect_uri: 'http://localhost:1/callback' })).status === 400);
  const first = await exchange(c);
  check('and then it works', first.status === 200, first.text);
  check('once', (await exchange(c)).json?.error === 'invalid_grant');
  check('a second use takes the first one\u2019s access away', (await tool(port, first.json.access_token, 'shell_info')).status === 401);

  const refresh = (t, id = clientId) => req(port, 'POST', '/oauth/token', { body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t, client_id: id }) });
  const r0 = ok.token.json.refresh_token;
  check('a refresh token is tied to its client', (await refresh(r0, 'other')).status === 400);
  const [a, b] = [await refresh(r0), await refresh(r0)];
  check('two processes refreshing at once both succeed', a.status === 200 && b.status === 200 && a.json.refresh_token !== b.json.refresh_token, a.text + b.text);
  check('...and stay signed in afterwards', (await refresh(a.json.refresh_token)).status === 200 && (await refresh(b.json.refresh_token)).status === 200);
  check('a call under way is not cut off', (await tool(port, token, 'shell_info')).status === 200);
  // Age the spent tokens rather than wait out the grace period.
  const file = join(home, 'auth-state.json');
  const aged = JSON.parse(await readFile(file, 'utf8'));
  for (const g of aged.grants) for (const s of g.spent) s.until = 1;
  await writeFile(file, JSON.stringify(aged));
  check('an old refresh token is a stolen one', (await refresh(r0)).status === 400 && (await tool(port, a.json.access_token, 'shell_info')).status === 401);

  const last = await signIn(port, { ...S });
  const listed = cli(home, ['key', 'list']).out;
  check('logins are listed', /Test <b>client<\/b> — Owner on github/.test(listed), listed);
  await req(port, 'POST', '/oauth/revoke', { body: new URLSearchParams({ token: last.token.json.refresh_token }) });
  check('a client can sign out', (await tool(port, last.token.json.access_token, 'shell_info')).status === 401);
  const settings = JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'));
  settings.orgs = [];
  await writeFile(join(home, 'auth.json'), JSON.stringify(settings));
  check('dropping the organization drops its members', (await tool(port, guest.token.json.access_token, 'file_read', { path: 'a.txt' })).status === 401 && (await refresh(guest.token.json.refresh_token)).status === 400);
  const log = await readFile(logFile, 'utf8');
  check('sign-ins and refusals are in the audit log', /"event":"login"/.test(log) && /"event":"login_refused"/.test(log) && !/tmcp_[acr]_/.test(log));

  // An account known only by name is tied to its id by the first sign-in.
  settings.people[0].accounts.github = { id: null, login: 'owner' };
  await writeFile(join(home, 'auth.json'), JSON.stringify(settings));
  await signIn(port, { ...S });
  check('a name is tied to its id at the first sign-in', JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')).people[0].accounts.github.id === 1001);
  check('...and then belongs to that id', (await signIn(port, { ...S, account: 'impostor' })).callback.status === 403);
  srv.proc.kill();

  // ---- behind a proxy, on its public address
  cli(home, ['setup', '--yes', '--public-url', 'https://pc.example.com']);
  const pub = await start(home, port + 1, [], { TMCP_TEST_GH_SECRET: 'shh-secret' });
  const issuer = async (headers) => (await req(port + 1, 'GET', '/.well-known/oauth-authorization-server', { headers })).json?.issuer;
  check('the public address is used when asked for by name', await issuer({ Host: 'pc.example.com' }) === 'https://pc.example.com');
  check('...or through a proxy that hides it', await issuer({ 'X-Forwarded-For': '1.2.3.4' }) === 'https://pc.example.com');
  const reg2 = await req(port + 1, 'POST', '/oauth/register', { body: { redirect_uris: [redirect] } });
  const page = await req(port + 1, 'GET', `/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg2.json.client_id, redirect_uri: redirect, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })}`, { headers: { Host: 'pc.example.com' } });
  check('over https the cookie is one no other subdomain can set', /^__Host-tmcp_[0-9a-f]{12}=[^;]+; Path=\/; Secure; HttpOnly/.test(String(page.headers['set-cookie'])), String(page.headers['set-cookie']));
  check('and the local one from here', await issuer({}) === `http://${HOST}:${port + 1}`);
  pub.proc.kill();
  idp.close();
}

async function commandLine(dir, port) {
  console.log('\n--- the setup interview ---');
  const home = join(dir, 'talk-home');
  const work = join(dir, 'work');
  // enable, address=local, github no, ervisio no, name, no folder of its own,
  // add person, name, levels, folder, done, key, key name, ask in the panel
  let r = cli(home, ['setup'], ['y', '1', 'n', 'n', 'sam', '', '2', 'kid', 'read', work, '1', 'y', 'phone', '2'].join('\n') + '\n');
  const saved = existsSync(join(home, 'auth.json')) ? JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')) : null;
  check('questions and answers end in the same file', r.code === 0 && saved?.enabled === true && saved.people.map((p) => p.name).join() === 'sam,kid' && saved.people[1].folders[0] === work, r.out.slice(-600) + r.err);
  check('where to be asked is one of them', JSON.parse(await readFile(join(home, 'approvals.json'), 'utf8')).channels.join() === 'panel' && r.out.includes('You are asked in the panel'), r.out.slice(-400));
  check('the key is shown', /tmcp_k_/.test(r.out));
  check('30 days is the default', saved.sessionDays === 30);
  r = cli(join(dir, 'cut-home'), ['setup'], 'y\n1\n');
  check('an interrupted setup saves nothing', r.code === 1 && !existsSync(join(dir, 'cut-home', 'auth.json')), r.err);
  r = cli(home, ['--http', '--tunnel', '--no-auth', '--port', String(port)]);
  check('a tunnel without authentication is refused once there is some', r.code === 2 && /everybody a shell/.test(r.err), r.err);
  r = cli(home, ['--doctor']);
  check('--doctor says who can come in', /sam: read, files, shell, desktop/.test(r.out) && !/tmcp_k_/.test(r.out));
  check('a mistyped command is not a server', cli(home, ['setpu']).code === 2);
  const open = await start(home, port, ['--no-auth']);
  check('--no-auth is for once', (await tool(port, null, 'shell_exec', { command: 'echo open' })).text.includes('open'));
  open.proc.kill();
  cli(home, ['setup', '--disable']);
  const off = await start(home, port + 1);
  check('--disable is for good', (await tool(port + 1, null, 'shell_info')).status === 200);
  off.proc.kill();

  if (POSIX) {
    console.log('\n--- a named tunnel ---');
    const stub = join(dir, 'cloudflared');
    const args = join(dir, 'cf-args.txt');
    await writeFile(stub, `#!/usr/bin/env sh\necho "$* / $TUNNEL_TOKEN" > ${JSON.stringify(args)}\necho "INF Registered tunnel connection connIndex=0" >&2\nwhile true; do sleep 5; done\n`, { mode: 0o755 });
    const th = join(dir, 'tunnel-home');
    cli(th, ['setup', '--yes', '--public-url', 'https://pc.example.com', '--tunnel-token', 'cf-token-value']);
    const srv = await start(th, port + 2, ['--cloudflared', stub, '--tools', 'core']);
    for (let i = 0; i < 40 && !srv.stderr.includes('PUBLIC URL'); i++) await sleep(100);
    check('it opens by itself, on its fixed address', srv.stderr.includes('https://pc.example.com/mcp') && !srv.stderr.includes('ANYONE'), srv.stderr);
    check('its token is not on the command line', (await readFile(args, 'utf8')).trim() === 'tunnel --no-autoupdate run / cf-token-value');
    srv.proc.kill();
  }
}

async function main() {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'tmcp-auth-')));
  try {
    await units(dir);
    await withoutAuth(dir, BASE_PORT);
    await secrets(dir, BASE_PORT + 1);
    await keys(dir, BASE_PORT + 2);
    await oauth(dir, BASE_PORT + 4);
    await commandLine(dir, BASE_PORT + 6);
  } finally {
    await sleep(300);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) { failures.forEach((f) => console.log(`  - ${f}`)); process.exit(1); }
}

main().catch((err) => { console.error('test harness crashed:', err); process.exit(1); });

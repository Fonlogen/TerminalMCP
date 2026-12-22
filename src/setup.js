// `terminalmcp setup`: who may use this machine from outside, and how.
//
// Everything it asks can also be given as an option, for a machine nobody is
// sitting at (`--yes`). Running it again starts from the current answers.

import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { LEVELS, LEVEL_LABELS, expandLevels, parseLevels } from './access.js';
import { isInside, realPathOf } from './guards.js';
import { Provider, providerInfo } from './auth/providers.js';
import { DEFAULT_SESSION_DAYS, PROVIDER_NAMES, defaultSettings, parsePublicUrl, validateSettings } from './auth/store.js';

/** Questions on a terminal — or on a pipe, where the answers arrive all at once. */
class Prompter {
  constructor(input, output) {
    this.output = output;
    this.muted = false;
    this.lines = [];
    this.waiting = null;
    this.closed = false;
    this.rl = createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
    if (this.rl.terminal) {
      const write = this.rl._writeToOutput?.bind(this.rl);
      if (write) this.rl._writeToOutput = (s) => { if (!this.muted) write(s); };
    }
    this.rl.on('line', (line) => {
      if (this.waiting) { const w = this.waiting; this.waiting = null; w.resolve(line); } else this.lines.push(line);
    });
    this.rl.on('close', () => {
      this.closed = true;
      this.waiting?.reject(new Error('Setup was interrupted; nothing was saved.'));
    });
  }

  say(text = '') { this.output.write(`${text}\n`); }

  async ask(question, { fallback = '', secret = false } = {}) {
    const hint = fallback !== '' && fallback !== null ? ` [${secret ? 'keep the current one' : fallback}]` : '';
    this.output.write(`${question}${hint}: `);
    this.muted = secret;
    try {
      const line = this.lines.length
        ? this.lines.shift()
        : await new Promise((ok, no) => {
          if (this.closed) no(new Error('Setup was interrupted; nothing was saved.'));
          else this.waiting = { resolve: ok, reject: no };
        });
      return line.trim() || String(fallback ?? '');
    } finally {
      this.muted = false;
      if (secret) this.output.write('\n');
    }
  }

  /** Ask until `parse` accepts the answer. */
  async until(question, options, parse) {
    for (;;) {
      const answer = await this.ask(question, options);
      try {
        return await parse(answer);
      } catch (err) {
        this.say(`  ${err.message}`);
      }
    }
  }

  yes(question, fallback) {
    return this.until(`${question} (y/n)`, { fallback: fallback ? 'y' : 'n' }, (a) => {
      if (/^(y|yes|s|si|sì)$/i.test(a)) return true;
      if (/^(n|no)$/i.test(a)) return false;
      throw new Error('Please answer y or n.');
    });
  }

  choose(question, options, fallback) {
    this.say(question);
    options.forEach((o, i) => this.say(`  ${i + 1}. ${o.label}`));
    const at = options.findIndex((o) => o.value === fallback);
    return this.until('Number', { fallback: at === -1 ? '' : String(at + 1) }, (a) => {
      const o = options[Number(a) - 1];
      if (!o) throw new Error(`Choose a number from 1 to ${options.length}.`);
      return o.value;
    });
  }

  close() { this.rl.removeAllListeners('close'); this.rl.close(); }
}

/** How this was started, so that what is printed can be pasted. */
function commandName(script = process.argv[1] ?? '') {
  return script.endsWith('.js') ? `node ${/\s/.test(script) ? `"${script}"` : script}` : 'terminalmcp';
}

const cleanName = (s) => String(s ?? '').trim().replace(/[^a-z0-9._-]+/gi, '-').replace(/^[^a-z0-9]+/i, '').slice(0, 64);

function systemUser() {
  let name = '';
  try { name = userInfo().username; } catch { /* no passwd entry, as in some containers */ }
  name = cleanName(name);
  return name && name.toLowerCase() !== 'local' ? name : 'owner';
}

/** A folder somebody may be given: it exists, and the credentials are not in it. */
export function checkFolder(value, home) {
  const path = resolve(String(value).trim());
  if (!isAbsolute(String(value).trim())) throw new Error(`Give the full path (got ${JSON.stringify(value)}).`);
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`There is no folder at ${path}.`);
  const real = realPathOf(path);
  const secret = realPathOf(home);
  if (isInside(real, secret) || isInside(secret, real)) {
    throw new Error(`${path} contains the credentials of TerminalMCP (${home}). Choose a more specific folder.`);
  }
  return path;
}

function parseDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days) || days < 0 || days > 3650) throw new Error('A number of days, from 0 (until revoked) to 3650.');
  return days;
}

export function callbackUrls(provider, publicUrl) {
  // GitHub and ErvisioRepo both ignore the port of a loopback callback.
  return [publicUrl, 'http://127.0.0.1'].filter(Boolean).map((base) => `${base}/oauth/callback/${provider}`);
}

function appInstructions(name, publicUrl, info) {
  const [first, ...rest] = callbackUrls(name, publicUrl);
  return [
    '',
    `Register an application on ${info.label}, once per machine or one for all of them:`,
    `  ${info.registerUrl}`,
    '    Name          TerminalMCP',
    `    Homepage      ${publicUrl ?? 'http://127.0.0.1'}`,
    `    Callback URL  ${first}`,
    ...rest.map((u) => `                  ${u}`),
    '  Then create a client secret, and copy both values here.',
  ].join('\n');
}

async function findAccount(name, settings, login, { fetch: fetchImpl, say }) {
  const info = providerInfo(name, settings);
  // "name:id", for whoever already knows the id.
  const exact = /^(.+):(\d+)$/.exec(login);
  if (exact) return { id: Number(exact[2]), login: exact[1] };
  let account;
  try {
    account = await Provider.lookup(name, settings, login, fetchImpl);
  } catch (err) {
    say(`  ${info.label} does not say which account that is (${err.message}), so "${login}" will be tied to it at the first sign-in.`);
    return { id: null, login };
  }
  if (!account) throw new Error(`${info.label} has no account called "${login}".`);
  say(`  Found ${account.login} on ${info.label} (id ${account.id}).`);
  return account;
}

async function askLevels(ask, home, { levels, folders }, who) {
  ask.say(`What may ${who} do?`);
  for (const l of LEVELS) ask.say(`  ${l.padEnd(8)} ${LEVEL_LABELS[l]}`);
  ask.say('  (shell includes files and read; desktop is as powerful as shell)');
  const chosen = await ask.until('Permissions, separated by commas', { fallback: levels.join(',') }, (a) => {
    const out = parseLevels(a);
    if (!out.length) throw new Error('At least one.');
    return out;
  });
  if (expandLevels(chosen).includes('shell')) return { levels: chosen, folders: [] };
  const kept = await ask.until('In which folders? Full paths, separated by commas', { fallback: folders.join(', ') }, (a) => {
    const list = a.split(',').map((f) => f.trim()).filter(Boolean);
    if (!list.length) throw new Error('Without "shell" there has to be at least one folder.');
    return list.map((f) => checkFolder(f, home));
  });
  return { levels: chosen, folders: kept };
}

async function interview(ask, store, tools) {
  const before = store.settings();
  const s = structuredClone(before ?? defaultSettings());
  const { say } = tools;

  say('TerminalMCP setup');
  say('This decides who can use this machine over HTTP. A client on this machine that');
  say('starts the server itself (stdio) is not affected.');
  say();

  s.enabled = await ask.yes('Require a login or an access key?', before?.enabled ?? true);
  if (!s.enabled) return { settings: s, key: null };

  say();
  const current = s.tunnel?.mode ?? (s.publicUrl ? 'own' : 'local');
  const address = await ask.choose('How is this machine reached from outside?', [
    { value: 'local', label: 'It is not: only from this machine or this network' },
    { value: 'own', label: 'At my own address (reverse proxy, VPN, Tailscale...)' },
    { value: 'named', label: 'Through a Cloudflare tunnel with a fixed address (needs a domain on Cloudflare)' },
    { value: 'quick', label: 'Through a Cloudflare quick tunnel (new address at every start, access keys only)' },
  ], current);
  if (address === 'own' || address === 'named') {
    if (address === 'named') {
      say();
      say('In the Cloudflare dashboard, under Zero Trust > Networks > Tunnels, create a tunnel');
      say('and give it a public hostname that leads to  http://127.0.0.1:8787');
    }
    s.publicUrl = await ask.until('Public address', { fallback: s.publicUrl ?? '' }, (a) => {
      const url = parsePublicUrl(a);
      if (!url) throw new Error('For example https://pc1.example.com');
      return url;
    });
  } else {
    s.publicUrl = null;
  }
  if (address === 'named') {
    const token = await ask.until('Tunnel token', { fallback: s.tunnel?.token ?? '', secret: true }, (a) => {
      if (!a) throw new Error('It is the long value in the install command Cloudflare shows.');
      return a;
    });
    s.tunnel = { mode: 'named', token };
  } else {
    s.tunnel = address === 'quick' ? { mode: 'quick' } : null;
  }

  for (const name of PROVIDER_NAMES) {
    const info = providerInfo(name, s.providers[name]);
    say();
    if (!await ask.yes(`Sign in with ${info.label}?`, Boolean(s.providers[name]))) { delete s.providers[name]; continue; }
    say(appInstructions(name, s.publicUrl, info));
    const clientId = await ask.until('Client ID', { fallback: s.providers[name]?.clientId ?? '' }, (a) => {
      if (!/^[\x21-\x7e]+$/.test(a)) throw new Error('The client ID is needed.');
      return a;
    });
    const clientSecret = await ask.until('Client secret (or env:NAME to read it from a variable)', { fallback: s.providers[name]?.clientSecret ?? '', secret: true }, (a) => {
      if (!a) throw new Error('The client secret is needed.');
      return a;
    });
    s.providers[name] = { ...s.providers[name], clientId, clientSecret };
  }
  const active = Object.keys(s.providers);

  const askPerson = async (person, isOwner) => {
    const accounts = {};
    for (const name of active) {
      const info = providerInfo(name, s.providers[name]);
      const known = person.accounts?.[name];
      const whose = isOwner ? 'Your' : 'Their';
      await ask.until(`${whose} user name on ${info.label}${isOwner ? '' : ' (empty: none)'}`, { fallback: known?.login ?? '' }, async (a) => {
        if (!a) return;
        // Same name as before: keep the id it is tied to.
        accounts[name] = known?.id !== undefined && a.toLowerCase() === known.login.toLowerCase() ? known : await findAccount(name, s.providers[name], a, tools);
      });
    }
    return { ...person, accounts: { ...person.accounts, ...accounts } };
  };
  const askName = (question, fallback, taken) => ask.until(question, { fallback }, (a) => {
    const name = cleanName(a);
    if (!name || name !== a) throw new Error('Letters, digits, . _ and - only.');
    if (name.toLowerCase() === 'local') throw new Error('"local" is reserved.');
    if (taken.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new Error('That name is taken.');
    return name;
  });

  say();
  const owner = s.people[0] ?? { name: systemUser(), levels: [...LEVELS], folders: [], accounts: {} };
  owner.name = await askName('Your name here', owner.name, s.people.slice(1));
  s.people[0] = await askPerson(owner, true);
  s.people[0].folders = await ask.until(
    'Folders for a client that you do not let run commands (empty: where the server is started)',
    { fallback: owner.folders.join(', ') },
    (a) => a.split(',').map((f) => f.trim()).filter(Boolean).map((f) => checkFolder(f, store.home)),
  );

  for (;;) {
    say();
    say(`People: ${s.people.map((p) => `${p.name} (${p.levels.join(', ')})`).join('; ')}`);
    const action = await ask.choose('Anybody else?', [
      { value: 'done', label: 'No, go on' },
      { value: 'add', label: 'Add a person' },
      ...(s.people.length > 1 ? [{ value: 'remove', label: 'Remove a person' }] : []),
    ], 'done');
    if (action === 'done') break;
    if (action === 'remove') {
      const name = await ask.choose('Who?', s.people.slice(1).map((p) => ({ value: p.name, label: p.name })), null);
      s.people = s.people.filter((p) => p.name !== name);
      continue;
    }
    const name = await askName('Name', '', s.people);
    const person = await askPerson({ name, accounts: {} }, false);
    s.people.push({ ...person, ...await askLevels(ask, store.home, { levels: ['read'], folders: [] }, name) });
  }

  if (active.length) {
    say();
    const had = s.orgs.length > 0;
    if (had) say(`Organizations let in: ${s.orgs.map((o) => `${o.org} on ${o.provider} (${o.levels.join(', ')})`).join('; ')}`);
    if (await ask.yes(had ? 'Change the organizations?' : 'Let in every member of an organization?', false)) {
      s.orgs = [];
      do {
        const provider = active.length === 1
          ? active[0]
          : await ask.choose('On which service?', active.map((n) => ({ value: n, label: providerInfo(n, s.providers[n]).label })), active[0]);
        const org = await ask.until('Organization (empty: none)', {}, (a) => {
          if (a && !/^[a-z0-9][a-z0-9._-]*$/i.test(a)) throw new Error('Just its name, as in the address of its page.');
          return a;
        });
        if (!org) break;
        s.orgs.push({ provider, org, ...await askLevels(ask, store.home, { levels: ['read'], folders: [] }, `a member of ${org}`) });
      } while (await ask.yes('Another organization?', false));
    }
    say();
    s.sessionDays = await ask.until('Days before a login has to be repeated (0 = until revoked)', { fallback: String(s.sessionDays) }, parseDays);
  } else {
    s.orgs = [];
  }

  say();
  const needsKey = !active.length || address === 'quick';
  const key = await ask.yes('Create an access key now, to paste into a client?', needsKey && !store.state().tokens.length)
    ? await ask.ask('Name for the key', { fallback: 'default' })
    : null;
  return { settings: s, key };
}

const list = (v) => (v === undefined || v === true ? [] : (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean));
const text = (v, flag) => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`--${flag} needs a value${Array.isArray(v) ? ', once' : ''}.`);
  return v;
};

/** The same answers, from options. */
async function fromOptions(args, store, tools) {
  const s = structuredClone(store.settings() ?? defaultSettings());
  s.enabled = !args.disable;
  if (args.public_url !== undefined) s.publicUrl = parsePublicUrl(text(args.public_url, 'public-url'));
  if (args.tunnel_token !== undefined) s.tunnel = { mode: 'named', token: text(args.tunnel_token, 'tunnel-token') };
  if (args.quick_tunnel) { s.tunnel = { mode: 'quick' }; s.publicUrl = null; }
  if (args.no_tunnel) s.tunnel = null;
  if (args.session_days !== undefined) s.sessionDays = parseDays(text(args.session_days, 'session-days'));

  for (const name of PROVIDER_NAMES) {
    const id = text(args[`${name}_client_id`], `${name}-client-id`);
    const secret = text(args[`${name}_client_secret`], `${name}-client-secret`);
    const baseUrl = text(args[`${name}_url`], `${name}-url`);
    if (id || secret || baseUrl) {
      s.providers[name] = { ...s.providers[name], ...(id ? { clientId: id } : {}), ...(secret ? { clientSecret: secret } : {}), ...(baseUrl ? { baseUrl } : {}) };
    }
  }

  const name = text(args.person, 'person') ?? s.people[0]?.name ?? systemUser();
  let person = s.people.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!person) {
    // The first one is the owner; anybody after that starts with the least.
    person = { name, levels: s.people.length ? ['read'] : [...LEVELS], folders: [], accounts: {} };
    s.people.push(person);
  }
  if (args.levels !== undefined) person.levels = parseLevels(list(args.levels));
  if (args.folder !== undefined) person.folders = list(args.folder).map((f) => checkFolder(f, store.home));
  for (const provider of PROVIDER_NAMES) {
    const login = text(args[provider], provider);
    if (login) person.accounts = { ...person.accounts, [provider]: await findAccount(provider, s.providers[provider], login, tools) };
  }
  if (!expandLevels(person.levels).includes('shell') && !person.folders.length) {
    throw new Error(`${person.name} has no "shell" permission, so at least one --folder is needed.`);
  }

  if (args.org !== undefined) {
    const levels = parseLevels(list(args.org_levels ?? 'read'));
    const folders = list(args.org_folder).map((f) => checkFolder(f, store.home));
    if (!expandLevels(levels).includes('shell') && !folders.length) throw new Error('--org without the "shell" permission needs at least one --org-folder.');
    for (const item of list(args.org)) {
      const [provider, org, more] = item.split(':');
      if (!org || more !== undefined) throw new Error(`--org ${item}: write it as github:NAME or ervisio:NAME.`);
      s.orgs = [...s.orgs.filter((o) => !(o.provider === provider && o.org.toLowerCase() === org.toLowerCase())), { provider, org, levels, folders }];
    }
  }
  return { settings: s, key: args.key === true ? 'default' : text(args.key, 'key') ?? null, person: person.name };
}

export function describeSettings(s) {
  const out = [`authentication  ${s.enabled ? 'required over HTTP' : 'OFF'}`];
  if (!s.enabled) return out;
  const tunnel = s.tunnel?.mode === 'named' ? ' (Cloudflare tunnel)' : s.tunnel?.mode === 'quick' ? 'Cloudflare quick tunnel, new at every start' : '';
  out.push(`address         ${s.publicUrl ?? (tunnel || 'this machine and its network')}${s.publicUrl ? tunnel : ''}`);
  out.push(`sign-in         ${Object.entries(s.providers).map(([n, p]) => providerInfo(n, p).label).join(', ') || 'none, access keys only'}`);
  if (Object.keys(s.providers).length) out.push(`login lasts     ${s.sessionDays ? `${s.sessionDays} day(s)` : 'until revoked'}`);
  for (const p of s.people) {
    const accounts = Object.entries(p.accounts).map(([n, a]) => `${a.login} on ${n}${a.id === null ? ' (tied at first sign-in)' : ` (id ${a.id})`}`);
    const where = p.folders.length ? `${p.levels.includes('shell') ? '; clients without shell see' : ' in'} ${p.folders.join(', ')}` : '';
    out.push(`person          ${p.name}: ${p.levels.join(', ')}${where}${accounts.length ? ` — ${accounts.join(', ')}` : ''}`);
  }
  for (const o of s.orgs) out.push(`organization    ${o.org} on ${o.provider}: ${o.levels.join(', ')}${o.folders.length ? ` in ${o.folders.join(', ')}` : ''}`);
  return out;
}

export function keyInstructions(secret, url) {
  return [
    '',
    'Access key, shown only this once:',
    '',
    `  ${secret}`,
    '',
    'Claude Code:',
    `  claude mcp add --transport http terminal ${url} --header "Authorization: Bearer ${secret}"`,
    'Claude (web, desktop, mobile): add a custom connector, and under its authentication',
    'choose a request header named Authorization with the value:',
    `  Bearer ${secret}`,
  ].join('\n');
}

export async function runSetup({ store, args = {}, input = process.stdin, output = process.stdout, fetch: fetchImpl }) {
  const say = (line = '') => output.write(`${line}\n`);
  const tools = { say, fetch: fetchImpl };
  let answers;
  if (args.yes || args.disable) {
    answers = await fromOptions(args, store, tools);
  } else {
    const ask = new Prompter(input, output);
    try {
      answers = await interview(ask, store, tools);
    } finally {
      ask.close();
    }
  }

  const { settings } = answers;
  if (settings.enabled && settings.sessionDays === undefined) settings.sessionDays = DEFAULT_SESSION_DAYS;
  validateSettings(settings);
  // Replace, not merge: what was removed in the interview has to go.
  store.updateSettings(() => settings);
  const saved = store.settings();

  say();
  say(`Saved in ${store.settingsFile}`);
  for (const line of describeSettings(saved)) say(`  ${line}`);
  if (!saved.enabled) {
    say();
    say('Over HTTP, whoever can reach the port has a shell on this machine.');
    return 0;
  }

  const url = `${saved.publicUrl ?? 'http://127.0.0.1:8787'}/mcp`;
  if (answers.key) {
    const { secret } = store.createToken({ name: answers.key, person: answers.person ?? saved.people[0].name });
    say(keyInstructions(secret, saved.tunnel?.mode === 'quick' ? '<the address printed at startup>/mcp' : url));
  }
  say();
  say('Start the server:');
  say(`  ${commandName()} --http`);
  if (Object.keys(saved.providers).length) {
    say('and connect a client; it opens the browser to sign in:');
    say(`  claude mcp add --transport http terminal ${url}`);
  }
  return 0;
}

/** `terminalmcp key create | list | revoke` */
export function runKeys({ store, args, output = process.stdout }) {
  const say = (line = '') => output.write(`${line}\n`);
  const [, action, id] = args._;
  const settings = store.settings();
  if (!settings) throw new Error('Run "terminalmcp setup" first.');

  if (action === 'create') {
    const person = text(args.person, 'person') ?? settings.people[0]?.name;
    const { secret, record } = store.createToken({
      name: text(args.name, 'name') ?? 'default',
      person,
      levels: args.levels === undefined ? undefined : parseLevels(list(args.levels)),
      days: args.days === undefined ? 0 : parseDays(text(args.days, 'days')),
    });
    say(`Created "${record.name}" (${record.id}) for ${record.person}: ${record.levels.join(', ')}${record.expiresAt ? `, until ${new Date(record.expiresAt).toISOString().slice(0, 10)}` : ''}`);
    say(keyInstructions(secret, `${settings.publicUrl ?? 'http://127.0.0.1:8787'}/mcp`));
    if (!settings.enabled) say('\nNote: authentication is off, so nobody is asked for it. Run "terminalmcp setup" to turn it on.');
    return 0;
  }

  if (action === 'list' || action === undefined) {
    for (const line of describeSettings(settings)) say(line);
    const { tokens, grants } = store.state();
    const day = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : 'never');
    say();
    say(tokens.length ? 'Access keys' : 'No access keys.');
    for (const t of tokens) say(`  ${t.id}  ${t.name} — ${t.person}: ${t.levels.join(', ')}; last used ${day(t.lastUsedAt)}; expires ${day(t.expiresAt)}`);
    say(grants.length ? 'Logins' : 'No logins.');
    for (const g of grants) say(`  ${g.id}  ${g.clientName} — ${g.identity.login} on ${g.identity.provider}: ${g.levels.join(', ')}; last used ${day(g.lastUsedAt)}; expires ${day(g.expiresAt)}`);
    return 0;
  }

  if (action === 'revoke') {
    if (!id) throw new Error('Which one? terminalmcp key revoke <id>, with the id from "terminalmcp key list".');
    const gone = store.revoke(id);
    if (!gone) throw new Error(`Nothing has the id "${id}". See "terminalmcp key list".`);
    say(`Revoked ${gone.name ?? `${gone.clientName} of ${gone.identity.login}`} (${id}). It stops working at once.`);
    return 0;
  }
  throw new Error(`Unknown command "key ${action}". Use create, list or revoke.`);
}

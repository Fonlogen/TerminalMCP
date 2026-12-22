// `terminalmcp setup`: who may use this machine from outside, and how.
//
// Everything it asks can also be given as an option, for a machine nobody is
// sitting at (`--yes`). Running it again starts from the current answers.

import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { Approvals } from './approvals.js';
import { approvalsFromSetup, askApprovals, describeApprovals } from './approvals-setup.js';
import { LEVELS, labelOf, expandLevels, normaliseMachines, parseLevels } from './access.js';
import { overlaps } from './guards.js';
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
      this.waiting?.reject(new Error('Interrupted; nothing was saved.'));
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
          if (this.closed) no(new Error('Interrupted; nothing was saved.'));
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

/** One question on its own. */
export async function askOnce(question, options, { input = process.stdin, output = process.stdout } = {}) {
  const ask = new Prompter(input, output);
  try { return await ask.ask(question, options); } finally { ask.close(); }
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
  if (overlaps(path, home)) {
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

/** { id, login, note } for a login name. The id is null when the service will not tell. */
export async function lookupAccount(name, settings, login, fetchImpl) {
  const info = providerInfo(name, settings);
  // "name:id", for whoever already knows the id.
  const exact = /^([^\s:]+):(\d+)$/.exec(login);
  if (exact) return { id: Number(exact[2]), login: exact[1], note: null };
  if (!/^[^\s:]+$/.test(login)) throw new Error(`"${login}" is not a user name on ${info.label}.`);
  let account;
  try {
    account = await Provider.lookup(name, settings, login, fetchImpl);
  } catch (err) {
    return {
      id: null,
      login,
      note: `${info.label} does not say which account that is (${err.message}), so "${login}" will be tied to it at the first sign-in. To settle it now, write it as ${login}:<numeric id>.`,
    };
  }
  if (!account) throw new Error(`${info.label} has no account called "${login}".`);
  return { ...account, note: `Found ${account.login} on ${info.label} (id ${account.id}).` };
}

async function findAccount(name, settings, login, { fetch: fetchImpl, say }) {
  const { note, ...account } = await lookupAccount(name, settings, login, fetchImpl);
  if (note) say(`  ${note}`);
  return account;
}

async function askMachines(ask, store, machines) {
  return ask.until('On which machines? (names separated by commas, or all)', { fallback: machines.includes('*') ? 'all' : machines.join(',') }, (a) => store._existing(a.split(',')));
}

async function askLevels(ask, store, { levels, folders }, who) {
  ask.say(`What may ${who} do?`);
  for (const l of LEVELS) ask.say(`  ${l.padEnd(8)} ${labelOf(l, store.hub)}`);
  ask.say('  (shell includes files and read; desktop is as powerful as shell)');
  const chosen = await ask.until('Permissions, separated by commas', { fallback: levels.join(',') }, (a) => {
    const out = parseLevels(a);
    if (!out.length) throw new Error('At least one.');
    return out;
  });
  // The folders of a machine behind a hub are its own business.
  if (store.hub) return { levels: chosen, folders: [], machines: await askMachines(ask, store, ['*']) };
  if (expandLevels(chosen).includes('shell')) return { levels: chosen, folders: [] };
  const kept = await ask.until('In which folders? Full paths, separated by commas', { fallback: folders.join(', ') }, (a) => {
    const list = a.split(',').map((f) => f.trim()).filter(Boolean);
    if (!list.length) throw new Error('Without "shell" there has to be at least one folder.');
    return list.map((f) => checkFolder(f, store.home));
  });
  return { levels: chosen, folders: kept };
}

async function interview(ask, store, tools) {
  const before = store.settings();
  const s = structuredClone(before ?? defaultSettings());
  for (const p of s.people) p.was = p.name;
  const { say } = tools;

  if (store.hub) {
    say('Setup of the hub');
    say('This decides who can reach the machines that join it. None of it applies to this');
    say('computer itself: the hub runs nothing here.');
    s.enabled = true;
  } else {
    say('TerminalMCP setup');
    say('This decides who can use this machine over HTTP. A client on this machine that');
    say('starts the server itself (stdio) is not affected.');
    say();

    s.enabled = await ask.yes('Require a login or an access key?', before?.enabled ?? true);
    if (!s.enabled) return { settings: s, key: null };
  }

  say();
  const current = s.tunnel?.mode ?? (s.publicUrl ? 'own' : 'local');
  const address = await ask.choose(store.hub ? 'How do the machines and the clients reach the hub?' : 'How is this machine reached from outside?', [
    { value: 'local', label: 'It is not: only from this machine or this network' },
    { value: 'own', label: 'At my own address (reverse proxy, VPN, Tailscale...)' },
    { value: 'named', label: 'Through a Cloudflare tunnel with a fixed address (needs a domain on Cloudflare)' },
    // The machines have to find it again tomorrow.
    ...(store.hub ? [] : [{ value: 'quick', label: 'Through a Cloudflare quick tunnel (new address at every start, access keys only)' }]),
  ], current);
  if (address === 'own' || address === 'named') {
    if (address === 'named') {
      say();
      say('In the Cloudflare dashboard, under Zero Trust > Networks > Tunnels, create a tunnel');
      say('and give it a public hostname that leads to  ' + store.localUrl);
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
  const owner = s.people[0] ?? { was: null, name: systemUser(), levels: [...LEVELS], folders: [], accounts: {} };
  owner.name = await askName('Your name here', owner.name, s.people.slice(1));
  s.people[0] = await askPerson(owner, true);
  if (!store.hub) s.people[0].folders = await ask.until(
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
    const person = await askPerson({ was: null, name, accounts: {} }, false);
    s.people.push({ ...person, ...await askLevels(ask, store, { levels: ['read'], folders: [] }, name) });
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
        s.orgs.push({ provider, org, ...await askLevels(ask, store, { levels: ['read'], folders: [] }, `a member of ${org}`) });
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

/** An option that is a list. Given without a value it is a mistake, not an empty list. */
export const listOf = (v, flag) => {
  if (v === undefined) return [];
  const out = [v].flat().flatMap((x) => (x === true ? [] : String(x).split(','))).map((x) => x.trim()).filter(Boolean);
  if (!out.length) throw new Error(`--${flag} needs a value.`);
  return out;
};
const text = (v, flag) => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`--${flag} needs a value${Array.isArray(v) ? ', once' : ''}.`);
  return v;
};

/** The same answers, from options. */
async function fromOptions(args, store, tools) {
  const s = structuredClone(store.settings() ?? defaultSettings());
  if (store.hub && args.disable) throw new Error('A hub always asks who is there: without that, anybody could use every machine behind it.');
  if (store.hub && args.quick_tunnel) throw new Error('The address of a quick tunnel changes at every start, and the machines have to find the hub again. Use a tunnel with a fixed address.');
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
  if (args.levels !== undefined) person.levels = parseLevels(listOf(args.levels, 'levels'));
  if (args.machines !== undefined) person.machines = store._existing(listOf(args.machines, 'machines'));
  if (args.folder !== undefined && !store.hub) person.folders = listOf(args.folder, 'folder').map((f) => checkFolder(f, store.home));
  for (const provider of PROVIDER_NAMES) {
    const login = text(args[provider], provider);
    if (login) person.accounts = { ...person.accounts, [provider]: await findAccount(provider, s.providers[provider], login, tools) };
  }
  if (!store.hub && !expandLevels(person.levels).includes('shell') && !person.folders.length) {
    throw new Error(`${person.name} has no "shell" permission, so at least one --folder is needed.`);
  }

  if (args.org !== undefined) {
    for (const item of listOf(args.org, 'org')) {
      const [provider, org, more] = item.split(':');
      if (!org || more !== undefined) throw new Error(`--org ${item}: write it as github:NAME or ervisio:NAME.`);
      const is = (o) => o.provider === provider && o.org.toLowerCase() === org.toLowerCase();
      // What is not said stays as it was: changing one thing about them must
      // not quietly widen another.
      const rule = { levels: ['read'], folders: [], ...s.orgs.find(is), provider, org };
      if (args.org_levels !== undefined) rule.levels = parseLevels(listOf(args.org_levels, 'org-levels'));
      if (args.org_folder !== undefined) rule.folders = listOf(args.org_folder, 'org-folder').map((f) => checkFolder(f, store.home));
      if (args.org_machines !== undefined) rule.machines = store._existing(listOf(args.org_machines, 'org-machines'));
      if (!store.hub && !expandLevels(rule.levels).includes('shell') && !rule.folders.length) throw new Error('--org without the "shell" permission needs at least one --org-folder.');
      s.orgs = [...s.orgs.filter((o) => !is(o)), rule];
    }
  }
  return { settings: s, key: args.key === true ? 'default' : text(args.key, 'key') ?? null, person: person.name };
}

/** An error that says which field of the form it is about. */
function inField(field, fn) {
  const fail = (err) => { throw Object.assign(new Error(err.message), { field }); };
  try {
    const out = fn();
    return out instanceof Promise ? out.catch(fail) : out;
  } catch (err) {
    return fail(err);
  }
}

/**
 * The same answers once more, from the panel: the whole form at once. Fields
 * are named by where they are, "people.1.folders", so the page can point.
 */
export async function applyForm({ store, form, fetch: fetchImpl, tunnelOpen = false }) {
  const before = store.settings() ?? defaultSettings();
  const s = structuredClone(before);
  const notes = [];
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const rows = (v) => (Array.isArray(v) ? v : []);

  s.enabled = form.enabled === true;
  if (!s.enabled && store.hub) throw Object.assign(new Error('A hub always asks who is there.'), { field: 'enabled' });
  if (!s.enabled) {
    if (tunnelOpen) throw Object.assign(new Error('A tunnel is open: without a login, everybody would have a shell on this machine. Restart without the tunnel first.'), { field: 'enabled' });
    // Only the switch: turning it off is not the moment to lose the rest.
    store.updateSettings((x) => { x.enabled = false; });
    return { notes };
  }

  const { address } = form;
  if (!['local', 'own', 'named', ...(store.hub ? [] : ['quick'])].includes(address)) throw Object.assign(new Error('Choose how this machine is reached.'), { field: 'address' });
  s.publicUrl = address === 'own' || address === 'named'
    ? inField('publicUrl', () => {
      const url = parsePublicUrl(str(form.publicUrl));
      if (!url) throw new Error('The address is needed, for example https://pc1.example.com');
      return url;
    })
    : null;
  s.tunnel = address === 'quick' ? { mode: 'quick' } : null;
  if (address === 'named') {
    const token = str(form.tunnelToken) || (before.tunnel?.mode === 'named' ? before.tunnel.token : '');
    if (!token) throw Object.assign(new Error('The tunnel token is needed: the long value in the install command Cloudflare shows.'), { field: 'tunnelToken' });
    s.tunnel = { mode: 'named', token };
  }
  s.sessionDays = inField('sessionDays', () => parseDays(form.sessionDays));

  s.providers = {};
  for (const name of PROVIDER_NAMES) {
    const p = form.providers?.[name];
    if (!p?.on) continue;
    const clientId = str(p.clientId);
    const clientSecret = str(p.clientSecret) || before.providers[name]?.clientSecret;
    if (!/^[\x21-\x7e]+$/.test(clientId)) throw Object.assign(new Error('The client ID is needed.'), { field: `providers.${name}.clientId` });
    if (!clientSecret) throw Object.assign(new Error('The client secret is needed.'), { field: `providers.${name}.clientSecret` });
    s.providers[name] = { ...before.providers[name], clientId, clientSecret };
  }

  const levelsOf = (row, field) => inField(`${field}.levels`, () => {
    const levels = parseLevels(rows(row.levels));
    if (!levels.length) throw new Error('Choose at least one permission.');
    return levels;
  });
  const machinesOf = (row, field) => inField(`${field}.machines`, () => {
    if (!store.hub) return normaliseMachines(undefined);
    const machines = store._existing(rows(row.machines));
    if (!machines.length) throw new Error('Choose at least one machine.');
    return machines;
  });
  const foldersOf = (row, levels, field) => inField(`${field}.folders`, () => {
    if (store.hub) return [];
    const folders = rows(row.folders).map(str).filter(Boolean).map((f) => checkFolder(f, store.home));
    if (!folders.length && !expandLevels(levels).includes('shell')) throw new Error('Without "shell" there has to be at least one folder.');
    return folders;
  });

  const seen = new Set();
  s.people = [];
  for (const [i, row] of rows(form.people).entries()) {
    const field = `people.${i}`;
    const name = str(row?.name);
    if (!name || cleanName(name) !== name) throw Object.assign(new Error('A name of letters, digits, . _ and - only.'), { field: `${field}.name` });
    if (name.toLowerCase() === 'local') throw Object.assign(new Error('"local" is reserved, pick another name.'), { field: `${field}.name` });
    if (seen.has(name.toLowerCase())) throw Object.assign(new Error('That name is listed twice.'), { field: `${field}.name` });
    seen.add(name.toLowerCase());
    const old = before.people.find((p) => p.name === row.was);
    const levels = levelsOf(row, field);
    const accounts = {};
    for (const provider of PROVIDER_NAMES) {
      const login = str(row.accounts?.[provider]);
      const known = old?.accounts?.[provider];
      if (!login) continue;
      if (known && login.toLowerCase() === String(known.login).toLowerCase()) { accounts[provider] = known; continue; }
      const { note, ...account } = await inField(`${field}.${provider}`, () => lookupAccount(provider, s.providers[provider], login, fetchImpl));
      accounts[provider] = account;
      if (note) notes.push(note);
    }
    s.people.push({ was: old?.name ?? null, name, levels, folders: foldersOf(row, levels, field), machines: machinesOf(row, field), accounts });
  }
  if (!s.people.length) throw Object.assign(new Error('Somebody has to be able to come in: add yourself.'), { field: 'people' });

  s.orgs = [];
  for (const [i, row] of rows(form.orgs).entries()) {
    const field = `orgs.${i}`;
    const org = str(row?.org);
    if (!Object.hasOwn(s.providers, row?.provider)) throw Object.assign(new Error('Turn that sign-in on first.'), { field: `${field}.provider` });
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(org)) throw Object.assign(new Error('Just its name, as in the address of its page.'), { field: `${field}.org` });
    const levels = levelsOf(row, field);
    s.orgs.push({ provider: row.provider, org, levels, folders: foldersOf(row, levels, field), machines: machinesOf(row, field) });
  }

  store.saveSettings(validateSettings(s));
  return { notes };
}

const machineText = (list) => (!list || list.includes('*') ? 'every machine' : list.join(', ') || 'no machine');

export function describeSettings(s, { hub = false } = {}) {
  const on = (x) => (hub ? ` on ${machineText(x.machines)}` : '');
  const out = [`authentication  ${s.enabled ? 'required over HTTP' : 'OFF'}`];
  if (!s.enabled) return out;
  const tunnel = s.tunnel?.mode === 'named' ? ' (Cloudflare tunnel)' : s.tunnel?.mode === 'quick' ? 'Cloudflare quick tunnel, new at every start' : '';
  out.push(`address         ${s.publicUrl ?? (tunnel || 'this machine and its network')}${s.publicUrl ? tunnel : ''}`);
  out.push(`sign-in         ${Object.entries(s.providers).map(([n, p]) => providerInfo(n, p).label).join(', ') || 'none, access keys only'}`);
  if (Object.keys(s.providers).length) out.push(`login lasts     ${s.sessionDays ? `${s.sessionDays} day(s)` : 'until revoked'}`);
  for (const p of s.people) {
    const accounts = Object.entries(p.accounts).map(([n, a]) => `${a.login} on ${n}${a.id === null ? ' (tied at first sign-in)' : ` (id ${a.id})`}`);
    const where = p.folders.length ? `${p.levels.includes('shell') ? '; clients without shell see' : ' in'} ${p.folders.join(', ')}` : '';
    out.push(`person          ${p.name}: ${p.levels.join(', ')}${on(p)}${where}${accounts.length ? ` — ${accounts.join(', ')}` : ''}`);
  }
  for (const o of s.orgs) out.push(`organization    ${o.org} on ${o.provider}: ${o.levels.join(', ')}${on(o)}${o.folders.length ? ` in ${o.folders.join(', ')}` : ''}`);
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
  const approvals = new Approvals({ home: store.home, command: store.command });
  let answers;
  let asking;
  if (args.yes || args.disable) {
    answers = await fromOptions(args, store, tools);
    asking = await approvalsFromSetup(args, approvals, say);
  } else {
    const ask = new Prompter(input, output);
    try {
      answers = await interview(ask, store, tools);
      asking = await askApprovals(ask, approvals, say).catch((err) => {
        // Answers from a file that was written before there was this question.
        if (input.isTTY || !ask.closed) throw err;
        say();
        return null;
      });
    } finally {
      ask.close();
    }
  }

  const { settings } = answers;
  if (settings.enabled && settings.sessionDays === undefined) settings.sessionDays = DEFAULT_SESSION_DAYS;
  validateSettings(settings);
  // Replace, not merge: what was removed in the interview has to go.
  const saved = store.saveSettings(settings);
  if (asking) approvals.save(asking);

  say();
  say(`Saved in ${store.settingsFile}`);
  for (const line of describeSettings(saved, store)) say(`  ${line}`);
  say(`  You are ${describeApprovals(approvals)}`);
  if (!saved.enabled) {
    say();
    say('Over HTTP, whoever can reach the port has a shell on this machine.');
    return 0;
  }

  const url = `${saved.publicUrl ?? store.localUrl}/mcp`;
  if (answers.key) {
    const { secret } = store.createToken({ name: answers.key, person: answers.person ?? saved.people[0].name });
    say(keyInstructions(secret, saved.tunnel?.mode === 'quick' ? '<the address printed at startup>/mcp' : url));
  }
  say();
  if (store.hub) {
    say('Start the hub:');
    say(`  ${commandName()} hub`);
    say('and make a code for each machine that should join it:');
    say(`  ${commandName()} hub invite`);
  } else {
    say('Start the server:');
    say(`  ${commandName()} --http`);
  }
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
  const me = store.command;
  const on = (x) => (store.hub ? ` on ${machineText(x.machines)}` : '');
  const settings = store.settings();
  if (!settings) throw new Error(`Run "${me} setup" first.`);

  if (action === 'create') {
    const person = text(args.person, 'person') ?? settings.people[0]?.name;
    const { secret, record } = store.createToken({
      name: text(args.name, 'name') ?? 'default',
      person,
      levels: args.levels === undefined ? undefined : parseLevels(listOf(args.levels, 'levels')),
      machines: args.machines === undefined ? undefined : listOf(args.machines, 'machines'),
      days: args.days === undefined ? 0 : parseDays(text(args.days, 'days')),
    });
    say(`Created "${record.name}" (${record.id}) for ${record.person}: ${record.levels.join(', ')}${on(record)}${record.expiresAt ? `, until ${new Date(record.expiresAt).toISOString().slice(0, 10)}` : ''}`);
    say(keyInstructions(secret, `${settings.publicUrl ?? store.localUrl}/mcp`));
    if (!settings.enabled) say('\nNote: authentication is off, so nobody is asked for it. Run "terminalmcp setup" to turn it on.');
    return 0;
  }

  if (action === 'list' || action === undefined) {
    for (const line of describeSettings(settings, store)) say(line);
    const { tokens, grants } = store.state();
    const day = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : 'never');
    say();
    say(tokens.length ? 'Access keys' : 'No access keys.');
    for (const t of tokens) say(`  ${t.id}  ${t.name} — ${t.person}: ${t.levels.join(', ')}${on(t)}; last used ${day(t.lastUsedAt)}; expires ${day(t.expiresAt)}`);
    say(grants.length ? 'Logins' : 'No logins.');
    for (const g of grants) say(`  ${g.id}  ${g.clientName} — ${g.identity.login} on ${g.identity.provider}: ${g.levels.join(', ')}${on(g)}; last used ${day(g.lastUsedAt)}; expires ${day(g.expiresAt)}`);
    return 0;
  }

  if (action === 'revoke') {
    if (!id) throw new Error(`Which one? ${me} key revoke <id>, with the id from "${me} key list".`);
    const gone = store.revoke(id);
    if (!gone) throw new Error(`Nothing has the id "${id}". See "${me} key list".`);
    say(`Revoked ${gone.name ?? `${gone.clientName} of ${gone.identity.login}`} (${id}). It stops working at once.`);
    return 0;
  }
  throw new Error(`Unknown command "key ${action}". Use create, list or revoke.`);
}

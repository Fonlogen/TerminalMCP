// Where authentication lives on disk: ~/.terminalmcp (or $TERMINALMCP_HOME).
//
//   auth.json        what the owner decided: people, providers, permissions
//   auth-state.json  what the server keeps: hashes of tokens and logins
//
// Deliberately NOT part of terminalmcp.config.json. That file is looked up in
// the working directory first, so a cloned repository can carry one — and it
// must not be able to switch authentication off or add somebody to the list.
//
// Tokens are kept as SHA-256 only: they are 256 random bits, so there is
// nothing to guess and nothing to salt, and reading the file yields no way in.

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { LEVELS, normaliseLevels, normaliseMachines } from '../access.js';
import { authHome } from '../home.js';

export const PROVIDER_NAMES = ['github', 'ervisio'];
export const DEFAULT_SESSION_DAYS = 30;

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const RESERVED = new Set(['local']);
// "all" is how one says every machine.
const NOT_A_MACHINE = new Set(['all']);
const LOCK_STALE_MS = 10000;

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const randomToken = (prefix = '') => prefix + randomBytes(32).toString('base64url');

export function defaultSettings() {
  return {
    version: 1,
    enabled: true,
    publicUrl: null,
    // How long a login lasts before it has to be repeated. 0 = until revoked.
    sessionDays: DEFAULT_SESSION_DAYS,
    providers: {},
    people: [],
    orgs: [],
    tunnel: null,
  };
}

const emptyState = () => ({
  version: 1, key: randomBytes(32).toString('base64url'), tokens: [], grants: [],
  // Of a hub: what has joined, and the codes that let something join.
  machines: [], invites: [],
});

const INVITE_MS = 15 * 60 * 1000;

/** An https origin, or http on this machine. No path: the OAuth URLs hang off the root. */
export function parsePublicUrl(value) {
  if (value === null || value === undefined || value === '') return null;
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error(`Not a URL: ${value}. Example: https://pc1.example.com`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackName(url.hostname))) {
    throw new Error(`The public address must start with https:// (got ${url.protocol}//). Logins and tokens travel over it.`);
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username) {
    throw new Error(`The public address must be just https://host, without a path (got ${value}).`);
  }
  return url.origin;
}

export function isLoopbackName(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * Check the settings and fill in what is missing. Anything that does not make
 * sense throws: the alternative is guessing who gets a shell.
 */
export function validateSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('must be a JSON object');
  const out = { ...defaultSettings(), ...raw };
  if (typeof out.enabled !== 'boolean') throw new Error('"enabled" must be true or false');
  out.publicUrl = parsePublicUrl(out.publicUrl);
  if (typeof out.sessionDays !== 'number' || !(out.sessionDays >= 0) || out.sessionDays > 3650) {
    throw new Error('"sessionDays" must be a number of days from 0 (until revoked) to 3650');
  }

  if (!out.providers || typeof out.providers !== 'object' || Array.isArray(out.providers)) throw new Error('"providers" must be an object');
  for (const [name, p] of Object.entries(out.providers)) {
    if (!PROVIDER_NAMES.includes(name)) throw new Error(`unknown provider "${name}" (known: ${PROVIDER_NAMES.join(', ')})`);
    if (!p || typeof p.clientId !== 'string' || !p.clientId.trim()) throw new Error(`provider "${name}" has no clientId`);
    if (typeof p.clientSecret !== 'string' || !p.clientSecret.trim()) throw new Error(`provider "${name}" has no clientSecret`);
    if (p.baseUrl !== undefined) {
      try { parsePublicUrl(p.baseUrl); } catch (err) { throw new Error(`provider "${name}": ${err.message.replace('public address', 'address')}`); }
    }
  }

  const names = new Set();
  if (!Array.isArray(out.people)) throw new Error('"people" must be a list');
  out.people = out.people.map((p) => {
    if (typeof p?.name !== 'string' || !NAME_RE.test(p.name)) throw new Error(`bad name ${JSON.stringify(p?.name)}: letters, digits, . _ -`);
    const key = p.name.toLowerCase();
    if (RESERVED.has(key)) throw new Error(`"${p.name}" is reserved, pick another name`);
    if (names.has(key)) throw new Error(`"${p.name}" is listed twice`);
    names.add(key);
    return { ...p, levels: checkLevels(p.levels, p.name), folders: checkFolders(p.folders, p.name), machines: checkMachines(p.machines, p.name), accounts: p.accounts ?? {} };
  });

  if (!Array.isArray(out.orgs)) throw new Error('"orgs" must be a list');
  out.orgs = out.orgs.map((o) => {
    if (!PROVIDER_NAMES.includes(o?.provider)) throw new Error(`organization "${o?.org}" needs a provider (${PROVIDER_NAMES.join(' or ')})`);
    if (typeof o.org !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(o.org)) throw new Error(`bad organization name ${JSON.stringify(o.org)}`);
    return { ...o, levels: checkLevels(o.levels, o.org), folders: checkFolders(o.folders, o.org), machines: checkMachines(o.machines, o.org) };
  });
  return out;
}

function checkLevels(levels, who) {
  if (!Array.isArray(levels)) throw new Error(`"${who}" has no permissions list`);
  const bad = levels.filter((l) => !LEVELS.includes(l));
  if (bad.length) throw new Error(`"${who}" has an unknown permission: ${bad.join(', ')}`);
  return normaliseLevels(levels);
}

function checkMachines(machines, who) {
  const list = normaliseMachines(machines);
  if (!list.every((n) => n === '*' || NAME_RE.test(n))) throw new Error(`the machines of "${who}" must be a list of names, or ["*"]`);
  return list;
}

function checkFolders(folders, who) {
  if (folders === undefined || folders === null) return [];
  if (!Array.isArray(folders) || folders.some((f) => typeof f !== 'string' || !isAbsolute(f))) {
    throw new Error(`the folders of "${who}" must be a list of absolute paths`);
  }
  return folders.map((f) => resolve(f));
}

function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${file}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
}

/** Changes whenever the file does; null when it is not there. */
function fingerprint(file) {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The settings' view of an account: by its id, then by the organizations it
 * belongs to. Null when it is not on the list.
 */
export function whoIs(settings, identity) {
  const person = settings.people.find((p) => {
    const account = p.accounts?.[identity.provider];
    return account && account.id !== null && account.id !== undefined && String(account.id) === String(identity.id);
  });
  if (person) return { user: person.name, levels: person.levels, folders: person.folders, machines: person.machines, rules: [person], person };

  const rules = settings.orgs.filter((o) => o.provider === identity.provider && identity.orgs.includes(o.org.toLowerCase()));
  if (!rules.length) return null;
  return {
    // Keyed by id: a login name can change hands.
    user: `${identity.provider}:${identity.id}`,
    levels: LEVELS.filter((l) => rules.some((r) => r.levels.includes(l))),
    folders: [...new Set(rules.flatMap((r) => r.folders))],
    machines: normaliseMachines(rules.flatMap((r) => r.machines)),
    // The three above are for showing. What counts is each rule by itself.
    rules,
    person: null,
  };
}

export class AuthStore {
  /** `hub` is for the settings of a hub: the same files, in a folder of their own. */
  constructor(home = authHome(), { hub = false, port = 8787 } = {}) {
    this.home = home;
    this.hub = hub;
    this.localUrl = `http://127.0.0.1:${port}`;
    // What to type in front of "setup", "key", "unblock"…
    this.command = hub ? 'terminalmcp hub' : 'terminalmcp';
    this.settingsFile = join(home, 'auth.json');
    this.stateFile = join(home, 'auth-state.json');
    this.cache = {};
  }

  /**
   * The settings, or null when setup was never run. Throws when the file is
   * there but broken: a server that cannot tell who is allowed must not decide
   * that everybody is.
   */
  settings() {
    return this._read('settings', this.settingsFile, (raw) => {
      try {
        return raw === null ? null : validateSettings(raw);
      } catch (err) {
        throw new Error(`${this.settingsFile}: ${err.message}`);
      }
    });
  }

  state() {
    return this._read('state', this.stateFile, (raw) => ({ ...emptyState(), ...(raw ?? {}) }));
  }

  /** Re-read only when the file changed: `terminalmcp token revoke` must bite at once. */
  _read(slot, file, parse) {
    const mark = fingerprint(file);
    const hit = this.cache[slot];
    if (hit && hit.mark === mark) return hit.value;
    const value = parse(readJson(file));
    this.cache[slot] = { mark, value };
    return value;
  }

  updateSettings(change) {
    return this._locked(() => {
      const next = structuredClone(this.settings() ?? defaultSettings());
      const out = change(next) ?? next;
      this._write(this.settingsFile, validateSettings(out));
      return this.settings();
    });
  }

  /**
   * Replace the settings, and drop the keys and logins of whoever is no longer
   * in them. Otherwise they would come back to life the day somebody of the
   * same name is added — or at once, if that happens in the same change. So
   * each person says who they were before, in `was`: null for a new one, and
   * left out by whoever changes the settings without touching the people.
   */
  saveSettings(settings) {
    const now = new Map();
    for (const { was, name } of settings.people) if (was !== null) now.set(was ?? name, name);
    // Somebody who is new is somebody else, also under a name there was before:
    // what the other one has left behind is not theirs.
    const before = this.settings()?.people ?? [];
    const uidOf = ({ was, name }) => {
      const same = was === null ? null : before.find((p) => p.name === (was ?? name));
      return same ? same.uid : randomBytes(4).toString('hex');
    };
    this.updateSettings(() => ({
      ...settings,
      people: settings.people.map(({ was, uid: _, ...p }) => { const uid = uidOf({ was, name: p.name }); return uid ? { ...p, uid } : p; }),
    }));
    const saved = this.settings();
    this.updateState((s) => {
      s.tokens = s.tokens.filter((t) => now.has(t.person));
      for (const t of s.tokens) t.person = now.get(t.person);
      s.grants = s.grants.filter((g) => whoIs(saved, g.identity));
    });
    return saved;
  }

  /** Read, change and write the state as one step, whoever else is running. */
  updateState(change) {
    return this._locked(() => {
      const next = structuredClone(this.state());
      const now = Date.now();
      next.tokens = next.tokens.filter((t) => !t.expiresAt || t.expiresAt > now);
      next.grants = next.grants.filter((g) => !g.expiresAt || g.expiresAt > now);
      next.invites = next.invites.filter((i) => i.expiresAt > now);
      const out = change(next);
      this._write(this.stateFile, next);
      return out;
    });
  }

  /**
   * The server and the command line write the same files, so a change is
   * guarded by a lock file. One left behind by a crash goes stale quickly.
   */
  _locked(fn) {
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const lock = join(this.home, 'auth.lock');
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        closeSync(openSync(lock, 'wx', 0o600));
        break;
      } catch (err) {
        if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
        let age = 0;
        try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
        if (age > LOCK_STALE_MS) { try { unlinkSync(lock); } catch { /* somebody else did */ } continue; }
        if (Date.now() > deadline) throw new Error(`${lock} is held by another process`);
        pause(15);
      }
    }
    try {
      this.cache = {};
      return fn();
    } finally {
      try { unlinkSync(lock); } catch { /* already gone */ }
    }
  }

  _write(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // `mode` is ignored when the file already exists, and by Windows, where the
    // home folder is private to the account to begin with.
    try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file);
        break;
      } catch (err) {
        // On Windows a virus scanner may be holding the file for a moment.
        if (attempt >= 10 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        pause(30);
      }
    }
    this.cache = {};
  }

  // ------------------------------------------------------------ access keys

  /** Create a key and return it, once: only its hash is kept. */
  createToken({ name, person, levels, machines, days = 0 }) {
    const settings = this.settings();
    const owner = settings?.people.find((p) => p.name.toLowerCase() === String(person).toLowerCase());
    if (!owner) throw new Error(`There is nobody called "${person}". Known: ${settings?.people.map((p) => p.name).join(', ') || 'nobody'}.`);
    if (!Number.isFinite(days) || days < 0) throw new Error('The duration must be a number of days (0 = no expiry).');
    const secret = randomToken('tmcp_k_');
    const record = {
      id: randomBytes(4).toString('hex'),
      name: String(name || 'token').slice(0, 64),
      person: owner.name,
      levels: levels ? normaliseLevels(levels) : owner.levels,
      ...(this.hub ? { machines: this._existing(machines) } : {}),
      hash: sha256(secret),
      createdAt: Date.now(),
      expiresAt: days ? Date.now() + days * 86400000 : null,
      lastUsedAt: null,
    };
    this.updateState((s) => { s.tokens.push(record); });
    return { secret, record };
  }

  /** Remove a key or a login by its id. Returns what was removed, or null. */
  revoke(id) {
    return this.updateState((s) => {
      const token = s.tokens.find((t) => t.id === id);
      const grant = s.grants.find((g) => g.id === id);
      s.tokens = s.tokens.filter((t) => t !== token);
      s.grants = s.grants.filter((g) => g !== grant);
      return token ?? grant ?? null;
    });
  }
  // --------------------------------------------------------------- machines

  /** Names of machines there are, or all of them. A typo would otherwise be a key that opens nothing. */
  _existing(machines) {
    const list = normaliseMachines(machines);
    if (!list.length) throw new Error('Name at least one machine, or "all".');
    const known = new Set(this.state().machines.map((m) => m.name.toLowerCase()));
    const odd = list.filter((n) => n !== '*' && !known.has(n));
    if (odd.length) throw new Error(`There is no machine called ${odd.join(', ')}. There are: ${this.state().machines.map((m) => m.name).join(', ') || 'none yet'}.`);
    return list;
  }

  /** A code that lets one machine join, once, for a quarter of an hour. */
  invite({ name = null } = {}) {
    if (name !== null && (!NAME_RE.test(name) || NOT_A_MACHINE.has(name.toLowerCase()))) throw new Error('A name of letters, digits, . _ and - only, and not "all".');
    if (name !== null && this.state().machines.some((m) => m.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a machine called ${name}.`);
    // Letters and digits that cannot be taken for one another.
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    const letters = [...randomBytes(64)].filter((b) => b < 248).slice(0, 20).map((b) => alphabet[b % 31]);
    const code = letters.join('').replace(/(.{5})(?=.)/g, '$1-');
    this.updateState((s) => { s.invites.push({ hash: sha256(code), name, expiresAt: Date.now() + INVITE_MS }); });
    return code;
  }

  /** Trade a code for a machine's token. Null when the code is no good. */
  redeemInvite(code, { name, platform }) {
    const secret = randomToken('tmcp_m_');
    const hash = sha256(code.trim().toLowerCase());
    // Looked at first without the lock: anybody can send a wrong one, and that
    // must not cost a write to the disk.
    if (!this.state().invites.some((i) => i.hash === hash)) return null;
    return this.updateState((s) => {
      const invite = s.invites.find((i) => i.hash === hash);
      if (!invite) return null;
      s.invites = s.invites.filter((i) => i !== invite);
      const wanted = invite.name ?? (String(name).replace(/[^a-z0-9._-]+/gi, '-').replace(/^[^a-z0-9]+/i, '').slice(0, 48) || 'machine');
      const taken = new Set([...NOT_A_MACHINE, ...s.machines.map((m) => m.name.toLowerCase())]);
      let final = wanted;
      for (let n = 2; taken.has(final.toLowerCase()); n++) final = `${wanted}-${n}`;
      s.machines.push({ name: final, hash: sha256(secret), platform, createdAt: Date.now(), lastSeenAt: null });
      return { token: secret, name: final };
    });
  }

  /**
   * Take a machine out, and its name out of every list it is on: another one
   * may be called the same some day, and is not what was meant.
   */
  removeMachine(name) {
    const gone = this.updateState((s) => {
      const machine = s.machines.find((m) => m.name.toLowerCase() === String(name).toLowerCase());
      if (!machine) return null;
      s.machines = s.machines.filter((m) => m !== machine);
      for (const x of [...s.tokens, ...s.grants]) if (x.machines) x.machines = x.machines.filter((n) => n !== machine.name.toLowerCase());
      return machine;
    });
    if (gone && this.settings()) {
      this.updateSettings((s) => {
        for (const x of [...s.people, ...s.orgs]) x.machines = x.machines.filter((n) => n !== gone.name.toLowerCase());
      });
    }
    return gone;
  }
}

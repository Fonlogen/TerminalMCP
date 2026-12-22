// Asking the owner before something dangerous is done.
//
// Any process of this program can be the one that wants to know — the server,
// or one that a desktop client has started — and any can be the one that hears
// the answer: whichever has the panel open, whichever listens to Telegram. So
// questions and answers are files in a folder of the owner's:
//
//   approvals.json              what is asked about, and where
//   approvals/<id>.json         a question. When it was last asked is its date
//   approvals/<id>.answer       yes or no, by whom
//   approvals/<id>.sent         its message on Telegram, until that is closed
//   approvals/<id>.closing      the same, while somebody is closing it
//   approvals/<id>.grant        "and don't ask again for an hour"
//   approvals/telegram.lock     who is listening to the bot; it can be one only
//   approvals/telegram.offset   how far that one has got, and with which bot
//
// Each is written by one side and as a whole, and what may happen once — using
// a yes, closing a message — is done by whoever manages to delete the file.
//
// No answer is no. A question stays open for a while after the call has given
// up waiting for it, so that a late yes is not lost: the client is told to make
// the same call again, and then it is let through, once.

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { isLoopbackName } from './auth/store.js';
import { lastBlock } from './block.js';
import { KINDS, dangersOf } from './danger.js';
import { buttonsFor, compose, telegram } from './approvals-telegram.js';
import { isOwnFile, ownFileFinder, realPathOf } from './guards.js';
import { resolveSecret } from './plugins.js';
import { tester } from './regex.js';
import { PolicyError } from './policy.js';
import { currentCall, haltReason, isGone } from './running.js';
import { visible } from './undo.js';

export const CHANNELS = ['panel', 'telegram'];
/** How long a call waits. Clients give up on an answer after a minute, many of them. */
export const WAIT_SECONDS = 50;
/** How long a question can be answered, and a yes be used, after it was last asked. */
const OPEN_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long a no that has been passed on still counts. */
const HEARD_MS = 60 * 1000;
const LOCK_STALE_MS = 45 * 1000;
const LOOK_MS = 1000;
/** What a question gets when others in the same call have used up the time. */
const LEAST_MS = 1000;
/** After this, whoever was closing a message has not managed to. */
const CLOSING_MS = 30 * 1000;
/** Of one client, and of all together. */
const MAX_EACH = 10;
const MAX_OPEN = 50;

const ID_RE = /^[a-f0-9]{12}$/;
const rest = (ms) => new Promise((r) => { setTimeout(r, ms); });

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const readJsonIfThere = (file) => {
  try { return readJson(file); } catch { return null; }
};
const besides = (file) => `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
const inWords = (value) => (typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);

function writeWhole(file, value) {
  const tmp = besides(file);
  writeFileSync(tmp, inWords(value), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The same, for a file that must not be there yet. False when it is. */
function writeFirst(file, value) {
  const tmp = besides(file);
  writeFileSync(tmp, inWords(value), { mode: 0o600 });
  try {
    linkSync(tmp, file);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    // No hard links on this file system.
    try {
      writeFileSync(file, inWords(value), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (second) {
      if (second.code === 'EEXIST') return false;
      throw second;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** This run of the program: two clients of the same name are not one if they have started a server each. */
const RUN = randomBytes(8).toString('hex');

// ----------------------------------------------------------------- what is set

const patterns = (list, what) => {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string')) throw new Error(`"${what}" must be a list of patterns`);
  for (const p of list) try { new RegExp(p, 'i'); } catch (err) { throw new Error(`"${what}": ${err.message}`); }
  return list;
};

export function validateApprovals(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('must be a JSON object');
  const channels = raw.channels ?? [];
  if (!Array.isArray(channels) || channels.some((c) => !CHANNELS.includes(c))) throw new Error(`"channels" must be a list of ${CHANNELS.join(' and ')}`);
  const kinds = raw.kinds ?? Object.keys(KINDS);
  if (!Array.isArray(kinds) || kinds.some((k) => !Object.hasOwn(KINDS, k))) throw new Error(`"kinds" must be a list of: ${Object.keys(KINDS).join(', ')}`);
  const wait = raw.waitSeconds ?? WAIT_SECONDS;
  if (typeof wait !== 'number' || !(wait >= 1 && wait <= 3600)) throw new Error('"waitSeconds" must be a number from 1 to 3600');
  const out = {
    channels: CHANNELS.filter((c) => channels.includes(c)),
    // Not up to a list: what guards the rest guards itself.
    kinds: Object.keys(KINDS).filter((k) => k === 'self' || kinds.includes(k)),
    waitSeconds: wait,
    ask: patterns(raw.ask, 'ask'),
    allow: patterns(raw.allow, 'allow'),
    telegram: null,
  };
  if (raw.telegram) {
    const { token, chat, bot = null, who = null, apiBase } = raw.telegram;
    if (typeof token !== 'string' || !token) throw new Error('"telegram" has no token');
    if (!Number.isSafeInteger(chat) || chat <= 0) throw new Error('"telegram.chat" must be the number of a private chat');
    if (apiBase !== undefined) checkApiBase(apiBase);
    out.telegram = { token, chat, bot, who, ...(apiBase === undefined ? {} : { apiBase }) };
  }
  if (out.channels.includes('telegram') && !out.telegram) throw new Error('Telegram is chosen, but no bot is connected');
  return out;
}

function checkApiBase(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && !isLoopbackName(url.hostname)) throw new Error('"telegram.apiBase" must be https');
}

// ----------------------------------------------------------- what is dangerous

/** A pattern of the owner's against text of a client's. One that takes too long decides for asking. */
const matches = (pattern, text, otherwise) => {
  try { return tester(new RegExp(pattern, 'i'))(text); } catch { return otherwise; }
};
const same = (value) => (value === undefined ? null : value);

/**
 * What of these is worth asking about, by these rules:
 * [{ id, thing, dir, input, vars, times, why, kinds, own }].
 *
 * A thing is a command with everything that decides what it does — the folder,
 * the shell, the variables, what it reads, the job it is typed into — and `id`
 * stands for all of that, the way it comes out in this process: "here" is
 * another folder in another one. A yes is for an id, never just for a text.
 */
export function judge(things, rules, { home, from }) {
  const out = new Map();
  const isOwn = ownFileFinder(home);
  for (const thing of things) {
    const { text, argv, shell, login, cwd, env, typed, job, given, args, times = 1 } = thing;
    const input = args ? JSON.stringify(args) : thing.stdin === undefined || thing.stdin === null ? null : String(thing.stdin);
    const vars = Object.entries(env ?? {}).map(([k, v]) => [k, String(v)]).sort(([a], [b]) => (a < b ? -1 : 1));
    const dir = job?.cwd ?? resolve(from, typeof cwd === 'string' ? cwd : '.');
    // In a session, everything that is in it: what of that a command makes use
    // of cannot be told for certain. `mark` is the same for a step of a run that
    // was asked about before the steps ahead of it had been done.
    const step = thing.state ? stepOf(thing) : null;
    const id = step ? hash([thing.state, step]) : hash([text, same(argv), dir, same(shell), Boolean(login), vars, input, Boolean(typed), same(job?.id), same(thing.into), same(given?.kind)]);
    const planned = step && thing.mark !== thing.state ? hash([thing.mark, step]) : null;
    if (out.has(id)) { out.get(id).times += times; continue; }
    const found = given ? [given] : dangersOf(argv ?? text, { shell, stdin: input, typed, defined: thing.defined, values: thing.values, isOwn: (path) => isOwn(resolve(dir, path)), exists: (path) => existsSync(resolve(dir, path)) });
    if (typeof cwd === 'string' && cwd && isOwnFile(home, realPathOf(dir))) found.push({ kind: 'self', why: 'runs in the folder where TerminalMCP keeps its settings and keys' });
    let kept = found.filter((d) => rules.kinds.includes(d.kind));
    let own = rules.ask.some((p) => matches(p, text, true) || (input !== null && matches(p, input, true)));
    // The owner's word, for the whole of it — except for what that word is kept in.
    // It is about what these words usually mean.
    const isUsual = thing.state ? thing.isPlain : !vars.some(([k]) => DECIDES.test(k));
    if (input === null && isUsual && rules.allow.some((p) => matches(`^(?:${p})$`, text, false))) {
      kept = kept.filter((d) => d.kind === 'self');
      own = false;
    }
    if (!kept.length && !own && !thing.chain) continue;
    out.set(id, { id, planned, thing, dir, input, vars: thing.vars ?? vars, times, own, kinds: kept.map((d) => d.kind), why: [...new Set([...kept.map((d) => d.why), ...(own ? ['is on your own list'] : [])])] });
  }
  // The steps that follow each other in a session are one thing: what one of
  // them does depends on those before it. So all of them are shown, or none.
  const chains = new Map();
  for (const d of out.values()) if (d.thing.chain) chains.set(d.thing.chain, [...chains.get(d.thing.chain) ?? [], d]);
  for (const [chain, steps] of chains) {
    const whole = chain.script(steps.map((d) => d.thing));
    const more = dangersOf(whole, { shell: steps[0].thing.shell, isOwn: (path) => isOwn(resolve(steps[0].dir, path)), exists: (path) => existsSync(resolve(steps[0].dir, path)) }).filter((d) => rules.kinds.includes(d.kind) && !steps.some((s) => s.kinds.includes(d.kind)));
    const last = steps.at(-1);
    // What only shows when they are looked at together. A step on the owner's
    // list of what is always fine is not fine because of it.
    if (steps.length > 1 && more.length && !steps.every((s) => s.thing.isPlain && rules.allow.some((p) => matches(`^(?:${p})$`, s.thing.text, false)))) {
      last.kinds.push(...more.map((d) => d.kind));
      last.why.push(...more.map((d) => d.why));
    }
    if (!steps.some((d) => d.why.length)) { for (const d of steps) out.delete(d.id); continue; }
    const covers = {
      all: [...new Set(steps.flatMap((d) => d.kinds))],
      // Functions that they get to see, here or in what the steps say.
      bodies: Object.assign({}, ...steps.map((d) => d.thing.defined)),
      names: new Set([...whole.matchAll(/(?:^|[\s;{&|(])(?:function\s+)?([\w.:-]+)\s*\(\s*\)|\bfunction\s+([\w.:-]+)|\balias\s+(?:-\w\s+)*([\w.:-]+)[=\s]/gi)].map((m) => m[1] ?? m[2] ?? m[3])),
    };
    for (const d of steps) { d.covers = { ...covers, own: [...d.kinds] }; if (!d.why.length) d.why.push('is part of the same run'); }
    // What the session is like is said once, for the point where they begin. By
    // the third step it may be something else, and that is there to be read.
    const [first, ...rest] = steps;
    first.shown = {
      vars: [...new Map(steps.flatMap((d) => (d.thing.vars ?? []).filter(([k]) => d === first || !Object.hasOwn(d.thing.env ?? {}, k))).map((v) => [v[0], v])).values()],
      options: [...new Set(steps.flatMap((d) => d.thing.options ?? []))],
      defined: covers.bodies,
    };
    for (const d of rest) d.shown = { vars: Object.entries(d.thing.env ?? {}).map(([k, v]) => [k, String(v)]), options: [], defined: {} };
  }
  return [...out.values()];
}

/** A command as such, in whatever state it finds the session. */
const stepOf = ({ text, goTo, env = {}, stdin, login }) => hash([text, same(goTo), Object.entries(env).map(([k, v]) => [k, String(v)]).sort(([a], [b]) => (a < b ? -1 : 1)), stdin === undefined || stdin === null ? null : String(stdin), Boolean(login)]);
/** What stands for a session after this has been done in it. */
export const markAfter = (thing) => hash(['then', thing.mark, stepOf(thing)]);

/** What the client is told to do. A step of a longer run says something else (bulk.js). */
export const SAME_CALL = 'make the very same call again';

/** With one of these, the words of a command are not what they usually are. */
const DECIDES = /^(PATH|PATHEXT|CDPATH|IFS|HOME|USERPROFILE|ENV|BASH_ENV|ZDOTDIR|NODE_OPTIONS|(LD|DYLD|GIT|NPM_CONFIG)_\w+)$/i;

const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|PRIVATE|COOKIE|DSN|AUTH(?!OR)/i;
/**
 * Whether a variable of a session is not to be shown. Nobody has said that it is
 * a secret, so by its name; but COMPASS_DIR is none, and a place never is.
 */
const isSecret = (name, value) => value.length >= 8 && /(^|_|[a-z](?=[A-Z]))(KEY|TOKEN|SECRET|PASS(WORD|WD|PHRASE)?|PWD|CREDENTIALS?|COOKIE|DSN)$/i.test(name) && !/^(~|\.{0,2}[\\/]|[a-zA-Z]:[\\/])|[*?]/.test(value);

/** The environment has secrets of its own, and `${env.NAME}` puts them into commands. */
function withoutSecrets(text) {
  let out = text;
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || value.length < 8 || !out.includes(value)) continue;
    if (SECRET_NAME.test(name) || /:\/\/[^/\s]*:[^/\s]*@/.test(value)) out = out.split(value).join(`<env:${name}>`);
  }
  return out;
}

/** The same value with every text in it changed. */
function inEveryText(value, change) {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((v) => inEveryText(v, change));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inEveryText(v, change)]));
  return value;
}

/** On one line, whatever it is: for what is shown next to words of ours. */
export const oneLine = (text) => visible(String(text)).replace(/[\u2028\u2029]/g, ' ');
/**
 * Line breaks stay, or a script would be hard to read. The rest of what could
 * make it look like something else does not.
 */
export const asWritten = (text) => String(text).split('\n').map(visible).join('\n');

/** What the owner gets to see of these. */
export function present(dangers, { scrub = (t) => t, from }) {
  // Before it is put into any other form: a secret in JSON is spelled otherwise.
  const safe = (value) => inEveryText(value, (t) => withoutSecrets(scrub(t)));
  return dangers.map(({ thing, dir, input, times, why, shown = thing, vars: all }) => {
    const vars = shown.vars ?? all;
    return {
      text: asWritten(safe(thing.text)),
      why,
      times,
      cwd: thing.into ? null : `${thing.isLater ? 'wherever the steps before it have led, from ' : ''}${oneLine(safe(dir ?? from))}`,
      shell: thing.shellName || thing.login ? oneLine(`${typeof thing.shellName === 'object' ? JSON.stringify(safe(thing.shellName)) : safe(thing.shellName ?? 'usual one')}${thing.login ? ', as a login shell' : ''}`) : null,
      env: vars.length ? vars.map(([k, v]) => (v === null ? `${oneLine(k)} is not set` : thing.state && isSecret(k, v) ? `${oneLine(k)}=<hidden, ${v.length} characters>` : oneLine(safe(`${k}=${v}`)))).join('\n') : null,
      uses: asWritten(safe([...(shown.options ?? []), ...Object.entries(shown.defined ?? {}).map(([n, d]) => (d.isAlias ? `alias ${n}='${d.body}'` : d.body.trim()))].join('\n'))) || null,
      input: input === null || input === '' ? null : asWritten(thing.args ? JSON.stringify(safe(thing.args), null, 2) : safe(input)),
      ...(thing.inputIs ? { inputIs: thing.inputIs } : {}),
      into: thing.job ? oneLine(safe(`${thing.job.name}: ${thing.job.command}`)) : thing.into ?? null,
    };
  });
}

/**
 * What has had its yes within a call, and how often: several steps of one are
 * asked about together, and then each is started on its own.
 */
export class Allowed {
  constructor(home) {
    this.home = home;
    this.calls = new WeakMap();
  }

  /** What of these has none left. The others have used one up. */
  spend(top, dangers) {
    const has = top && this.calls.get(top);
    if (!has) return dangers;
    const since = lastBlock(this.home) ?? 0;
    return dangers.filter((d) => {
      const entry = (d.planned && has.get(d.planned)) || has.get(d.id);
      if (!entry || entry.at <= since || entry.left < 1) return true;
      // It has turned out to be more than was said when they were asked.
      if (entry.covers && d.kinds.some((k) => !entry.covers.all.includes(k))) return true;
      // Or by something that they could not see, like a function from a file.
      if (entry.covers && d.kinds.some((k) => !entry.covers.own.includes(k)) && Object.entries(d.thing.defined ?? {}).some(([n, f]) => !entry.covers.names.has(n) && entry.covers.bodies[n]?.body !== f.body)) return true;
      entry.left--;
      return false;
    });
  }

  /** `spent` of each are being used this moment. */
  add(top, dangers, spent = 0) {
    if (!top) return;
    if (!this.calls.has(top)) this.calls.set(top, new Map());
    const has = this.calls.get(top);
    for (const d of dangers) if (d.times > spent) has.set(d.id, { at: Date.now(), covers: d.covers ?? null, left: (has.get(d.id)?.left ?? 0) + d.times - spent });
  }
}

/** The call that a step is part of. */
export function topOf(call) {
  let top = call;
  while (top?.parent) top = top.parent;
  return top ?? null;
}

// ------------------------------------------------------------------ the engine

export class Approvals {
  constructor({ home, log = () => {}, told = () => {}, command = 'terminalmcp', from = () => process.cwd() }) {
    this.home = home;
    this.command = command;
    // Where a command runs that does not say.
    this.from = from;
    this.file = join(home, 'approvals.json');
    this.dir = join(home, 'approvals');
    this.log = log;
    // What came of a question, for the audit log and the panel.
    this.told = told;
    this.cache = null;
    this.allowed = new Allowed(home);
    this.listening = null;
    // Messages on their way to Telegram, and which questions they are for.
    this.work = new Set();
    this.sending = new Map();
    this.outcomes = new Map();
    // What is in the question files, which are written once.
    this.known = new Map();
  }

  // --------------------------------------------------------------- settings

  /** The settings, or null when nothing is asked. Throws when the file makes no sense. */
  settings() {
    let mark = null;
    try {
      const st = statSync(this.file);
      mark = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    }
    if (this.cache?.mark !== mark) {
      let value = null;
      let error = null;
      try { value = mark === null ? null : validateApprovals(readJson(this.file)); } catch (err) { error = new Error(`${this.file}: ${err.message}`); }
      this.cache = { mark, value, error };
    }
    if (this.cache.error) throw this.cache.error;
    return this.cache.value;
  }

  /** Whether anything is asked at all. Broken settings count as yes. */
  isOn() {
    try { return Boolean(this.settings()?.channels.length); } catch { return true; }
  }

  /** What is asked about, for whoever has to look for it. Null when nothing is. */
  rules() {
    try {
      const s = this.settings();
      return s?.channels.length ? { kinds: s.kinds, ask: s.ask, allow: s.allow } : null;
    } catch {
      // Whoever broke it, asking was wanted. What is harmless may go on.
      return { kinds: Object.keys(KINDS), ask: [], allow: [] };
    }
  }

  save(raw) {
    const value = validateApprovals(raw);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writeWhole(this.file, { version: 1, ...value });
    this.cache = null;
    return this.settings();
  }

  // --------------------------------------------------------------- the files

  _path(id, end) { return join(this.dir, `${id}.${end}`); }

  /** A question as it is, or null. What was open when the stop button was pressed is over, a yes included. */
  _read(id, { stopped = false } = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const file = this._path(id, 'json');
    let q;
    try {
      const st = statSync(file);
      if (!this.known.has(id)) this.known.set(id, readJson(file));
      q = { ...this.known.get(id), until: st.mtimeMs + OPEN_MS };
    } catch {
      this.known.delete(id);
      return null;
    }
    if (!stopped && q.at <= (lastBlock(this.home) ?? 0)) return null;
    return { ...q, answer: readJsonIfThere(this._path(id, 'answer')) };
  }

  _names() {
    try { return readdirSync(this.dir); } catch { return []; }
  }

  _all(options) {
    const names = this._names();
    for (const id of this.known.keys()) if (!names.includes(`${id}.json`)) this.known.delete(id);
    return names.filter((n) => n.endsWith('.json')).map((n) => this._read(n.slice(0, -5), options)).filter(Boolean);
  }

  /** What is waiting for an answer, oldest first. */
  pending() {
    const now = Date.now();
    return this._all().filter((q) => !q.answer && q.until > now).sort((a, b) => a.at - b.at);
  }

  /** Take what nobody will come back for. */
  _tidy() {
    const now = Date.now();
    for (const name of this._names()) {
      const [id, end] = name.split('.');
      try {
        const age = now - statSync(join(this.dir, name)).mtimeMs;
        if (name.endsWith('.tmp') ? age > 60000 : end === 'grant' ? age > HOUR_MS : ID_RE.test(id) && ['json', 'answer', 'sent', 'closing'].includes(end) && age > HOUR_MS) rmSync(join(this.dir, name), { force: true });
      } catch { /* gone already */ }
    }
  }

  _forget(id) {
    for (const end of ['json', 'answer']) rmSync(this._path(id, end), { force: true });
  }

  /** It is over without an answer: say so where it was asked. */
  _end(id, outcome) {
    this._forget(id);
    this._close(id, outcome);
  }

  /** The owner's word. False when there is nothing (any more) to say it to. */
  answer(id, { yes, hour = false, by }) {
    const q = this._read(id);
    const now = Date.now();
    if (!q || q.answer || q.until <= now) return false;
    const grant = yes === true && hour && q.kinds.length > 0;
    const outcome = `${yes === true ? 'Allowed' : 'Refused'} ${by === 'Telegram' ? 'by you' : `in the ${by}`}${grant ? `, and so is ${q.kinds.join(', ')} by this client for an hour` : ''}.`;
    const grantId = grant ? randomBytes(6).toString('hex') : null;
    if (!writeFirst(this._path(id, 'answer'), { yes: yes === true, by, at: now, until: now + OPEN_MS, outcome, ...(grant ? { grant: grantId } : {}) })) return false;
    if (grant) writeWhole(this._path(grantId, 'grant'), { whose: q.grantee, client: q.client, user: q.user, machine: q.machine ?? null, kinds: q.kinds, at: now, until: now + HOUR_MS });
    this._close(id, outcome);
    return true;
  }

  // ----------------------------------------------- "not again for an hour"

  /** What is let through for now. The stop button ends all of it. */
  grants() {
    const since = lastBlock(this.home) ?? 0;
    return this._names().filter((n) => n.endsWith('.grant') && ID_RE.test(n.slice(0, -6)))
      .map((n) => ({ ...readJsonIfThere(join(this.dir, n)), id: n.slice(0, -6) }))
      .filter((g) => g.until > Date.now() && g.at > since)
      .sort((a, b) => a.at - b.at);
  }

  endGrant(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return false;
    try { unlinkSync(this._path(id, 'grant')); return true; } catch { return false; }
  }

  _isGranted(grantee, kinds) {
    return this.grants().some((g) => g.whose === grantee && kinds.every((k) => g.kinds.includes(k)));
  }

  // ---------------------------------------------------------------- asking

  /** Return when these may run, throw when they may not. */
  async check(things, options = {}) {
    (await this.ask(things, options))?.take();
  }

  /**
   * Have the owner asked about what of these is dangerous. Resolves to null
   * when there is nothing to ask, or to { take }: with that the yes is used up,
   * and until then it is not. Throws when there is none.
   *
   * `ahead` is for a plan: nothing of it runs yet. `scrub` takes secrets out of
   * what is shown. `signal` is how others say that it is over: see _wait().
   */
  async ask(things, { call = currentCall(), scrub, ahead = false, signal } = {}) {
    const rules = things.length ? this.rules() : null;
    if (!rules) return null;
    const top = topOf(call);
    const from = this.from();
    const found = judge(things, rules, { home: this.home, from });
    const dangers = ahead ? found : this.allowed.spend(top, found);
    if (!dangers.length) return null;
    const yes = await this.decide({
      ids: dangers.map((d) => `${d.id} ${d.times}`),
      kinds: [...new Set(dangers.flatMap((d) => d.kinds))],
      own: dangers.some((d) => d.own),
      commands: present(dangers, { scrub, from }),
      tool: call?.shown?.tool ?? null,
    }, { call, signal });
    return {
      take: () => {
        yes?.take();
        if (yes) this.allowed.add(top, dangers, ahead ? 0 : 1);
      },
    };
  }

  /**
   * Have it decided, whoever has found it: this process, or a machine of a hub.
   * Resolves like ask(); null means that it does not have to be asked.
   */
  async decide({ ids, kinds, own, commands, tool }, { call = currentCall(), machine = null, signal } = {}) {
    let s;
    try {
      s = this.settings();
    } catch (err) {
      throw new PolicyError(`This needs the owner's approval, and the settings for that cannot be read: ${err.message}`);
    }
    if (!s?.channels.length) return null;

    const who = call?.who ?? { id: 'local', user: 'local', client: 'this machine' };
    const whose = hash([who.user, who.id, who.realm ?? null, machine]).slice(0, 16);
    // Without a login a client is called what it calls itself.
    const isOpen = who.via === 'open' || who.via === 'local' || who.via === undefined;
    const grantee = isOpen ? hash([whose, RUN, who.session ?? null]).slice(0, 16) : whose;
    // What is on a list of the owner's own is not of a kind that can be let
    // through, and what guards the rest is asked about every time.
    // And several clients that are all called the same cannot be told apart.
    const grantable = !own && kinds.length > 0 && !kinds.includes('self') && !(isOpen && who.session === null);
    if (grantable && this._isGranted(grantee, kinds)) return null;

    const q = this._question({ ids, kinds: grantable ? kinds : [], commands, tool, whose, grantee, who, machine });
    if (q.answer) return this._heard(q, grantee);
    if (call) call.shown.waiting = q.id;
    try {
      const answered = await this._wait(q, call, signal);
      return answered && this._heard(answered, grantee);
    } finally {
      if (call) delete call.shown.waiting;
    }
  }

  /** The question as it is, if it has been asked already, or a new one. */
  _question({ ids, kinds, commands, tool, whose, grantee, who, machine }) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this._tidy();
    // What was said about it counts for the very same thing by the same client.
    const key = hash([whose, ids]);
    const now = Date.now();
    const all = this._all();
    const old = all.find((q) => q.key === key && (q.answer ? q.answer.until > now : q.until > now));
    if (old && (old.answer || this._touch(old.id))) return old;
    const open = all.filter((q) => !q.answer && q.until > now);
    if (open.length >= MAX_OPEN || open.filter((q) => q.whose === whose).length >= MAX_EACH) throw new PolicyError('Too many questions are waiting for the owner already. Nothing was run. Ask them to answer those first.');
    const q = {
      id: randomBytes(6).toString('hex'), key, whose, grantee, kinds, at: now,
      user: String(who.user ?? ''), client: visible(who.client ?? 'unknown client').slice(0, 80), via: who.via ?? null,
      tool, machine, host: hostname(), commands,
    };
    writeWhole(this._path(q.id, 'json'), q);
    return { ...q, answer: null };
  }

  /** It is still wanted. False when it is gone. */
  _touch(id) {
    const now = new Date();
    try { utimesSync(this._path(id, 'json'), now, now); return true; } catch { return false; }
  }

  /** There is an answer. A no is one at once; a yes is when it is taken, which can be done once. */
  _heard(q, grantee) {
    const { answer } = q;
    const tell = (what) => this.told({ what, q, by: answer.by });
    if (!answer.yes) {
      this._close(q.id, answer.outcome);
      // Heard. A client that asks once more is told the same; later than that,
      // the owner may have changed their mind.
      if (answer.until > Date.now() + HEARD_MS) writeWhole(this._path(q.id, 'answer'), { ...answer, until: Date.now() + HEARD_MS });
      tell('refused');
      throw Object.assign(new PolicyError(`The owner of this machine said no to this${this._about(q)}. Do not try it in another way. Ask them what they want instead.`), { refused: true });
    }
    return {
      take: () => {
        try {
          unlinkSync(this._path(q.id, 'json'));
        } catch {
          throw new PolicyError('This was approved once, and another call has just used that. Make the call again to ask for this one.');
        }
        rmSync(this._path(q.id, 'answer'), { force: true });
        // If whoever answered could not: the token may be in the environment of this one only.
        this._close(q.id, answer.outcome);
        // The client may have started its server again since it asked.
        const grant = answer.grant && readJsonIfThere(this._path(answer.grant, 'grant'));
        if (grant && grant.whose === q.grantee && grantee !== q.grantee) writeWhole(this._path(answer.grant, 'grant'), { ...grant, whose: grantee });
        tell('allowed');
      },
    };
  }

  _about(q) {
    return q.commands.length === 1 ? ` (it ${q.commands[0].why.join(', ')})` : '';
  }

  /**
   * Wait for the answer. Resolves to the question with it, or to null when it
   * does not have to be asked any more; throws when there is none in time.
   *
   * `signal.over` is set from outside: "left" when nobody waits for this any
   * more, but the same may be asked again; "refused" when somebody else who had
   * to agree has not; "ended" when the call has come to its end without it.
   */
  async _wait(q, call, signal) {
    const began = Date.now();
    let touched = began;
    // One limit for a call, however many questions there are in it.
    const top = topOf(call);
    const before = top?.waited ?? 0;
    // Not waited for: a yes from the panel does not depend on Telegram.
    let trouble = null;
    let sent = false;
    const s0 = this.settings();
    if (s0.channels.includes('telegram')) {
      this._later(this._send(q, s0.telegram).then(() => { sent = true; }, (err) => {
        trouble = err.message;
        this.log(`approvals: ${err.message}`);
      }));
    }
    let s = s0;
    try {
      for (;;) {
        const halted = haltReason(call ?? undefined);
        if (halted) { this._end(q.id, 'It was stopped.'); throw new PolicyError(halted); }
        if (signal?.over === 'refused' || signal?.over === 'ended') {
          this._end(q.id, signal.over === 'refused' ? 'It was refused elsewhere.' : 'The call has ended without it.');
          throw new PolicyError('This is over.');
        }
        const now = this._read(q.id);
        if (!now) throw new PolicyError('The question to the owner is closed: an identical call may have used the answer. Make the call again to ask for this one. Nothing was run.');
        if (now.answer) return now;
        try { s = this.settings(); } catch (err) { throw new PolicyError(`This needs the owner's approval, and the settings for that cannot be read: ${err.message}`); }
        if (!s?.channels.length) { this._end(q.id, 'You are not asked any more, so it was let through.'); return null; }
        if (q.kinds.length && this._isGranted(q.grantee, q.kinds)) { this._end(q.id, 'Let through with what you have allowed for an hour.'); return null; }
        if (trouble && !s.channels.includes('panel')) {
          this._end(q.id, 'This is over.');
          throw new PolicyError(`This needs the owner's approval${this._about(q)}, and they could not be asked. ${trouble}. Nothing was run.`);
        }
        // Whoever wanted it is not there to hear of it. The question stays, for
        // when they come back.
        if (isGone(call) || signal?.over) throw new PolicyError('The client has given up waiting. Nothing was run.');
        if (Date.now() - began >= Math.max(LEAST_MS, s.waitSeconds * 1000 - before)) break;
        if (Date.now() - touched > 20000) { this._touch(q.id); touched = Date.now(); }
        await rest(200);
      }
    } finally {
      // Two at a time count once.
      if (top) top.waited = Math.max(top.waited ?? 0, before + Date.now() - began);
    }
    this._touch(q.id);
    const ways = [
      s.channels.includes('telegram') && (sent || !trouble) && 'on Telegram',
      s.channels.includes('panel') && `in the panel ("${this.command} panel" on ${q.host})`,
    ].filter(Boolean);
    throw new PolicyError(
      `Not run yet: this needs the approval of the owner${this._about(q)}, who has not answered. They can do so ${ways.join(' or ')}. ` +
      `Tell them what you want to do and why. Once they have agreed, ${SAME_CALL} within 10 minutes and it goes through. ` +
      `Do not look for a way around it.${q.kinds.includes('delete') ? ' Deleting with fs_op is not asked about, because it can be undone.' : ''}`,
    );
  }

  /** Try the whole way with a question that means nothing. Resolves to the answer, or null. */
  async test(ms = 60000) {
    const s = this.settings();
    if (!s?.channels.length) throw new Error('Nothing is asked at the moment. Choose where first.');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const q = {
      id: randomBytes(6).toString('hex'), key: randomBytes(8).toString('hex'), whose: 'test', grantee: 'test', kinds: [], test: true,
      at: Date.now(), user: 'local', client: 'you', via: null, tool: null, machine: null, host: hostname(),
      commands: [{ text: 'echo "this is only a test"', why: ['does nothing'], times: 1, cwd: null, shell: null, env: null, uses: null, input: null, into: null }],
    };
    writeWhole(this._path(q.id, 'json'), q);
    try {
      if (s.channels.includes('telegram')) await this._send(q, s.telegram);
      for (const until = Date.now() + ms; Date.now() < until;) {
        const now = this._read(q.id);
        if (!now || now.answer) return now?.answer ?? null;
        await rest(200);
      }
      return null;
    } finally {
      this._end(q.id, 'Nobody answered in time.');
      await this.settled();
    }
  }

  // --------------------------------------------------------------- telegram

  /** Something that goes on by itself. settled() is when nothing does. */
  _later(promise) {
    this.work.add(promise);
    promise.catch(() => {}).finally(() => this.work.delete(promise));
  }

  /** Until that is all done, or `ms` have passed: for the way out. */
  async settled(ms = 10000) {
    const late = rest(ms).then(() => true);
    while (this.work.size) if (await Promise.race([Promise.allSettled([...this.work]).then(() => false), late])) return;
  }

  /** Once, also when the same thing is wanted twice at the same time. */
  _send(q, bot) {
    if (!this.sending.has(q.id)) this.sending.set(q.id, this._sendNow(q, bot).finally(() => { this.sending.delete(q.id); this.outcomes.delete(q.id); }));
    return this.sending.get(q.id);
  }

  async _sendNow(q, bot) {
    // Asked already, and the message is still there.
    if (!readJsonIfThere(this._path(q.id, 'sent'))?.message) {
      // Before it is there to be answered: whatever becomes of this process,
      // somebody listens.
      writeWhole(this._path(q.id, 'sent'), { chat: bot.chat });
      const { whole, parts } = compose(q, this.command);
      let last = null;
      for (const [i, part] of parts.entries()) {
        last = await telegram(bot, 'sendMessage', {
          chat_id: bot.chat,
          ...part,
          link_preview_options: { is_disabled: true },
          ...(i === parts.length - 1 ? { reply_markup: buttonsFor(q, whole) } : {}),
        });
        // Over in the meantime: the rest is of no use to anybody. Under the last
        // one are the buttons, and those have to go.
        if (i < parts.length - 1 && !this._read(q.id)) return;
      }
      writeWhole(this._path(q.id, 'sent'), { message: last.message_id, chat: bot.chat, ...parts.at(-1) });
      const now = this._read(q.id);
      const outcome = this.outcomes.get(q.id) ?? (now ? now.answer?.outcome : 'This is over.');
      this.outcomes.delete(q.id);
      if (outcome !== undefined) this._close(q.id, outcome);
    }
    this._listenIfNeeded();
  }

  /** Write under a message what came of it, and take its buttons away. By one process, once. */
  _close(id, outcome) {
    const file = this._path(id, 'sent');
    const sent = readJsonIfThere(file);
    if (!sent?.message) {
      // It is on its way. Then this is for when it is there.
      if (this.sending.has(id)) this.outcomes.set(id, outcome);
      return;
    }
    let bot = null;
    try { bot = this.settings()?.telegram; } catch { /* then it stays as it is */ }
    if (!bot || !resolveSecret(bot.token)) return;
    const closing = this._path(id, 'closing');
    try {
      renameSync(file, closing);
      writeWhole(closing, { ...sent, outcome });
    } catch { return; }
    this._later(this._edit(bot, sent, outcome).then(() => rmSync(closing, { force: true })));
  }

  _edit(bot, { message, chat, text, entities }, outcome) {
    return telegram(bot, 'editMessageText', { chat_id: chat, message_id: message, text: `${text}\n\n${outcome}`, entities, link_preview_options: { is_disabled: true } }).catch((err) => {
      // Deleted by the owner, or the bot is another one by now: that will not change.
      if (err.status !== 400 && err.status !== 401 && err.status !== 403 && err.status !== 404) throw err;
    });
  }

  /**
   * Look after what is open, for as long as this process lives: whoever has
   * asked may be gone by the time there is an answer. Returns how to stop.
   */
  start() {
    let tidied = 0;
    const timer = setInterval(() => {
      try {
        const names = this._names();
        if (!names.length) return;
        const since = lastBlock(this.home) ?? 0;
        const now = Date.now();
        for (const name of names) {
          const [id, end] = name.split('.');
          if (end === 'closing') this._retryClosing(id);
          if (end !== 'json' && end !== 'sent') continue;
          const q = this._read(id, { stopped: true });
          // One that is being sent has its own way of finding out.
          if (!q) { if (end === 'sent' && !this.sending.has(id)) this._close(id, 'This is over.'); } else if (q.at <= since) this._end(id, 'Everything was stopped.');
          else if (q.answer) { this._close(id, q.answer.outcome); if (q.answer.until <= now) this._forget(id); } else if (q.until <= now) this._end(id, 'Nobody answered in time. Nothing was done.');
        }
        if (now - tidied > 60000) { tidied = now; this._tidy(); }
        this._listenIfNeeded();
      } catch (err) { this.log(`approvals: ${err.message}`); }
    }, LOOK_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Whoever was closing it has ended before it had. */
  _retryClosing(id) {
    const file = this._path(id, 'closing');
    try {
      if (Date.now() - statSync(file).mtimeMs < CLOSING_MS) return;
      const { outcome, ...sent } = readJson(file);
      renameSync(file, this._path(id, 'sent'));
      writeWhole(this._path(id, 'sent'), sent);
      this._close(id, outcome ?? 'This is over.');
    } catch { /* somebody else has it */ }
  }

  _isHeard() { return this.pending().some((q) => readJsonIfThere(this._path(q.id, 'sent'))); }

  _listenIfNeeded() {
    if (this.listening || !this._isHeard()) return;
    this.listening = this._listen().catch((err) => this.log(`approvals: ${err.message}`)).finally(() => { this.listening = null; });
  }

  /** Take what the owner presses to the questions, for as long as there are any. */
  async _listen() {
    const lock = join(this.dir, 'telegram.lock');
    const offsetFile = join(this.dir, 'telegram.offset');
    const later = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });
    let complained = '';
    while (this._isHeard()) {
      let bot = null;
      // Being written this moment, perhaps.
      try { bot = this.settings()?.telegram; } catch { /* asked again below */ }
      if (!bot || !this._takeLock(lock)) { await later(700); continue; }
      const control = new AbortController();
      // Nothing left to hear: then there is no reason to hold the line.
      const watch = setInterval(() => { if (!this._isHeard()) control.abort(); }, 400);
      watch.unref();
      try {
        // The numbers are the bot's, and after a week of silence it starts anew.
        const last = readJsonIfThere(offsetFile);
        const which = hash(resolveSecret(bot.token));
        const offset = last?.bot === which && last.at > Date.now() - 24 * HOUR_MS ? last.offset : undefined;
        const updates = await telegram(bot, 'getUpdates', { offset, timeout: 20, allowed_updates: ['callback_query'] }, { timeout: 30000, signal: control.signal });
        for (const u of updates) {
          writeWhole(offsetFile, { bot: which, offset: u.update_id + 1, at: Date.now() });
          if (u.callback_query) await this._pressed(u.callback_query, bot);
        }
        complained = '';
      } catch (err) {
        if (!err.stopped) {
          const text = err.status === 409 ? 'Telegram: something else is reading the messages of this bot. Give the approvals a bot of their own.' : err.message;
          if (text !== complained) this.log(`approvals: ${text}`);
          complained = text;
          await later(3000);
        }
      } finally {
        clearInterval(watch);
        // It may have been taken from us by now, if this took very long.
        try { if (readFileSync(lock, 'utf8') === String(process.pid)) rmSync(lock, { force: true }); } catch { /* gone */ }
      }
    }
  }

  _takeLock(lock) {
    if (writeFirst(lock, String(process.pid))) return true;
    try {
      const pid = Number(readFileSync(lock, 'utf8'));
      let alive = true;
      try { process.kill(pid, 0); } catch (err) { alive = err.code === 'EPERM'; }
      if (alive && Date.now() - statSync(lock).mtimeMs < LOCK_STALE_MS) return false;
      // Left behind. Whoever renames it has it.
      const gone = `${lock}.${process.pid}`;
      renameSync(lock, gone);
      rmSync(gone, { force: true });
    } catch { /* somebody else was quicker */ }
    return false;
  }

  async _pressed(cb, bot) {
    const say = (text) => telegram(bot, 'answerCallbackQuery', { callback_query_id: cb.id, text }).catch(() => {});
    // The buttons are in a private chat, but a message can be forwarded.
    if (cb.from?.id !== bot.chat) { await say('This is not for you.'); return; }
    const [what, id] = String(cb.data ?? '').split(' ');
    // The one who sent it may not have lived to write down which message it is.
    const sent = ID_RE.test(id) && readJsonIfThere(this._path(id, 'sent'));
    if (sent && !sent.message && !this.sending.has(id) && cb.message?.message_id && this._read(id)) writeWhole(this._path(id, 'sent'), { message: cb.message.message_id, chat: bot.chat, text: cb.message.text ?? '', entities: cb.message.entities ?? [] });
    const done = ['yes', 'no', 'hour'].includes(what) && this.answer(id, { yes: what !== 'no', hour: what === 'hour', by: 'Telegram' });
    await say(done ? { yes: 'Allowed', no: 'Refused', hour: 'Allowed, for an hour' }[what] : 'Too late: this is over.');
    // One that nobody has closed, since whoever asked has crashed.
    if (!done && cb.message && ID_RE.test(id) && !this._read(id)) await telegram(bot, 'editMessageReplyMarkup', { chat_id: bot.chat, message_id: cb.message.message_id }).catch(() => {});
  }
}

// Asking the owner before something dangerous is done.
//
// Any process of this program can be the one that wants to know — the server,
// or one that a desktop client has started — and any can be the one that hears
// the answer: whichever has the panel open, whichever listens to Telegram. So
// questions and answers are files in a folder of the owner's:
//
//   approvals.json              what is asked about, and where
//   approvals/<id>.json         a question
//   approvals/<id>.answer       yes or no, by whom
//   approvals/grants            "and don't ask again for an hour"
//   approvals/telegram.lock     who is listening to the bot; it can be one only
//   approvals/telegram.offset   how far that one has got, and with which bot
//
// No answer is no. A question stays open for a while after the call has given
// up waiting for it, so that a late yes is not lost: the client is told to make
// the same call again, and then it is let through, once.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import {
  mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { isLoopbackName } from './auth/store.js';
import { lastBlock } from './block.js';
import { KINDS, dangersOf } from './danger.js';
import { isInside, realPathOf } from './guards.js';
import { resolveSecret } from './plugins.js';
import { tester } from './regex.js';
import { PolicyError } from './policy.js';
import { currentCall, haltReason } from './running.js';
import { visible } from './undo.js';

export const CHANNELS = ['panel', 'telegram'];
/** How long a call waits. Below what proxies and clients allow for an answer. */
const WAIT_SECONDS = 80;
/** How long a question can be answered, and a yes be used, after it was last asked. */
const OPEN_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long a no that has been passed on still counts. */
const HEARD_MS = 60 * 1000;
const LOCK_STALE_MS = 45 * 1000;
const MAX_OPEN = 50;

const ID_RE = /^[a-f0-9]{12}$/;

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const readJsonIfThere = (file) => {
  try { return readJson(file); } catch { return null; }
};
function writeWhole(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// ----------------------------------------------------------------- what is set

const patterns = (list, what) => {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`"${what}" must be a list of patterns`);
  return list.map((p) => {
    try { return String(p); } catch { throw new Error(`"${what}" has something that is not a pattern`); }
  });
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
  for (const [what, list] of [['ask', out.ask], ['allow', out.allow]]) for (const p of list) try { new RegExp(p, 'i'); } catch (err) { throw new Error(`"${what}": ${err.message}`); }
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

// -------------------------------------------------------------------- telegram

/** One request to the Bot API. The token is in the address, so that is never in a message. */
async function telegram({ token, apiBase = 'https://api.telegram.org' }, method, params = {}, { timeout = 15000, signal } = {}) {
  const secret = resolveSecret(token);
  if (!secret) throw new Error('Telegram: there is no token; the environment variable it is in is not set');
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), timeout);
  const stop = () => control.abort();
  signal?.addEventListener('abort', stop);
  let res;
  let json;
  try {
    res = await fetch(`${apiBase.replace(/\/+$/, '')}/bot${secret}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), redirect: 'error', signal: control.signal,
    });
    json = await res.json().catch(() => null);
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error('stopped'), { stopped: true });
    throw new Error(`Telegram cannot be reached (${control.signal.aborted ? 'it does not answer' : err.cause?.code ?? 'no connection'})`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
  if (json?.ok) return json.result;
  const why = String(json?.description ?? `it answered ${res.status}`).split(secret).join('<token>');
  throw Object.assign(new Error(`Telegram: ${res.status === 401 || res.status === 404 ? 'the token is not that of a bot' : why}`), { status: res.status });
}

/**
 * The first half of connecting a bot: who it is, and a code that the owner has
 * to send it. Whoever sends that is who will be asked.
 */
export async function startPairing(bot) {
  const me = await telegram(bot, 'getMe');
  const code = String(randomInt(10 ** 7, 10 ** 8));
  // What is queued from before is not an answer to this.
  await telegram(bot, 'getUpdates', { offset: -1, timeout: 0 });
  return { name: me.username, code, link: `https://t.me/${me.username}?start=${code}` };
}

/** The other half. Resolves to { chat, who } or, when nothing has come in time, null. */
export async function finishPairing(bot, code, ms = 25000) {
  const until = Date.now() + ms;
  let offset;
  while (Date.now() < until) {
    let updates;
    try {
      updates = await telegram(bot, 'getUpdates', { offset, timeout: Math.max(0, Math.min(10, Math.floor((until - Date.now()) / 1000))), allowed_updates: ['message'] }, { timeout: 20000 });
    } catch (err) {
      // Somebody is still listening for answers with this bot; they will let go.
      if (err.status !== 409 || /webhook/i.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    for (const u of updates) {
      offset = u.update_id + 1;
      const m = u.message;
      if (m?.chat?.type !== 'private' || m.from?.id !== m.chat.id || !new RegExp(`(^|\\s)${code}\\s*$`).test(m.text ?? '')) continue;
      await telegram(bot, 'getUpdates', { offset, timeout: 0 }).catch(() => {});
      await telegram(bot, 'sendMessage', { chat_id: m.chat.id, text: `Connected. I will ask you here before a client does something dangerous on ${hostname()}.` });
      return { chat: m.chat.id, who: visible([m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || String(m.from.id)).slice(0, 80) };
    }
    if (!updates.length) await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

// ------------------------------------------------------------------ the engine

const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters)` : text);
/** A pattern of the owner's against text of a client's. One that takes too long decides for asking. */
const matches = (pattern, text, otherwise) => {
  try { return tester(new RegExp(pattern, 'i'))(text); } catch { return otherwise; }
};
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
    this.listening = null;
    // Asked by this process and not over yet: id -> what to do when it is.
    this.mine = new Map();
    this.outcomes = new Map();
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

  save(raw) {
    const value = validateApprovals(raw);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    writeWhole(this.file, { version: 1, ...value });
    this.cache = null;
    return this.settings();
  }

  // --------------------------------------------------------------- the files

  _read(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const q = readJsonIfThere(join(this.dir, `${id}.json`));
    // What was open when the stop button was pressed is over, a yes included.
    if (!q || q.at <= (lastBlock(this.home) ?? 0)) return null;
    return { ...q, answer: readJsonIfThere(join(this.dir, `${id}.answer`)) };
  }

  _all() {
    let names;
    try { names = readdirSync(this.dir); } catch { return []; }
    return names.filter((n) => n.endsWith('.json')).map((n) => this._read(n.slice(0, -5))).filter(Boolean);
  }

  /** What is waiting for an answer, oldest first. */
  pending() {
    const now = Date.now();
    return this._all().filter((q) => !q.answer && q.until > now).sort((a, b) => a.at - b.at);
  }

  _tidy() {
    for (const name of readdirSync(this.dir)) {
      const [id, end] = name.split('.');
      if (!ID_RE.test(id) || !['json', 'answer'].includes(end)) continue;
      const q = this._read(id);
      if (q && q.until > Date.now() - HOUR_MS && !(q.answer && q.answer.until < Date.now())) continue;
      // It may be being written this moment.
      try { if (Date.now() - statSync(join(this.dir, name)).mtimeMs > 5000) this._forget(id); } catch { /* gone already */ }
    }
  }

  _forget(id) {
    for (const end of ['json', 'answer']) rmSync(join(this.dir, `${id}.${end}`), { force: true });
  }

  /** The owner's word. False when there is nothing (any more) to say it to. */
  answer(id, { yes, hour = false, by }) {
    const q = this._read(id);
    if (!q || q.answer || q.until <= Date.now()) return false;
    try {
      writeFileSync(join(this.dir, `${id}.answer`), JSON.stringify({ yes: yes === true, by, at: Date.now(), until: Date.now() + OPEN_MS }), { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
    if (yes === true && hour && q.kinds.length) {
      const now = Date.now();
      this._writeGrants([...this.grants(), { id: randomBytes(4).toString('hex'), whose: q.whose, client: q.client, user: q.user, machine: q.machine ?? null, kinds: q.kinds, at: now, until: now + HOUR_MS }]);
    }
    return true;
  }

  // ----------------------------------------------- "not again for an hour"

  /** What is let through for now. The stop button ends all of it. */
  grants() {
    const list = readJsonIfThere(join(this.dir, 'grants'));
    const since = lastBlock(this.home) ?? 0;
    return (Array.isArray(list) ? list : []).filter((g) => g.until > Date.now() && g.at > since);
  }

  _writeGrants(list) { writeWhole(join(this.dir, 'grants'), list); }

  endGrant(id) {
    const list = this.grants();
    this._writeGrants(list.filter((g) => g.id !== id));
    return list.some((g) => g.id === id);
  }

  // ---------------------------------------------------------------- asking

  /** What of these is worth asking about: [{ id, text, cwd, input, why: [], kinds: [] }]. */
  _dangers(things, s, windows) {
    const out = [];
    for (const { text, argv, shell, shellName, cwd, stdin, typed, why: given } of things) {
      // Where it runs is part of what it does: `rm -rf *` is not one command.
      const id = hash([text, cwd ?? null, shellName ?? null, stdin ?? null]);
      const input = stdin === undefined || stdin === null ? null : String(stdin);
      if (input === null && !given && s.allow.some((p) => matches(`^(?:${p})$`, text, false))) continue;
      const found = given ? [given] : dangersOf(argv ?? text, { shell, stdin: input, typed, home: this.home, ...(windows === undefined ? {} : { windows }) });
      if (typeof cwd === 'string' && cwd && isInside(realPathOf(this.home), realPathOf(resolve(this.from(), cwd)))) found.push({ kind: 'self', why: 'runs in the folder where TerminalMCP keeps its settings and keys' });
      const kept = found.filter((d) => s.kinds.includes(d.kind));
      if (s.ask.some((p) => matches(p, text, true))) kept.push({ kind: null, why: 'is on your own list' });
      if (kept.length) out.push({ id, text, cwd: typeof cwd === 'string' ? cwd : null, input, why: kept.map((d) => d.why), kinds: kept.map((d) => d.kind).filter(Boolean) });
    }
    return out;
  }

  /**
   * Return when these commands may run, throw when they may not. `call` is the
   * one they are part of, `scrub` takes secrets out of what is shown.
   */
  async check(things, { call = currentCall(), scrub = (t) => t, machine = null, windows } = {}) {
    if (!things.length) return;
    let s;
    try {
      s = this.settings();
      if (!s?.channels.length) return;
    } catch (err) {
      // Whoever broke it, asking was wanted. What is harmless may go on.
      s = { channels: [], kinds: Object.keys(KINDS), ask: [], allow: [], broken: err.message };
    }
    let top = call;
    while (top?.parent) top = top.parent;
    const dangers = this._dangers(things, s, windows).filter((d) => !top?.approved?.has(d.id));
    if (!dangers.length) return;
    if (s.broken) throw new PolicyError(`This needs the owner's approval, and the settings for that cannot be read: ${s.broken}`);

    const who = call?.who ?? { id: 'local', user: 'local', client: 'this machine' };
    const whose = hash([who.user, who.id, who.realm ?? null, machine]).slice(0, 16);
    const kinds = [...new Set(dangers.flatMap((d) => d.kinds))];
    // What is on a list of the owner's own is not of a kind that can be let
    // through, and what guards the rest is asked about every time.
    const mayGrant = dangers.every((d) => d.kinds.length) && !kinds.includes('self');
    if (mayGrant && this.grants().some((g) => g.whose === whose && kinds.every((k) => g.kinds.includes(k)))) return;

    const q = this._question({ whose, kinds: mayGrant ? kinds : [], who, dangers, scrub, machine, call, s });
    if (q.answer) { this._use(q, top, dangers); return; }
    if (call) call.shown.waiting = q.id;
    try {
      await this._wait(q, s, top, dangers);
    } finally {
      if (call) delete call.shown.waiting;
    }
  }

  /** The question as it is, if it has been asked already, or a new one. */
  _question({ whose, kinds, who, dangers, scrub, machine, call, s }) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this._tidy();
    // What was said about it counts for the very same commands by the same client.
    const key = hash([whose, dangers.map((d) => d.id)]);
    const now = Date.now();
    const all = this._all();
    const old = all.find((q) => q.key === key && (q.answer ? q.answer.until > now : q.until > now));
    if (old) {
      const file = join(this.dir, `${old.id}.json`);
      const still = old.answer ? null : readJsonIfThere(file);
      if (still) writeWhole(file, { ...still, until: now + OPEN_MS });
      return old;
    }
    if (all.filter((q) => !q.answer && q.until > now).length >= MAX_OPEN) throw new PolicyError(`${MAX_OPEN} questions are waiting for the owner already. Nothing was run.`);
    // Line breaks stay, or a script would be hard to read; the rest of what
    // could make it look like something else does not.
    const show = (t) => scrub(t).split('\n').map(visible).join('\n');
    const q = {
      id: randomBytes(6).toString('hex'), key, whose, kinds,
      at: now, until: now + OPEN_MS, pid: process.pid,
      user: String(who.user ?? ''), client: visible(who.client ?? 'unknown client').slice(0, 80), via: who.via ?? null,
      tool: call?.shown?.tool ?? null, machine, host: hostname(),
      commands: dangers.map((d) => ({
        text: show(d.text), why: d.why,
        // On another machine, only what was said.
        cwd: machine ? d.cwd && show(d.cwd) : show(resolve(this.from(), d.cwd ?? '.')),
        ...(d.input ? { input: show(d.input) } : {}),
      })),
    };
    writeWhole(join(this.dir, `${q.id}.json`), q);
    return { ...q, answer: null };
  }

  /** Take the answer, which can be done once. */
  _use(q, top, dangers) {
    const { answer } = q;
    this.told({ what: answer.yes ? 'allowed' : 'refused', q, by: answer.by });
    if (!answer.yes) {
      // Heard. A client that asks once more is told the same; later than that,
      // the owner may have changed their mind.
      const file = join(this.dir, `${q.id}.answer`);
      if (answer.until > Date.now() + HEARD_MS) writeWhole(file, { ...answer, until: Date.now() + HEARD_MS });
      throw new PolicyError(`The owner of this machine said no to this${this._about(q)}. Do not try it in another way. Ask them what they want instead.`);
    }
    if (this.mine.has(q.id)) this.outcomes.set(q.id, answer.by === 'Telegram' ? 'Allowed by you.' : `Allowed in the ${answer.by}.`);
    try {
      unlinkSync(join(this.dir, `${q.id}.json`));
    } catch {
      throw new PolicyError('This was approved once, and another call has just used that. Make the call again to ask for this one.');
    }
    rmSync(join(this.dir, `${q.id}.answer`), { force: true });
    // Several steps of one call were asked about together.
    if (top) { top.approved ??= new Set(); for (const d of dangers) top.approved.add(d.id); }
  }

  _about(q) {
    return q.commands.length === 1 ? ` (it ${q.commands[0].why.join(', ')})` : '';
  }

  async _wait(q, s, top, dangers) {
    const ways = [];
    let trouble = null;
    if (s.channels.includes('telegram')) {
      try {
        await this._send(q, s.telegram);
        ways.push('on Telegram');
      } catch (err) {
        trouble = err.message;
        this.log(`approvals: ${err.message}`);
      }
    }
    if (s.channels.includes('panel')) ways.push(`in the panel ("${this.command} panel" on ${q.host})`);
    if (!ways.length) {
      this._forget(q.id);
      throw new PolicyError(`This needs the owner's approval${this._about(q)}, and they could not be asked. ${trouble}. Nothing was run.`);
    }

    const end = Date.now() + s.waitSeconds * 1000;
    for (;;) {
      const halted = haltReason();
      if (halted) { this._forget(q.id); throw new PolicyError(halted); }
      const now = this._read(q.id);
      if (!now) throw new PolicyError('The question to the owner is gone. Make the call again to ask once more. Nothing was run.');
      if (now.answer) { this._use(now, top, dangers); return; }
      if (Date.now() >= end) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new PolicyError(
      `Not run yet: this needs the approval of the owner${this._about(q)}, who has not answered. They can do so ${ways.join(' or ')}. ` +
      'Tell them what you want to do and why. Once they have agreed, make the very same call again within 10 minutes and it goes through. ' +
      `Do not look for a way around it.${q.kinds.includes('delete') ? ' Deleting with fs_op is not asked about, because it can be undone.' : ''}`,
    );
  }

  /** Try the whole way with a question that means nothing. Resolves to the answer, or null. */
  async test(ms = 60000) {
    const s = this.settings();
    if (!s?.channels.length) throw new Error('Nothing is asked at the moment. Choose where first.');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const q = {
      id: randomBytes(6).toString('hex'), key: randomBytes(8).toString('hex'), whose: '', kinds: [], test: true,
      at: now, until: now + ms, pid: process.pid, user: 'local', client: 'you', via: null, tool: null, machine: null, host: hostname(),
      commands: [{ text: 'echo "this is only a test"', why: ['does nothing'], cwd: null }],
    };
    writeWhole(join(this.dir, `${q.id}.json`), q);
    try {
      if (s.channels.includes('telegram')) await this._send(q, s.telegram);
      while (Date.now() < q.until) {
        const now_ = this._read(q.id);
        if (!now_ || now_.answer) return now_?.answer ?? null;
        await new Promise((r) => setTimeout(r, 200));
      }
      return null;
    } finally {
      setTimeout(() => this._forget(q.id), 3000).unref();
    }
  }

  // --------------------------------------------------------------- telegram

  _text(q) {
    const lines = [
      q.test ? 'A test. Whatever you press, nothing happens.' : `${q.client}${q.user && q.user !== 'local' ? ` (${q.user.replace(/^hub:/, '')})` : ''} wants to do this on ${q.machine ?? q.host}:`,
      '',
    ];
    // First what it is about: a long one can be cut, and then not that.
    const room = Math.floor(3000 / Math.min(q.commands.length, 8));
    for (const c of q.commands.slice(0, 8)) {
      lines.push(cut(c.text, room), ...(c.input ? [`reading: ${cut(c.input, room)}`] : []), ...(c.cwd ? [`in ${cut(c.cwd, 200)}`] : []), `→ ${c.why.join('; ')}`, '');
    }
    if (q.commands.length > 8) lines.push(`and ${q.commands.length - 8} more. See the panel for all of them.`);
    return lines.join('\n').trim();
  }

  async _send(q, bot) {
    // Asked already, and the message is still there.
    if (!this._read(q.id)?.telegram) {
      const message = await telegram(bot, 'sendMessage', {
        chat_id: bot.chat,
        text: this._text(q),
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [
          [{ text: 'Allow', callback_data: `yes ${q.id}` }, { text: 'Refuse', callback_data: `no ${q.id}` }],
          ...(q.kinds.length ? [[{ text: 'Allow this kind for an hour', callback_data: `hour ${q.id}` }]] : []),
        ] },
      });
      const file = join(this.dir, `${q.id}.json`);
      const now = readJsonIfThere(file);
      if (now) writeWhole(file, { ...now, telegram: message.message_id });
      this.mine.set(q.id, { message: message.message_id, text: this._text(q) });
    }
    this.listening ??= this._listen().catch((err) => this.log(`approvals: ${err.message}`)).finally(() => { this.listening = null; });
  }

  /** Take what the owner presses to the questions, for as long as there are any. */
  async _listen() {
    const lock = join(this.dir, 'telegram.lock');
    const offsetFile = join(this.dir, 'telegram.offset');
    const rest = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });
    let complained = '';
    for (;;) {
      this._closeMine();
      const open = () => this.pending().some((q) => q.telegram);
      if (!open()) { this._closeMine(); return; }
      let s;
      try { s = this.settings(); } catch { return; }
      if (!s?.telegram) return;
      if (!this._takeLock(lock)) { await rest(700); continue; }
      const control = new AbortController();
      // Nothing left to hear: then there is no reason to hold the line.
      const watch = setInterval(() => { if (!open()) control.abort(); this._closeMine(); }, 400);
      watch.unref();
      try {
        // The numbers are the bot's, and after a week of silence it starts anew.
        const last = readJsonIfThere(offsetFile);
        const bot = hash(resolveSecret(s.telegram.token));
        const offset = last?.bot === bot && last.at > Date.now() - 24 * HOUR_MS ? last.offset : undefined;
        const updates = await telegram(s.telegram, 'getUpdates', { offset, timeout: 20, allowed_updates: ['callback_query'] }, { timeout: 30000, signal: control.signal });
        for (const u of updates) {
          writeWhole(offsetFile, { bot, offset: u.update_id + 1, at: Date.now() });
          if (u.callback_query) await this._pressed(u.callback_query, s.telegram);
        }
        complained = '';
      } catch (err) {
        if (!err.stopped) {
          const text = err.status === 409 ? 'Telegram: something else is reading the messages of this bot. Give the approvals a bot of their own.' : err.message;
          if (text !== complained) this.log(`approvals: ${text}`);
          complained = text;
          await rest(3000);
        }
      } finally {
        clearInterval(watch);
        // It may have been taken from us by now, if this took very long.
        try { if (readFileSync(lock, 'utf8') === String(process.pid)) rmSync(lock, { force: true }); } catch { /* gone */ }
      }
    }
  }

  _takeLock(lock) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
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
    const q = this._read(id);
    const done = ['yes', 'no', 'hour'].includes(what) && this.answer(id, { yes: what !== 'no', hour: what === 'hour', by: 'Telegram' });
    await say(done ? { yes: 'Allowed', no: 'Refused', hour: 'Allowed, for an hour' }[what] : 'Too late: this is over.');
    if (!done && cb.message && !this.mine.has(id)) await this._over(bot, cb.message.message_id, q ? this._text(q) : cb.message.text ?? '', 'This is over.');
  }

  /** Write under a message what came of it, and take its buttons away. */
  _over(bot, message, text, outcome) {
    return telegram(bot, 'editMessageText', { chat_id: bot.chat, message_id: message, text: `${text}\n\n${outcome}`, link_preview_options: { is_disabled: true } }).catch(() => {});
  }

  /** The messages of this process whose questions have been answered or have run out. */
  _closeMine() {
    for (const [id, { message, text }] of this.mine) {
      const q = this._read(id);
      const outcome = q?.answer
        ? `${q.answer.yes ? 'Allowed' : 'Refused'} ${q.answer.by === 'Telegram' ? 'by you' : `in the ${q.answer.by}`}.`
        : !q ? this.outcomes.get(id) ?? 'This is over.' : q.until <= Date.now() ? 'Nobody answered in time. Nothing was done.' : null;
      if (!outcome) continue;
      this.mine.delete(id);
      this.outcomes.delete(id);
      let s = null;
      try { s = this.settings(); } catch { /* then the message stays as it is */ }
      if (s?.telegram) this._over(s.telegram, message, text, outcome);
    }
  }
}

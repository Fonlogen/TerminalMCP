// The owner's bot: connecting it, writing to them, and hearing what they press.
//
// The Bot API lets one program at a time read what is sent to a bot. Which of
// ours that is, is settled with a lock file; it hears the answers for all.

import { randomInt } from 'node:crypto';
import { hostname } from 'node:os';
import { resolveSecret } from './plugins.js';
import { visible } from './undo.js';

/** One request. The token is part of the address, so that is never in a message. */
export async function telegram({ token, apiBase = 'https://api.telegram.org' }, method, params = {}, { timeout = 15000, signal } = {}) {
  const secret = resolveSecret(token);
  if (!secret) throw new Error('Telegram: there is no token; the environment variable it is in is not set');
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), timeout);
  const stop = () => control.abort();
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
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
  if (signal?.aborted) throw Object.assign(new Error('stopped'), { stopped: true });
  const why = String(json?.description ?? `it answered ${res.status}`).split(secret).join('<token>');
  throw Object.assign(new Error(`Telegram: ${res.status === 401 || res.status === 404 ? 'the token is not that of a bot' : why}`), { status: res.status });
}

// ------------------------------------------------------------------ connecting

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

/** The other half. Resolves to { chat, who } or, when nothing has come in time or it was stopped, null. */
export async function finishPairing(bot, code, ms = 25000, { signal } = {}) {
  const until = Date.now() + ms;
  let offset;
  while (Date.now() < until && !signal?.aborted) {
    let updates;
    try {
      updates = await telegram(bot, 'getUpdates', { offset, timeout: Math.max(0, Math.min(10, Math.floor((until - Date.now()) / 1000))), allowed_updates: ['message'] }, { timeout: 20000, signal });
    } catch (err) {
      if (err.stopped) return null;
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
      if (signal?.aborted) return null;
      await telegram(bot, 'sendMessage', { chat_id: m.chat.id, text: `Connected. I will ask you here before a client does something dangerous on ${hostname()}.` });
      return { chat: m.chat.id, who: visible([m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || String(m.from.id)).slice(0, 80) };
    }
    if (!updates.length) await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

// --------------------------------------------------------------- what is asked

/** Telegram takes 4096 characters. What becomes of it is added at the end. */
const PART = 3800;
const PARTS = 6;

/** Who wants it, as words. */
export const askerOf = (q) => `${q.client}${q.user && q.user !== 'local' ? ` (${q.user.replace(/^hub:/, '')})` : ''}`;

/** What there is to say about one command besides itself, as [words of ours, a value or null]. */
export const detailsOf = (c) => [
  [c.why.join('; '), null], c.times > 1 && [`up to ${c.times} times`, null], c.into && ['typed into', c.into], c.cwd && [c.into ? 'started in' : 'in', c.cwd], c.shell && ['with the shell', c.shell],
].filter(Boolean);

/** Everything about a question, as [{ text, as }]: "pre" and "code" are the client's, the rest is ours. */
function wordsFor(q) {
  const out = [];
  const say = (text, as = null) => { if (text) out.push({ text, as }); };
  if (q.test) say('A test. Whatever you press, nothing happens.');
  else {
    say(`${askerOf(q)} wants to do this on ${q.machine ?? q.host}.`);
    // All the reasons before anything the client has written.
    say(`\nIt ${[...new Set(q.commands.flatMap((c) => c.why))].join('; ')}.`);
  }
  q.commands.forEach((c, i) => {
    say(`\n\n${q.commands.length > 1 ? `${i + 1}. ` : ''}`);
    detailsOf(c).forEach(([ours, value], k) => { say(`${k ? ', ' : ''}${ours}${value ? ' ' : ''}`); say(value, 'code'); });
    say(':\n');
    say(c.text, 'pre');
    if (c.env) { say('\nwith these variables:\n'); say(c.env, 'pre'); }
    if (c.uses) { say('\nwhere the session has:\n'); say(c.uses, 'pre'); }
    if (c.input) { say(`\n${c.inputIs ?? 'It reads'}:\n`); say(c.input, 'pre'); }
  });
  return out;
}

/** Not between the two halves of a character. */
const cutAt = (text, n) => (n < text.length && /[\uD800-\uDBFF]/.test(text[n - 1]) ? n - 1 : n);

/**
 * The messages for a question, as [{ text, entities }]. `whole` is false when
 * it does not fit: then it is not there to be allowed, only to be refused.
 */
export function compose(q, command = 'terminalmcp') {
  const words = wordsFor(q);
  const length = words.reduce((n, w) => n + w.text.length, 0);
  if (length > PART * PARTS) {
    const text = `${words[0].text}${words[1].text}`.slice(0, 2000);
    return { whole: false, parts: [{ text: `${text}\n\nIt is ${length} characters long, which is too much to show here. Read it in the panel, or with "${command} approvals", and allow it there.`, entities: [] }] };
  }
  const parts = [];
  let part = null;
  // What a message begins with must not be a blank: those are taken away, and
  // the places of the rest would shift.
  const next = () => { part = { text: parts.length ? '(continued)\n' : '', entities: [] }; parts.push(part); };
  next();
  for (const { text, as } of words) {
    let rest = text;
    while (rest) {
      if (part.text.length >= PART) next();
      const piece = rest.slice(0, cutAt(rest, PART - part.text.length));
      if (!piece) { next(); continue; }
      if (as) part.entities.push({ type: as, offset: part.text.length, length: piece.length });
      part.text += piece;
      rest = rest.slice(piece.length);
    }
  }
  return { whole: true, parts };
}

/** The buttons under it. */
export const buttonsFor = (q, whole) => ({
  inline_keyboard: [
    [...(whole ? [{ text: 'Allow once', callback_data: `yes ${q.id}` }] : []), { text: 'Refuse', callback_data: `no ${q.id}` }],
    ...(whole && q.kinds.length ? [[{ text: `Allow ${q.kinds.join(', ')} for an hour`, callback_data: `hour ${q.id}` }]] : []),
  ],
});

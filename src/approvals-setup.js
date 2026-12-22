// Deciding where the owner is asked: `terminalmcp approvals`, and the last
// question of `terminalmcp setup`.

import { hostname } from 'node:os';
import { CHANNELS } from './approvals.js';
import { askerOf, detailsOf, finishPairing, startPairing } from './approvals-telegram.js';
import { KINDS } from './danger.js';

const PAIR_MS = 5 * 60 * 1000;

/** What is saved, to start from. Settings that cannot be read count as none. */
function before(approvals) {
  try { return approvals.settings() ?? {}; } catch { return {}; }
}

const listed = (words) => words.join(words.length > 2 ? ', ' : ' and ');

export function describeApprovals(approvals) {
  let s;
  try { s = approvals.settings(); } catch (err) { return `NOT READABLE, so what is dangerous does not run at all: ${err.message}`; }
  if (!s?.channels.length) return `never asked. "${approvals.command} approvals" changes that`;
  const where = s.channels.map((c) => (c === 'panel' ? 'in the panel' : `on Telegram (${s.telegram.who ?? s.telegram.chat}, by ${s.telegram.bot ? `@${s.telegram.bot}` : 'your bot'})`));
  const all = s.kinds.length === Object.keys(KINDS).length;
  return `asked ${listed(where)} before ${all ? 'what is dangerous' : `these: ${s.kinds.join(', ')}`}`;
}

/** Have the owner write to their bot, so that it knows whom to ask. */
async function connect(token, { say, apiBase, chat }) {
  const bot = { token, ...(apiBase ? { apiBase } : {}) };
  if (chat !== undefined) {
    const { name } = await startPairing(bot);
    return { ...bot, bot: name, chat, who: null };
  }
  const { name, code, link } = await startPairing(bot);
  say(`Open  ${link}  and press Start,`);
  say(`or send  ${code}  to @${name}. Whoever does will be asked. Waiting for it...`);
  for (const until = Date.now() + PAIR_MS; Date.now() < until;) {
    const found = await finishPairing(bot, code);
    if (found) {
      say(`Connected to ${found.who}.`);
      return { ...bot, bot: name, ...found };
    }
  }
  throw new Error('Nothing came within 5 minutes.');
}

const HOW_TO = [
  'In Telegram, write /newbot to @BotFather and follow it; at the end it gives you a token.',
  'Take a bot for this alone: only one program can read what is sent to a bot, so not the',
  'one of the telegram plugin either.',
];

/** The question of the interview. Returns settings to save, or null to leave them as they are. */
export async function askApprovals(ask, approvals, say) {
  const s = before(approvals);
  say();
  say('An AI can be asked to wait for your yes before it deletes files for good, uses sudo,');
  say('forces a push and the like. That goes for every client of this ' + (approvals.command.endsWith('hub') ? 'hub.' : 'machine, those that start the'));
  if (!approvals.command.endsWith('hub')) say('server themselves included.');
  const now = (s.channels ?? []).join() || 'none';
  const choice = await ask.choose('Ask you first?', [
    { value: 'none', label: 'No: the permissions are enough' },
    { value: 'panel', label: 'Yes, in the panel: a page on this computer' },
    { value: 'telegram', label: 'Yes, on Telegram, wherever you are (needs a bot, takes two minutes)' },
    { value: 'panel,telegram', label: 'Yes, in both; the first answer counts' },
  ], now);
  const channels = choice === 'none' ? [] : choice.split(',');
  if (!channels.length && !s.channels?.length) return null;
  let { telegram } = s;
  if (channels.includes('telegram') && (!telegram || !await ask.yes(`Keep asking ${telegram.who ?? telegram.chat} by @${telegram.bot}?`, true))) {
    for (const line of HOW_TO) say(line);
    telegram = await ask.until('Token of the bot (or env:NAME to read it from a variable)', { secret: true }, (token) => {
      if (!token) throw new Error('It looks like 123456789:AAH...');
      return connect(token, { say, apiBase: s.telegram?.apiBase });
    });
  }
  return { ...s, channels, telegram };
}

const channelsOf = (words) => {
  const list = words.flatMap((w) => String(w).split(',')).map((w) => w.trim()).filter(Boolean);
  if (list.length === 1 && /^(none|off|no)$/.test(list[0])) return [];
  if (!list.length || list.some((c) => !CHANNELS.includes(c))) throw new Error(`Where to ask is ${CHANNELS.join(', ')}, both, or none (got ${JSON.stringify(words.join(' '))}).`);
  return list;
};

/** The settings that options come to. `ask` is there when somebody can be asked for the token. */
async function fromOptions(approvals, { channels, token, chat }, { say, ask = null }) {
  const s = before(approvals);
  if (chat !== undefined && !/^\d{1,15}$/.test(chat)) throw new Error('--telegram-chat is the number of your account, for example 123456789.');
  if (!channels.includes('telegram')) {
    if (token !== undefined || chat !== undefined) throw new Error('The options about Telegram only make sense with "telegram".');
    return { ...s, channels };
  }
  let { telegram } = s;
  if (token !== undefined || !telegram) {
    let given = token;
    if (given === undefined && ask) {
      for (const line of HOW_TO) say(line);
      given = await ask();
    }
    if (!given) throw new Error('For Telegram, a bot is needed: --telegram-token <token|env:NAME>. @BotFather makes one.');
    telegram = await connect(given, { say, chat: chat === undefined ? undefined : Number(chat), apiBase: telegram?.apiBase });
  } else if (chat !== undefined) telegram = { ...telegram, chat: Number(chat), who: null };
  return { ...s, channels, telegram };
}

/** `setup --yes --approvals …` */
export function approvalsFromSetup(args, approvals, say) {
  const { approvals: where, telegram_token: token, telegram_chat: chat } = args;
  if (where === undefined) {
    if (token !== undefined || chat !== undefined) throw new Error('--telegram-token and --telegram-chat go with --approvals telegram.');
    return null;
  }
  if (where === true) throw new Error('--approvals needs a value: panel, telegram, panel,telegram or none.');
  return fromOptions(approvals, { channels: channelsOf([where].flat()), token, chat }, { say });
}

/** `terminalmcp approvals …` */
export async function runApprovals({ approvals, args, say, askToken }) {
  const [, ...words] = args._;
  const [first, id] = words;
  const me = `${approvals.command} approvals`;

  if (first === 'allow' || first === 'refuse') {
    const open = approvals.pending();
    if (!open.length) throw new Error('Nothing is waiting for an answer.');
    // Refusing the only one there is needs no name. Allowing does: it may be
    // another one by now than the one that was read.
    const q = id === undefined && first === 'refuse' && open.length === 1 ? open[0] : open.find((x) => x.id === id);
    if (!q) throw new Error(`Which one? ${me} ${first} <id>, with an id from "${me}".`);
    if (!approvals.answer(q.id, { yes: first === 'allow', by: 'terminal' })) throw new Error('That is over already.');
    await approvals.settled();
    say(first === 'allow' ? 'Allowed, once.' : 'Refused.');
    return 0;
  }
  if (first === 'end') {
    const n = approvals.grants().filter((g) => approvals.endGrant(g.id)).length;
    say(n ? 'From now on, everything is asked again.' : 'Nothing was let through.');
    return 0;
  }
  if (first === 'test') {
    say('Asking you now...');
    const answer = await approvals.test();
    if (!answer) throw new Error('No answer came within a minute.');
    say(`It works: ${answer.yes ? 'yes' : 'no'}, ${answer.by === 'Telegram' ? 'on Telegram' : `in the ${answer.by}`}.`);
    return 0;
  }

  const changes = words.length || args.kinds !== undefined || args.telegram_token !== undefined || args.telegram_chat !== undefined;
  if (changes) {
    const channels = words.length ? channelsOf(first === 'both' ? CHANNELS : words) : before(approvals).channels ?? [];
    const next = await fromOptions(approvals, { channels, token: args.telegram_token, chat: args.telegram_chat }, { say, ask: askToken });
    if (args.kinds !== undefined) next.kinds = args.kinds === 'all' ? undefined : [args.kinds].flat().flatMap((k) => String(k).split(','));
    approvals.save(next);
  }
  say(`You are ${describeApprovals(approvals)}.`);
  if (changes) return 0;
  const s = approvals.settings();
  if (!s?.channels.length) {
    say(`  ${me} panel              in the panel`);
    say(`  ${me} telegram           on Telegram, wherever you are`);
    say(`  ${me} panel telegram     in both`);
    return 0;
  }
  for (const [kind, what] of Object.entries(KINDS)) say(`  ${s.kinds.includes(kind) ? '[x]' : '[ ]'} ${kind.padEnd(8)} ${what}`);
  for (const g of approvals.grants()) say(`Let through until ${new Date(g.until).toLocaleTimeString()}: ${g.kinds.join(', ')} by ${g.client}. "${me} end" ends it.`);
  for (const q of approvals.pending()) {
    say();
    say(`${q.id}  ${askerOf(q)} wants to do this on ${q.machine ?? hostname()}:`);
    for (const c of q.commands) {
      const [[why], ...rest] = detailsOf(c);
      say(`  It ${why}:`);
      for (const [name, text] of [[null, c.text], ...rest, ['with these variables', c.env], ['where the session has', c.uses], [c.inputIs ?? 'it reads', c.input]]) {
        if (name && !text) say(`  ${name}`);
        if (!text) continue;
        if (name) say(`  ${name}:`);
        // Marked, so that nothing in it passes for a line of ours.
        for (const line of text.split('\n')) say(`    | ${line}`);
      }
    }
    say(`  ${me} allow ${q.id}`);
  }
  return 0;
}

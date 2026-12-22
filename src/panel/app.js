// The panel's page. Everything shown here may have been written by a client —
// its name, a command, an error — so text only ever goes in as text.

const $ = (id) => document.getElementById(id);

/** h('p', { class: 'x', onclick: f }, 'text', node, null) */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'open') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

// ------------------------------------------------------------------ talking

let session = sessionStorage.getItem('session');
let state = null;
let lost = false;

class Refused extends Error {
  constructor(message, status, field, more) { super(message); this.status = status; this.field = field; this.more = more; }
}

async function call(name, body) {
  const res = await fetch(`/api/${name}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${session}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (res.status === 401) { leave(); throw new Refused(data.error, 401); }
  if (!res.ok) throw new Refused(data.error, res.status, data.field, data);
  return data;
}

function leave() {
  session = null;
  sessionStorage.removeItem('session');
  $('nav').hidden = true;
  $('block').hidden = true;
  $('notices').replaceChildren();
  $('asking').hidden = true;
  $('view').replaceChildren(h('section', {},
    h('h1', {}, 'Open the panel from a terminal'),
    h('p', { class: 'soft' }, 'For your safety this page only opens with a link that works once. Run this on the machine:'),
    copyable('terminalmcp panel'), h('p', { class: 'soft' }, 'or, for a hub:'), copyable('terminalmcp hub panel')));
}

/** Do something and show the state it leaves, or what went wrong. */
async function act(name, body) {
  try {
    const out = await call(name, body);
    if (out.machine) state = out;
    draw();
    return out;
  } catch (err) {
    if (err.status !== 401) tell('It did not work', err.message);
    return null;
  }
}

async function refresh() {
  try {
    state = await call('state');
    lost = false;
  } catch (err) {
    if (err.status === 401) return;
    lost = true;
  }
  draw();
  loadChanges();
}

// ------------------------------------------------------------ small pieces

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const moment = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function span(ms) {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 172800) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} days`;
}
const ago = (t) => (t ? (Date.now() - t < 5000 ? 'just now' : `${span(Date.now() - t)} ago`) : 'never');

const used = (t) => (t ? `used ${ago(t)}` : 'never used');

const levelTags = (levels) => h('span', { class: 'levels' }, (levels ?? []).map((l) => h('span', { class: l === 'shell' || l === 'desktop' ? 'strong' : null }, l)));

function copyable(text, label = 'Copy') {
  const button = h('button', {
    type: 'button',
    onclick: async () => {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = label; }, 1500);
    },
  }, label);
  return h('div', { class: 'copy' }, h('code', {}, text), button);
}

/** A button that asks once more, in place, before it does something final. */
function sureButton(label, sure, run) {
  let armed = null;
  const calm = () => {
    clearTimeout(armed);
    armed = null;
    button.textContent = label;
    button.classList.remove('sure');
  };
  const button = h('button', {
    type: 'button',
    class: 'quiet',
    onclick: async () => {
      if (!armed) {
        button.textContent = sure;
        button.classList.add('sure');
        armed = setTimeout(calm, 4000);
        return;
      }
      calm();
      button.disabled = true;
      await run();
      // Usually the row is gone by now. If not, it did not work.
      button.disabled = false;
    },
  }, label);
  return button;
}

/**
 * Show `items` as rows that stay the same elements for as long as they are
 * there. The page is brought up to date all the time, and a button must not be
 * replaced between the press and the release. `make(item)` returns the row
 * and a function that writes into it what may change.
 */
function syncRows(box, items, key, empty, make) {
  let rows = box.querySelector(':scope > .rows');
  if (!items.length) {
    if (rows || !box.firstChild) box.replaceChildren(h('p', { class: 'empty' }, empty));
    return;
  }
  if (!rows) {
    rows = h('ul', { class: 'rows' });
    box.replaceChildren(rows);
  }
  const old = new Map([...rows.children].map((li) => [li.dataset.key, li]));
  items.forEach((item, i) => {
    const k = String(key(item));
    let li = old.get(k);
    old.delete(k);
    if (!li) {
      const [element, update] = make(item);
      li = element;
      li.dataset.key = k;
      li.update = update;
    }
    li.update?.(item);
    if (rows.children[i] !== li) rows.insertBefore(li, rows.children[i] ?? null);
  });
  for (const li of old.values()) li.remove();
}

function dialog(...content) {
  const d = $('dialog');
  d.classList.remove('wide');
  d.replaceChildren(...content);
  if (!d.open) d.showModal();
  return d;
}
const closeButton = (label = 'Close') => h('button', { type: 'button', onclick: () => $('dialog').close() }, label);
const tell = (title, text) => dialog(h('div', { class: 'stack' }, h('h2', {}, title), h('p', {}, text), h('div', { class: 'tools' }, closeButton())));

const card = (...c) => h('div', { class: 'card' }, ...c);

// ----------------------------------------------------------------- notices

function notices() {
  const out = [];
  if (lost) out.push(h('div', { class: 'notice bad' }, h('p', {}, 'The server is not answering. If it was stopped, start it again; this page will find it if it comes back soon.')));
  if (!state) return out;
  if (state.blockedSince) {
    out.push(h('div', { class: 'notice bad' },
      h('p', {}, h('strong', {}, 'Everything is stopped'), ` since ${moment.format(state.blockedSince)}. Nothing runs, for any client, until you release it.`),
      h('button', { type: 'button', onclick: () => act('block', { on: false }) }, 'Release')));
  }
  if (state.approvals.problem) out.push(h('div', { class: 'notice bad' }, h('p', {}, `What is dangerous does not run at all, because the settings of the approvals cannot be read: ${state.approvals.problem}`), h('button', { type: 'button', onclick: () => { location.hash = 'approvals'; } }, 'Set them again')));
  if (state.problem) out.push(h('div', { class: 'notice bad' }, h('p', {}, `The settings cannot be read, so nobody gets in: ${state.problem}`)));
  else if (state.isHub && !state.configured) {
    out.push(h('div', { class: 'notice' },
      h('p', {}, h('strong', {}, 'The hub is not set up yet. '), 'Decide who may use it first; it does not start before that.'),
      h('button', { type: 'button', onclick: () => { location.hash = 'settings'; } }, 'Set it up')));
  } else if ((!state.required || state.server.noAuth) && !state.isHub && state.server.kind !== 'agent') {
    const open = state.server.onNetwork ? 'Whoever can reach this machine has a shell on it.' : 'Every program and every account on this machine can use it.';
    out.push(h('div', { class: `notice${state.server.onNetwork ? ' bad' : ''}` },
      h('p', {}, h('strong', {}, 'No login is required. '), state.server.noAuth ? `The server was started with --no-auth. ${open}` : open),
      !state.server.noAuth && h('button', { type: 'button', onclick: () => { location.hash = 'settings'; } }, 'Set it up')));
  }
  if (state.server.restartFor) {
    out.push(h('div', { class: 'notice' },
      h('p', {}, 'The tunnel has changed. It is opened when the server starts, so it has to start again.'),
      state.canRestart && h('button', { type: 'button', onclick: () => act('restart', {}) }, 'Restart now')));
  }
  return out;
}

// ---------------------------------------------------------- asking the owner

/** Text of a client's. A long one scrolls, and says so: its end matters as much as its beginning. */
const code = (text) => {
  const n = text.split('\n').length;
  return [h('pre', { tabindex: n > 9 ? 0 : null }, text), n > 9 && h('p', { class: 'soft small' }, `${n} lines: scroll to see all of it.`)];
};
const nameOf = (x) => `${x.client}${!x.user || x.user === 'local' ? '' : ` (${x.user.replace(/^hub:/, '')})`}`;

function drawAsking() {
  const { open } = state.approvals;
  $('asking').hidden = !open.length;
  syncRows($('asking'), open, (q) => q.id, '', (q) => {
    const time = h('p', { class: 'soft small num' });
    const reply = async (body) => {
      for (const b of buttons.children) b.disabled = true;
      if (!await act('answer', { id: q.id, ...body })) refresh();
    };
    const buttons = h('div', { class: 'tools' },
      h('button', { type: 'button', class: 'main', onclick: () => reply({ yes: true }) }, 'Allow once'),
      h('button', { type: 'button', onclick: () => reply({ yes: false }) }, 'Refuse'),
      q.kinds.length > 0 && h('button', { type: 'button', class: 'quiet', onclick: () => reply({ yes: true, hour: true }) }, `Allow ${q.kinds.join(', ')} for an hour`));
    return [
      h('li', {},
        h('p', { class: 'title' }, q.test ? 'A test: whatever you press, nothing happens' : `${nameOf(q)} wants to do this${q.machine ? ` on ${q.machine}` : ''}`),
        q.commands.map((c) => h('div', { class: 'command' },
          h('p', { class: 'small' }, h('strong', {}, c.why.join('; ')), c.times > 1 && `, up to ${c.times} times`,
            c.into && h('span', { class: 'soft' }, ', typed into ', h('code', {}, c.into)),
            c.cwd && h('span', { class: 'soft' }, c.into ? ', started in ' : ', in ', h('code', {}, c.cwd)),
            c.shell && h('span', { class: 'soft' }, ', with the shell ', h('code', {}, c.shell))),
          code(c.text),
          c.env && [h('p', { class: 'soft small' }, 'with these variables'), code(c.env)],
          c.uses && [h('p', { class: 'soft small' }, 'where the session has'), code(c.uses)],
          c.input && [h('p', { class: 'soft small' }, c.inputIs ?? 'it reads'), code(c.input)])),
        h('div', { class: 'head' }, buttons, h('div', {}, time, h('p', { class: 'more-to-see small' }, 'There is more to read: scroll.')))),
      (now) => { time.textContent = `asked ${ago(now.at)}`; },
    ];
  });
  const box = $('asking');
  box.classList.toggle('is-long', box.scrollHeight > box.clientHeight + 8);
  tellBrowser(open);
}

const told = new Set();
const wantsNotifications = () => localStorage.getItem('notify') === 'yes' && globalThis.Notification?.permission === 'granted';

/** For a page that is open somewhere behind the others. */
function tellBrowser(open) {
  for (const q of open) {
    if (told.has(q.id)) continue;
    told.add(q.id);
    if (!document.hidden || !wantsNotifications()) continue;
    const n = new Notification(`${nameOf(q)} wants your approval`, { body: q.commands.map((c) => c.text).join('\n').slice(0, 200), tag: q.id });
    n.onclick = () => { window.focus(); n.close(); };
  }
}

async function approvals() {
  let data;
  try { data = await call('approvals'); } catch (err) { return [h('p', { class: 'empty' }, err.message)]; }
  const box = h('div', { class: 'card' });
  const said = h('p', { class: 'soft small', role: 'status' }, 'What you change here applies at once.');
  const change = async (body, field = null) => {
    clearErrors(box);
    try {
      const out = await call('approvals', body);
      state = out.state;
      data = out.approvals;
      said.textContent = 'Saved.';
      if (!field) put();
      draw();
    } catch (err) {
      if (err.status === 401) return;
      // As it is, not as it was meant to be.
      if (!field) put();
      const at = field ?? box.querySelector('fieldset');
      at.append(h('p', { class: 'error', role: 'alert' }, err.message));
      said.textContent = 'Not saved.';
    }
  };
  const channel = (name, label, note, onOff) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: data.channels.includes(name), onchange: (e) => onOff(e.target) }), h('span', {}, label, h('small', {}, note)));
  const toggle = (name) => (input) => change({ channels: input.checked ? [...data.channels, name] : data.channels.filter((c) => c !== name) });
  const list = (name, label, note) => {
    const el = field(name, label, h('textarea', { value: data[name].join('\n'), spellcheck: 'false', rows: 2, onchange: (e) => change({ [name]: e.target.value.split('\n') }, el) }), note);
    return el;
  };
  const put = () => {
    const on = data.channels.length > 0;
    box.replaceChildren(
      h('fieldset', {}, h('legend', {}, 'Ask me'),
        h('div', { class: 'checks' },
          channel('panel', 'In this panel', 'The question appears at the top of every page here.', toggle('panel')),
          channel('telegram', 'On Telegram', data.telegram ? `By @${data.telegram.bot}, asking ${data.telegram.who ?? 'you'}.` : 'By a bot of your own, wherever you are.', (input) => {
            if (input.checked && !data.telegram) { input.checked = false; connectBot((out) => { data = out; put(); }); } else toggle('telegram')(input);
          }),
          globalThis.Notification && data.channels.includes('panel') && h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: wantsNotifications(), onchange: async (e) => {
              const wanted = e.target.checked && await Notification.requestPermission() === 'granted';
              localStorage.setItem('notify', wanted ? 'yes' : 'no');
              e.target.checked = wanted;
            } }), h('span', {}, 'With a notification of this browser', h('small', {}, 'While this page is open, and not in front.')))),
        h('div', { class: 'tools' },
          on && h('button', { type: 'button', onclick: trial }, 'Try it'),
          data.telegram && h('button', { type: 'button', class: 'quiet', onclick: () => connectBot((out) => { data = out; put(); }) }, 'Connect another bot'))),
      ...(on ? [
        h('fieldset', {}, h('legend', {}, 'Ask before'),
          h('div', { class: 'checks' }, data.kinds.map((k) => h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: k.on, disabled: k.fixed, onchange: () => change({ kinds: data.kinds.filter((x) => (x.name === k.name ? !x.on : x.on)).map((x) => x.name) }) }),
            h('span', {}, k.label, k.fixed && h('small', {}, 'Always. It is what guards the rest.')))))),
        h('fieldset', {}, h('legend', {}, 'Patterns of your own'),
          list('ask', 'Ask about these as well', 'One regular expression per line. A command with it anywhere is asked about.'),
          list('allow', 'Never ask about these', 'One regular expression per line. It has to cover the whole command.')),
      ] : []));
  };
  put();
  return [h('section', {},
    h('h1', {}, 'Ask before something dangerous'),
    h('p', { class: 'soft' }, data.isHub
      ? 'Before a command goes to a machine. A machine can ask on its own as well: that is set there.'
      : `Clients have to wait for your yes: all of them, also those on this machine that start the server themselves. After ${data.waitSeconds} seconds they are told to come back, and your yes still counts for 10 minutes.`),
    box, said,
    h('p', { class: 'soft small' }, 'It reads the commands and stops mistakes. It is no wall against a client that runs commands and wants to hide one: for that, give it fewer permissions.')),
  h('section', { id: 'let-through', hidden: true }, h('h2', {}, 'Let through for now'), h('div', { class: 'card', id: 'grants' }))];
}

async function trial(e) {
  const button = e.target;
  button.disabled = true;
  button.textContent = 'Answer the question…';
  try {
    const { answer } = await call('trial', {});
    tell(answer ? 'It works' : 'No answer came', answer ? `You said ${answer.yes ? 'yes' : 'no'} ${answer.by === 'Telegram' ? 'on Telegram' : 'here'}.` : 'Nothing was pressed within 45 seconds.');
  } catch (err) { if (err.status !== 401) tell('It did not work', err.message); }
  button.disabled = false;
  button.textContent = 'Try it';
}

/** Two steps: the token, and a message to the bot, so that it knows who is to be asked. */
function connectBot(done) {
  const token = h('input', { id: 'b-token', type: 'password', autocomplete: 'off', spellcheck: 'false' });
  const error = h('p', { class: 'error', role: 'alert' });
  const next = h('button', { class: 'main' }, 'Next');
  dialog(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      next.disabled = true;
      error.textContent = '';
      let begun;
      try { begun = await call('pair', { token: token.value }); } catch (err) { error.textContent = err.message; next.disabled = false; return; }
      const here = h('div', { class: 'stack' },
        h('h2', {}, `Now write to @${begun.name}`),
        h('p', {}, 'Open this on the device where you have Telegram and press Start:'),
        copyable(begun.link),
        h('p', {}, 'or send the bot this number:'),
        copyable(begun.code),
        h('p', { class: 'soft', role: 'status' }, 'Waiting for your message. Whoever sends it is the one who will be asked.'),
        h('div', { class: 'tools' }, h('a', { class: 'button', href: begun.link, target: '_blank', rel: 'noreferrer' }, 'Open Telegram here'), closeButton('Cancel')));
      dialog(here);
      const watch = setInterval(() => { if (!here.isConnected || !$('dialog').open) { clearInterval(watch); call('unpair', {}).catch(() => {}); } }, 300);
      while (here.isConnected && $('dialog').open) {
        let out;
        try { out = await call('paired', { code: begun.code }); } catch (err) { clearInterval(watch); if (here.isConnected && err.status !== 401) tell('It did not work', err.message); return; }
        if (out.waiting) continue;
        clearInterval(watch);
        state = out.state;
        done(out.approvals);
        draw();
        if (here.isConnected) tell('Connected', `${out.who} will be asked on Telegram.`);
      }
    },
  },
  h('h2', {}, 'Connect a Telegram bot'),
  h('ol', {}, h('li', {}, 'In Telegram, write /newbot to @BotFather and follow it.'), h('li', {}, 'It ends with a token. Paste it here.')),
  h('div', { class: 'field' }, h('label', { for: 'b-token' }, 'Token'), token, h('p', { class: 'soft small' }, 'Take a bot for this alone. The commands you are asked about go through Telegram, as every message to a bot does.')),
  error,
  h('div', { class: 'tools' }, closeButton('Cancel'), next)));
  token.focus();
}

function drawGrants() {
  if (!$('grants')) return;
  const { grants } = state.approvals;
  $('let-through').hidden = !grants.length;
  syncRows($('grants'), grants, (g) => g.id, 'Nothing.', (g) => {
    const line = h('p', { class: 'soft small' });
    return [
      h('li', {}, h('div', {}, h('p', { class: 'title' }, `${nameOf(g)}${g.machine ? ` on ${g.machine}` : ''}`), line),
        h('button', { type: 'button', onclick: () => act('endgrant', { id: g.id }) }, 'Ask again')),
      () => { line.textContent = `${g.kinds.join(', ')} · for another ${span(Math.max(0, g.until - Date.now()))}`; },
    ];
  });
}

// ---------------------------------------------------------------- activity

let events = [];
const filter = { text: '', failed: false, steps: false };
const openEvents = new Set();

function logRow(e, isNew = false) {
  const outcome = e.tool === null ? '' : e.exit ? (e.exit === 'killed' ? 'killed' : `exit ${e.exit}`) : e.ok ? span(e.ms) : e.refused ? 'refused' : 'failed';
  return h('details', {
    class: [e.exit || (!e.ok && !e.refused) ? 'failed' : e.refused ? 'refused' : null, e.parent ? 'step' : null, isNew ? 'new' : null].filter(Boolean).join(' '),
    open: openEvents.has(e.id),
    ontoggle: (ev) => { if (ev.target.open) openEvents.add(e.id); else openEvents.delete(e.id); },
  },
  h('summary', {},
    h('span', { class: 'when num soft' }, clock.format(e.at)),
    h('span', { class: 'who' }, e.client || e.user || '—'),
    h('span', { class: 'what' }, e.machine && h('span', { class: 'where' }, e.machine), e.tool && h('b', {}, e.tool), e.tool ? h('code', {}, e.summary) : e.summary),
    h('span', { class: 'out num' }, outcome)),
  h('div', { class: 'more' },
    h('p', { class: 'soft small' }, [e.user, e.machine && `on ${e.machine}`, moment.format(e.at), e.ms !== undefined && `took ${span(e.ms)}`, e.via && `inside ${e.via}`].filter(Boolean).join(' · ')),
    e.error && h('p', { class: e.refused ? '' : 'error' }, e.error),
    e.args && e.args !== '{}' && h('pre', {}, e.args),
    e.change && h('div', {}, h('button', { type: 'button', onclick: () => showChange(e.change) }, 'What it changed in files'))));
}

const matches = (e) => (!filter.failed || !e.ok || e.exit) && (filter.steps || !e.parent)
  && (!filter.text || `${e.client} ${e.user} ${e.machine ?? ''} ${e.tool ?? ''} ${e.summary} ${e.error ?? ''}`.toLowerCase().includes(filter.text));

const LOG_ROWS = 200;

function drawLog() {
  const box = $('log');
  if (!box) return;
  const shown = events.filter(matches).slice(-LOG_ROWS).reverse();
  box.replaceChildren(...(shown.length
    ? shown.map((e) => logRow(e))
    : [h('p', { class: 'empty' }, events.length ? 'Nothing matches.' : 'Nothing has happened since the server started.')]));
}

/** One more at the top, leaving the others alone. */
function addToLog(e) {
  const box = $('log');
  if (!box || !matches(e)) return;
  box.querySelector(':scope > .empty')?.remove();
  box.prepend(logRow(e, true));
  while (box.children.length > LOG_ROWS) box.lastChild.remove();
}

const running = () => [
  ...state.calls.map((c) => ({ key: `call ${c.id}`, title: c.tool, note: `· ${c.client}${c.machine ? ` on ${c.machine}` : ''}`, text: c.summary, since: c.startedAt, stop: { call: c.id } })),
  ...state.jobs.map((j) => ({ key: `job ${j.id}`, title: j.name ?? j.id, note: `· in the background${j.client ? `, by ${j.client}` : ''}`, text: j.command, since: j.startedAt, pid: j.pid, stop: { job: j.id } })),
];

function runningRow(item) {
  const time = h('p', { class: 'soft small num' });
  return [
    h('li', {},
      h('div', {}, h('p', { class: 'title' }, item.title, ' ', h('span', { class: 'soft' }, item.note)), h('code', {}, item.text), time),
      h('button', { type: 'button', onclick: () => act('stop', item.stop) }, 'Stop')),
    (now) => { time.textContent = `for ${span(Date.now() - now.since)}${now.pid ? ` · pid ${now.pid}` : ''}`; },
  ];
}

const VIA = { hub: 'through the hub', key: 'access key', github: 'GitHub', ervisio: 'Ervisio', open: 'not signed in', local: 'this machine' };

function activity() {
  const s = state.server;
  if (!s.running && state.isHub) {
    return [h('section', {}, h('h1', {}, 'The hub is not running'),
      h('p', { class: 'soft' }, 'Who may use it and which machines belong to it can be changed all the same. To start it:'),
      copyable('terminalmcp hub'),
      h('p', { class: 'soft' }, 'Or, to have it start with the computer:'),
      copyable('terminalmcp hub service install'))];
  }
  if (!s.running) {
    return [h('section', {}, h('h1', {}, 'The server is not running over HTTP'),
      h('p', { class: 'soft' }, 'There is nothing to watch, but access and settings can be changed. To start it:'),
      copyable('terminalmcp --http'),
      h('p', { class: 'soft' }, 'Or, to have it start with the computer:'),
      copyable('terminalmcp service install'))];
  }
  return [
    h('section', {}, h('div', { class: 'head' }, h('h2', {}, 'Running now')), h('div', { id: 'running', class: 'card' })),
    h('section', {}, h('div', { class: 'head' }, h('h2', {}, 'Clients')), h('div', { id: 'clients', class: 'card' })),
    h('section', { id: 'sessions-part', hidden: true }, h('div', {}, h('h2', {}, 'Shell sessions'), h('p', { class: 'soft' }, 'Folder and variables that clients keep from one command to the next. Nothing runs in them in between.')), h('div', { id: 'sessions', class: 'card' })),
    h('section', {},
      h('div', { class: 'head' }, h('h2', {}, 'Log'),
        h('div', { class: 'tools' },
          h('input', { type: 'search', placeholder: 'Filter', 'aria-label': 'Filter the log', value: filter.text, oninput: (e) => { filter.text = e.target.value.trim().toLowerCase(); drawLog(); } }),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: filter.failed, onchange: (e) => { filter.failed = e.target.checked; drawLog(); } }), 'Only problems'),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: filter.steps, onchange: (e) => { filter.steps = e.target.checked; drawLog(); } }), 'Steps of bulk calls'))),
      h('div', { class: 'card log', id: 'log' })),
    h('section', {}, h('h2', {}, 'Server'), h('div', { id: 'facts' })),
  ];
}

function drawActivity() {
  if (!$('running')) return;
  syncRows($('running'), running(), (x) => x.key, 'Nothing.', runningRow);
  syncRows($('clients'), state.clients, (c) => c.id, 'None since the server started.', (c) => {
    const line = h('p', { class: 'soft small' });
    const levels = h('div', {});
    const revoke = sureButton('Revoke', 'Revoke its access?', () => act('revoke', { id: c.id }));
    let shown = null;
    return [
      h('li', {}, h('div', {}, h('p', { class: 'title' }, c.client), line, levels), revoke),
      (now) => {
        line.textContent = `${now.user === 'local' ? '' : `${now.user.replace(/^hub:/, '')}, `}${VIA[now.via] ?? now.via} · ${now.calls} call${now.calls === 1 ? '' : 's'}${now.refused ? `, ${now.refused} refused` : ''} · last ${ago(now.lastSeen)}`;
        if (shown !== String(now.levels)) { shown = String(now.levels); levels.replaceChildren(now.levels ? levelTags(now.levels) : ''); }
        revoke.hidden = ![...state.keys, ...state.logins].some((k) => k.id === now.id);
      },
    ];
  });
  $('sessions-part').hidden = !state.sessions.length;
  syncRows($('sessions'), state.sessions, (x) => x.id, 'None.', (x) => {
    const line = h('p', { class: 'soft small' });
    const where = h('code', {});
    return [
      h('li', {}, h('div', {}, h('p', { class: 'title' }, x.id, ' ', h('span', { class: 'soft' }, `· ${x.shell}${x.user === 'local' ? '' : `, ${x.user.replace(/^hub:/, '')}`}`)), where, line),
        h('button', { type: 'button', onclick: () => act('endsession', { id: x.id }) }, 'End')),
      (now) => { where.textContent = now.cwd; line.textContent = now.busy ? 'in use' : `used ${ago(now.usedAt)}`; },
    ];
  });
  const s = state.server;
  const fact = (name, value) => value && [h('div', {}, h('dt', {}, name), h('dd', {}, value))];
  $('facts').replaceChildren(card(h('dl', { class: 'facts' },
    fact('Address', s.address ? h('code', {}, s.address) : 'No port open; reached through the hub'),
    fact('Hub', s.hub && [h('code', {}, s.hub.url), ` as ${s.hub.name}: `, { connected: 'connected', connecting: 'not connected, trying', replaced: 'waiting', refused: 'removed', off: 'off' }[s.hub.state] ?? s.hub.state, s.hub.detail && ` (${s.hub.detail})`]),
    fact('The hub may', s.hub && levelTags(s.hub.levels)),
    fact('From outside', s.publicAddress && h('code', {}, s.publicAddress)),
    fact('Folder', !state.isHub && h('code', {}, s.cwd)),
    fact('Running since', `${moment.format(s.startedAt)}${s.service ? ', as a service' : ''}`),
    fact('Version', `${s.version}, ${s.tools} tools${s.readOnly ? ', read-only' : ''}`))));
}

// ----------------------------------------------------------------- changes

let changes = null;

function changesView() {
  return [h('section', {},
    h('div', { class: 'head' },
      h('div', {}, h('h2', {}, 'Changes to files'), h('p', { class: 'soft' }, 'By the file tools. What a command does is not here: a shell, git, a package manager.')),
      sureButton('Delete all copies', 'Then nothing can be undone. Delete?', async () => { await act('forget', {}); await loadChanges(); })),
    h('div', { class: 'card', id: 'changes' }),
    h('p', { class: 'soft small', id: 'changes-room' }))];
}

async function loadChanges() {
  if (current !== 'changes') return;
  try { changes = await call('changes', {}); } catch { return; }
  drawChanges();
}

const place = (p) => h('code', {}, p);
const verb = (c) => (c.pure ? 'Undone' : c.did[0].toUpperCase() + c.did.slice(1));

function drawChanges() {
  if (!$('changes') || !changes) return;
  const all = changes.changes;
  // An undo is shown at what it has undone, for as long as that is here.
  const here = new Set(all.map((c) => c.id));
  const shown = all.filter((c) => !c.pure || !c.reverts.some((r) => here.has(r)));
  syncRows($('changes'), shown, (c) => c.id, 'None yet. When a client writes, moves or deletes a file, it can be taken back here.', (c) => {
    const state_ = h('p', { class: 'soft small' });
    const tools = h('div', { class: 'tools' });
    let drawn = null;
    return [
      h('li', {},
        h('div', {}, h('p', { class: 'title' }, verb(c), ' ', h('span', { class: 'soft' }, `by ${c.client}${c.user === 'local' ? '' : `, ${c.user.replace(/^hub:/, '')}`}${c.pure ? '' : ` with ${c.tool}`}`)),
          h('div', { class: 'places' }, c.paths.slice(0, 3).map(place), c.files > 3 && h('span', { class: 'soft small' }, `and ${c.files - 3} more`)), state_),
        tools),
      (now) => {
        const by = now.undone && changes.changes.find((x) => x.id === now.undone);
        state_.textContent = `${ago(now.at)}${now.undone ? ` · undone${by ? ` ${ago(by.at)}` : ''}` : ''}${now.complete ? '' : ' · interrupted'}`;
        if (drawn === String(now.undone)) return;
        drawn = String(now.undone);
        const together = by ? by.reverts.length : 0;
        tools.replaceChildren(...[
          h('button', { type: 'button', class: 'quiet', onclick: () => showChange(c.id) }, 'What changed'),
          now.undone
            ? by && h('button', { type: 'button', onclick: () => takeBack([by.id]) }, together > 1 ? `Bring all ${together} back` : 'Bring back')
            : [
              h('button', { type: 'button', class: 'quiet', onclick: () => fromHere(c) }, 'Undo from here on'),
              h('button', { type: 'button', onclick: () => takeBack([c.id]) }, 'Undo'),
            ],
        ].flat().filter(Boolean));
      },
    ];
  });
  const mb = (n) => (n < 1048576 ? `${Math.ceil(n / 1024)} KB` : `${Math.round(n / 1048576)} MB`);
  $('changes-room').textContent = `Copies are kept for ${changes.days} days and take ${mb(changes.bytes)} of at most ${mb(changes.maxBytes)}. Deleted files are among them.`;
}

/** Undo these, or say what is in the way and ask. */
async function takeBack(ids, force = false) {
  try {
    const out = await call('undo', { ids, force });
    if ($('dialog').open) $('dialog').close();
    const said = [
      out.left.length && `Left as it is, because no copy was kept or it is somewhere else now: ${out.left.join(', ')}`,
      out.notes.length && `Of what was replaced, this could not be kept: ${out.notes.join(', ')}`,
    ].filter(Boolean);
    if (said.length) tell('Undone, with an exception', said.join('. '));
  } catch (err) {
    if (err.status === 401) return;
    const { problems, change, done = [] } = err.more ?? {};
    if (!problems) tell('It did not work', err.message);
    else {
      dialog(h('div', { class: 'stack' },
        h('h2', {}, 'Something has changed since'),
        done.length > 0 && h('p', {}, `${done.length} change${done.length === 1 ? ' is' : 's are'} undone. The next one is in the way:`),
        h('ul', { class: 'problems' }, problems.slice(0, 12).map((p) => h('li', {}, place(p.path), h('span', { class: 'soft small' }, p.why)))),
        problems.length > 12 && h('p', { class: 'soft small' }, `and ${problems.length - 12} more`),
        h('p', {}, 'Undoing it anyway replaces what is there now. That is kept with the undo, so it can be brought back; if it is too large for that, nothing is touched.'),
        h('div', { class: 'tools' }, closeButton('Leave it'), h('button', { type: 'button', class: 'main', onclick: () => takeBack(ids.slice(ids.indexOf(change)), true) }, 'Undo anyway'))));
    }
  }
  await loadChanges();
}

async function fromHere(c) {
  let plan;
  try { ({ changes: plan } = await call('plan', { since: c.id })); } catch (err) { tell('It did not work', err.message); return; }
  if (plan.length < 2) { takeBack([c.id]); return; }
  const who = [...new Set(plan.map((x) => x.client))].join(', ');
  dialog(h('div', { class: 'stack' },
    h('h2', {}, `Undo ${plan.length} changes?`),
    h('p', {}, `This one and everything after it, by ${who}:`),
    h('ul', { class: 'problems' }, plan.slice(0, 12).map((x) => h('li', {}, place(x.paths[0] ?? x.tool), h('span', { class: 'soft small' }, `${verb(x)}, ${ago(x.at)}${x.files > 1 ? `, and ${x.files - 1} more` : ''}`)))),
    plan.length > 12 && h('p', { class: 'soft small' }, `and ${plan.length - 12} more changes`),
    h('div', { class: 'tools' }, closeButton('Cancel'), h('button', { type: 'button', class: 'main', onclick: () => takeBack(plan.map((x) => x.id)) }, `Undo ${plan.length} changes`))));
}

async function showChange(id) {
  let text;
  try { ({ text } = await call('diff', { id })); } catch (err) { tell('It cannot be shown', err.message); return; }
  const kind = (l) => (/^(\+\+\+|---) /.test(l) ? 'soft' : l.startsWith('+') ? 'ins' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'soft' : null);
  dialog(h('div', { class: 'stack' },
    h('h2', {}, 'What changed'),
    h('pre', { class: 'diff' }, text.split('\n').slice(0, 3000).map((l) => h('span', { class: kind(l) }, `${l}\n`))),
    h('div', { class: 'tools' }, closeButton())));
  $('dialog').classList.add('wide');
}

// ---------------------------------------------------------------- machines

function machinesView() {
  return [h('section', {},
    h('div', { class: 'head' },
      h('div', {}, h('h2', {}, 'Machines'), h('p', { class: 'soft' }, 'The computers behind this hub. They connect to it; nothing connects to them.')),
      h('button', { type: 'button', class: 'main', disabled: !state.configured, onclick: invite }, 'Add a machine')),
    h('div', { class: 'card', id: 'machines' }))];
}

function drawMachines() {
  if (!$('machines')) return;
  syncRows($('machines'), state.machines, (m) => m.name, state.configured ? 'None yet.' : 'Decide in Settings who may use the hub first.', (m) => {
    const dot = h('span', { class: 'dot' });
    const line = h('p', { class: 'soft small' });
    const levels = h('div', {});
    let shown = null;
    return [
      h('li', {}, h('div', {}, h('p', { class: 'title' }, dot, m.name), line, levels),
        sureButton('Remove', 'Take it out of the hub?', () => act('remove', { machine: m.name }))),
      (now) => {
        dot.classList.toggle('on', now.online);
        line.textContent = [
          now.online ? 'online' : now.lastSeenAt ? `offline, last seen ${ago(now.lastSeenAt)}` : 'has not connected yet: run "terminalmcp agent" on it',
          now.platform, now.online && now.cwd, now.online && `version ${now.version}`, now.busy > 0 && `${now.busy} running`,
        ].filter(Boolean).join(' · ');
        if (shown !== String(now.levels)) { shown = String(now.levels); levels.replaceChildren(now.levels ? levelTags(now.levels) : ''); }
      },
    ];
  });
}

function invite() {
  const name = h('input', { id: 'm-name', placeholder: 'its own name, if left empty', maxlength: 64, spellcheck: 'false' });
  const error = h('p', { class: 'error', role: 'alert' });
  dialog(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const out = await call('invite', { name: name.value });
        dialog(h('div', { class: 'stack' },
          h('h2', {}, 'Run this on the machine'),
          h('p', {}, 'Within 15 minutes; it works once. TerminalMCP has to be there already.'),
          copyable(out.command),
          out.local && h('p', { class: 'error' }, 'This address only works on this computer. For the others, give the hub a public one in Settings.'),
          h('p', { class: 'soft' }, 'To let the hub do less there, add for example --levels read --folder /path.'),
          h('div', { class: 'tools' }, closeButton('Done'))));
      } catch (err) { error.textContent = err.message; }
    },
  },
  h('h2', {}, 'Add a machine'),
  h('div', { class: 'field' }, h('label', { for: 'm-name' }, 'What to call it'), name, h('p', { class: 'soft small' }, 'You will say this name to tell your machines apart.')),
  error,
  h('div', { class: 'tools' }, closeButton('Cancel'), h('button', { class: 'main' }, 'Make the command'))));
}

/** Which machines somebody may use: all of them, or these. */
function machinePicker(names, chosen) {
  const every = !chosen || chosen.includes('*');
  const all = h('input', { type: 'checkbox', value: '*', checked: every });
  const each = names.map((n) => h('input', { type: 'checkbox', value: n, checked: every || chosen.includes(n.toLowerCase()) }));
  const box = h('div', { class: 'checks' },
    h('label', { class: 'check' }, all, h('span', {}, 'Every machine', h('small', {}, 'Also those that join later.'))),
    each.map((input) => h('label', { class: 'check' }, input, h('span', {}, input.value))));
  const sync = () => { for (const input of each) { input.disabled = all.checked; if (all.checked) input.checked = true; } };
  all.addEventListener('change', sync);
  sync();
  return box;
}
const pickedMachines = (box) => (box.querySelector('[value="*"]').checked ? ['*'] : pickedLevels(box));
const machineText = (list) => (!list || list.includes('*') ? 'every machine' : list.join(', ') || 'no machine');

// ------------------------------------------------------------------ access

function access() {
  return [
    h('section', {},
      h('div', { class: 'head' },
        h('div', {}, h('h2', {}, 'Access keys'), h('p', { class: 'soft' }, 'For scripts, and for clients that cannot open a browser to sign in.')),
        h('button', { type: 'button', class: 'main', id: 'new-key', onclick: newKey }, 'New key')),
      h('div', { class: 'card', id: 'keys' })),
    h('section', {},
      h('div', {}, h('h2', {}, 'Logins'), h('p', { class: 'soft' }, 'Clients that somebody has connected by signing in.')),
      h('div', { class: 'card', id: 'logins' })),
  ];
}

function drawAccess() {
  if (!$('keys')) return;
  const until = (t) => (t ? `until ${day.format(t)}` : 'no expiry');
  const row = (title, sure, describe) => (item) => {
    const line = h('p', { class: 'soft small' });
    return [
      h('li', {}, h('div', {}, h('p', { class: 'title' }, title(item)), line, levelTags(item.levels)),
        sureButton('Revoke', sure, () => act('revoke', { id: item.id }))),
      (now) => { line.textContent = describe(now); },
    ];
  };
  $('new-key').disabled = !state.people.length;
  syncRows($('keys'), state.keys, (k) => k.id,
    state.people.length ? 'No keys.' : 'Add a person in Settings first: every key belongs to somebody.',
    row((k) => k.name, 'Revoke this key?', (k) => `${k.person}${state.isHub ? ` · ${machineText(k.machines)}` : ''} · ${used(k.lastUsedAt)} · made ${day.format(k.createdAt)} · ${until(k.expiresAt)}`));
  syncRows($('logins'), state.logins, (l) => l.id, 'Nobody has signed in.',
    row((l) => l.client, 'Sign it out?', (l) => `${l.login} on ${VIA[l.provider] ?? l.provider}${state.isHub ? ` · ${machineText(l.machines)}` : ''} · ${used(l.lastUsedAt)} · ${until(l.expiresAt)}`));
}

async function newKey() {
  let settings;
  try { settings = await call('settings'); } catch { return; }
  const person = h('select', { id: 'k-person', onchange: () => fill() }, settings.people.map((p) => h('option', { value: p.name }, p.name)));
  const name = h('input', { id: 'k-name', placeholder: 'laptop, backup script…', maxlength: 64 });
  const days = h('input', { id: 'k-days', type: 'number', min: 0, max: 3650, value: 0, class: 'short' });
  const levels = h('div', {});
  const machines = settings.isHub && settings.machines.length ? machinePicker(settings.machines, null) : null;
  const error = h('p', { class: 'error', role: 'alert' });
  const fill = () => {
    const p = settings.people.find((x) => x.name === person.value);
    levels.replaceChildren(levelPicker(settings.levels, p.levels, p.levels));
  };
  fill();
  dialog(h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const out = await call('key', { name: name.value, person: person.value, days: Number(days.value), levels: pickedLevels(levels), ...(machines ? { machines: pickedMachines(machines) } : {}) });
        state = out.state;
        draw();
        showKey(out.secret);
      } catch (err) { error.textContent = err.message; }
    },
  },
  h('h2', {}, 'New access key'),
  h('div', { class: 'field' }, h('label', { for: 'k-name' }, 'Name'), name),
  settings.people.length > 1 && h('div', { class: 'field' }, h('label', { for: 'k-person' }, 'Belongs to'), person),
  h('div', { class: 'field' }, h('p', { class: 'label' }, 'It may'), levels),
  machines && h('div', { class: 'field' }, h('p', { class: 'label' }, 'On'), machines),
  h('div', { class: 'field' }, h('label', { for: 'k-days' }, 'Days it lasts'), days, h('p', { class: 'soft small' }, '0 means until you revoke it.')),
  error,
  h('div', { class: 'tools' }, closeButton('Cancel'), h('button', { class: 'main' }, 'Create key'))));
}

function showKey(secret) {
  const base = state.server.publicAddress ?? state.server.address ?? state.localUrl;
  const url = base.replace('//0.0.0.0', '//<this machine>');
  dialog(h('div', { class: 'stack' },
    h('h2', {}, 'Copy the key now'),
    h('p', {}, 'It is not stored, so it cannot be shown again.'),
    copyable(secret),
    h('div', { class: 'field' }, h('p', { class: 'label' }, 'Claude Code'), copyable(`claude mcp add --transport http terminal ${url} --header "Authorization: Bearer ${secret}"`)),
    h('div', { class: 'field' }, h('p', { class: 'label' }, 'Claude on the web, desktop or phone'),
      h('p', { class: 'soft' }, 'In the custom connector, add a request header called Authorization with this value:'), copyable(`Bearer ${secret}`)),
    h('div', { class: 'tools' }, closeButton('Done'))));
}

// ---------------------------------------------------------------- settings

/** Checkboxes for the permissions. `shell` contains the first two, so it ticks them. */
function levelPicker(all, chosen, offered = null) {
  const box = h('div', { class: 'checks' });
  const sync = () => {
    const shell = box.querySelector('[value=shell]')?.checked;
    const files = box.querySelector('[value=files]')?.checked;
    for (const [level, implied] of [['read', shell || files], ['files', shell]]) {
      const input = box.querySelector(`[value=${level}]`);
      if (!input) continue;
      input.disabled = Boolean(implied);
      if (implied) input.checked = true;
    }
  };
  const notes = { shell: 'Includes every file of your account.', desktop: 'As powerful as running commands.' };
  for (const l of all) {
    if (offered && !offered.includes(l.name)) continue;
    box.append(h('label', { class: 'check' },
      h('input', { type: 'checkbox', value: l.name, checked: chosen.includes(l.name), onchange: sync }),
      h('span', {}, l.label[0].toUpperCase() + l.label.slice(1), notes[l.name] && h('small', {}, notes[l.name]))));
  }
  sync();
  return box;
}
const pickedLevels = (box) => [...box.querySelectorAll('input:checked')].map((i) => i.value);

// What somebody has typed and not saved, while they look at something else.
let draft = null;

async function settings() {
  if (draft) return draft;
  let data;
  try { data = await call('settings'); } catch (err) { return [h('p', { class: 'empty' }, err.message)]; }
  const form = buildForm(data, () => { draft = nodes; });
  const nodes = [h('section', {},
    h('h1', {}, data.exists ? 'Settings' : data.isHub ? 'Decide who can use the hub' : 'Decide who can use this machine'),
    h('p', { class: 'soft' }, data.isHub
      ? 'Who can reach the machines behind this hub. It runs nothing on this computer itself.'
      : 'For access over HTTP. A client on this machine that starts the server itself is not affected.')),
  form.element];
  return nodes;
}

let fieldId = 0;
function field(name, label, control, ...hints) {
  const id = `f${++fieldId}`;
  const target = control.matches('input,select,textarea') ? control : null;
  if (target) target.id = id;
  return h('div', { class: 'field', 'data-field': name },
    target ? h('label', { for: id }, label) : h('p', { class: 'label' }, label), control, ...hints.filter(Boolean).map((t) => (typeof t === 'string' ? h('p', { class: 'soft small' }, t) : t)));
}

function buildForm(data, onChange) {
  const text = (value, props = {}) => h('input', { value: value ?? '', autocomplete: 'off', spellcheck: 'false', ...props });
  const folders = (value) => h('textarea', { value: (value ?? []).join('\n'), spellcheck: 'false', rows: Math.max(2, (value ?? []).length) });

  // ---- on or off
  const enabled = h('input', { type: 'checkbox', checked: data.enabled, onchange: () => sync() });

  // ---- address
  const ADDRESSES = [
    ['local', 'Only from this machine or this network', null],
    ['own', 'At an address of mine', 'A reverse proxy, a VPN, Tailscale…'],
    ['named', 'Through a Cloudflare tunnel with a fixed address', 'Needs a domain on Cloudflare.'],
    ...(data.isHub ? [] : [['quick', 'Through a Cloudflare quick tunnel', 'A new address at every start, so only access keys work from outside.']]),
  ];
  const address = h('div', { class: 'checks', role: 'radiogroup', 'aria-label': 'Address' }, ADDRESSES.map(([value, label, note]) => h('label', { class: 'check' },
    h('input', { type: 'radio', name: 'address', value, checked: data.address === value, onchange: () => sync() }), h('span', {}, label, note && h('small', {}, note)))));
  const addressValue = () => address.querySelector('input:checked')?.value;
  const publicUrl = text(data.publicUrl, { type: 'url', placeholder: 'https://pc1.example.com', oninput: () => sync() });
  const tunnelToken = text('', { type: 'password', placeholder: data.hasTunnelToken ? 'Unchanged' : '' });
  const publicField = field('publicUrl', 'Public address', publicUrl);
  const tokenField = field('tunnelToken', 'Tunnel token', tunnelToken,
    'In the Cloudflare dashboard, under Zero Trust, Networks, Tunnels: create a tunnel, give it a public hostname that leads to ' + data.localUrl + ', and paste the long value from the install command.');

  // ---- sign-in
  const providers = data.providers.map((p) => {
    const on = h('input', { type: 'checkbox', checked: p.on, onchange: () => sync() });
    const clientId = text(p.clientId);
    const clientSecret = text('', { type: 'password', placeholder: p.hasSecret ? 'Unchanged' : '' });
    const callbacks = h('div', { class: 'checks' });
    const body = h('div', { class: 'sub' },
      h('p', {}, 'Register an application there, with these callback addresses, then create a client secret. ',
        h('a', { href: p.registerUrl, target: '_blank', rel: 'noreferrer' }, `Open ${p.label}`)),
      callbacks,
      h('div', { class: 'pair' }, field(`providers.${p.name}.clientId`, 'Client ID', clientId), field(`providers.${p.name}.clientSecret`, 'Client secret', clientSecret)));
    return {
      ...p, on, clientId, clientSecret, callbacks, body,
      element: h('div', { class: 'checks' }, h('label', { class: 'check' }, on, h('span', {}, `Sign in with ${p.label}`)), body),
    };
  });

  // ---- people and organizations: cards that come and go
  const makeList = (kind, build) => {
    const element = h('div', { class: 'cards', 'data-field': kind });
    const rows = [];
    const renumber = () => rows.forEach((r, i) => r.element.querySelectorAll('[data-part]').forEach((el) => { el.dataset.field = `${kind}.${i}.${el.dataset.part}`; }));
    const add = (value) => {
      const row = build(value, (r) => { rows.splice(rows.indexOf(r), 1); r.element.remove(); renumber(); sync(); touched(); });
      rows.push(row);
      element.append(row.element);
      renumber();
      return row;
    };
    return { element, rows, add };
  };
  const part = (name, el) => { el.dataset.part = name; return el; };
  const folderField = (control) => part('folders', field('', 'Folders, one per line', control, h('p', { class: 'soft small', 'data-hint': '' })));
  const hintFolders = (row) => {
    row.folderField.querySelector('[data-hint]').textContent = pickedLevels(row.levels).includes('shell')
      ? 'What a client sees when it is not allowed to run commands. Empty: the folder the server runs in.'
      : 'Required: this is all they can see. Full paths.';
  };

  const people = makeList('people', (p, remove) => {
    const name = text(p.name, { maxlength: 64 });
    const levels = levelPicker(data.levels, p.levels);
    const folder = folders(p.folders);
    const accounts = data.providers.map((x) => {
      const known = p.accounts?.[x.name];
      const input = text(known?.login);
      return {
        name: x.name, input,
        element: part(x.name, field('', `User name on ${x.label}`, input, known ? (known.id === null ? 'Tied to its account at the first sign-in.' : `Account ${known.id}.`) : null)),
      };
    });
    const row = { was: p.name ?? null, name, levels, folder, accounts, folderField: folderField(folder) };
    if (data.isHub) row.machines = machinePicker(data.machines, p.machines);
    levels.addEventListener('change', () => hintFolders(row));
    row.element = h('div', { class: 'sub' },
      h('div', { class: 'head' }, part('name', field('', 'Name', name)), people.rows.length ? h('button', { type: 'button', class: 'quiet', onclick: () => remove(row) }, 'Remove') : null),
      h('div', { class: 'pair' }, accounts.map((a) => a.element)),
      part('levels', field('', 'May', levels)),
      data.isHub ? part('machines', field('', 'On', row.machines)) : row.folderField);
    hintFolders(row);
    return row;
  });
  (data.people.length ? data.people : [{ name: '', levels: data.levels.map((l) => l.name), folders: [], accounts: {} }]).forEach(people.add);

  const orgs = makeList('orgs', (o, remove) => {
    const provider = h('select', {}, data.providers.map((p) => h('option', { value: p.name }, p.label)));
    provider.value = o.provider;
    const org = text(o.org);
    const levels = levelPicker(data.levels, o.levels);
    const folder = folders(o.folders);
    const row = { provider, org, levels, folder, folderField: folderField(folder) };
    if (data.isHub) row.machines = machinePicker(data.machines, o.machines);
    levels.addEventListener('change', () => hintFolders(row));
    row.element = h('div', { class: 'sub' },
      h('div', { class: 'head' }, h('h3', {}, 'Every member of'), h('button', { type: 'button', class: 'quiet', onclick: () => remove(row) }, 'Remove')),
      h('div', { class: 'pair' }, part('provider', field('', 'Service', provider)), part('org', field('', 'Organization', org))),
      part('levels', field('', 'May', levels)),
      data.isHub ? part('machines', field('', 'On', row.machines)) : row.folderField);
    hintFolders(row);
    return row;
  });
  data.orgs.forEach(orgs.add);

  const sessionDays = h('input', { type: 'number', min: 0, max: 3650, value: data.sessionDays, class: 'short' });

  // ---- put together
  const status = h('p', { class: 'soft', role: 'status' }, data.exists ? `Kept in ${data.file}` : 'Nothing is saved yet.');
  const save = h('button', { class: 'main' }, 'Save');
  const touched = () => { status.textContent = 'Not saved yet.'; onChange(); };
  const rest = h('div', { class: 'card' },
    h('fieldset', { 'data-field': 'address' }, h('legend', {}, data.isHub ? 'How the machines and clients reach the hub' : 'How this machine is reached'), address, publicField, tokenField),
    h('fieldset', {}, h('legend', {}, 'Signing in'),
      h('p', { class: 'soft' }, 'The service only says who somebody is. TerminalMCP gets no access to their repositories.'),
      providers.map((p) => p.element)),
    h('fieldset', {}, h('legend', {}, 'People'), people.element,
      h('div', {}, h('button', { type: 'button', onclick: () => { people.add({ name: '', levels: ['read'], folders: [], accounts: {} }).name.focus(); sync(); touched(); } }, 'Add a person'))),
    h('fieldset', { id: 'orgs' }, h('legend', {}, 'Organizations'), orgs.element,
      h('div', {}, h('button', { type: 'button', onclick: () => { orgs.add({ provider: providers.find((p) => p.on.checked)?.name ?? 'github', org: '', levels: ['read'], folders: [] }).org.focus(); touched(); } }, 'Let in an organization'))),
    h('fieldset', { id: 'duration' }, h('legend', {}, 'How long a login lasts'), field('sessionDays', 'Days', sessionDays, '0 means until it is revoked. For logins from now on.')));

  function sync() {
    rest.hidden = !enabled.checked && !data.isHub;
    const where = addressValue();
    publicField.hidden = where !== 'own' && where !== 'named';
    tokenField.hidden = where !== 'named';
    let base = null;
    try { base = publicField.hidden ? null : new URL(publicUrl.value).origin; } catch { /* not yet an address */ }
    for (const p of providers) {
      p.body.hidden = !p.on.checked;
      p.callbacks.replaceChildren(...[base, 'http://127.0.0.1'].filter(Boolean).map((b) => copyable(b + p.callbackPath)));
    }
    const signIn = new Set(providers.filter((p) => p.on.checked).map((p) => p.name));
    for (const row of people.rows) for (const a of row.accounts) a.element.hidden = !signIn.has(a.name);
    element.querySelector('#orgs').hidden = !signIn.size;
    element.querySelector('#duration').hidden = !signIn.size;
  }

  const element = h('form', {
    novalidate: true,
    oninput: (e) => {
      touched();
      const wrong = e.target.closest('[data-field]:has(> .error)');
      if (wrong) clearErrors(wrong);
    },
    onsubmit: async (e) => {
      e.preventDefault();
      clearErrors(element);
      save.disabled = true;
      status.textContent = 'Saving…';
      try {
        const out = await call('settings', {
          enabled: enabled.checked || data.isHub,
          address: addressValue(),
          publicUrl: publicUrl.value,
          tunnelToken: tunnelToken.value,
          sessionDays: sessionDays.value === '' ? NaN : Number(sessionDays.value),
          providers: Object.fromEntries(providers.map((p) => [p.name, { on: p.on.checked, clientId: p.clientId.value, clientSecret: p.clientSecret.value }])),
          people: people.rows.map((r) => ({
            was: r.was, name: r.name.value, levels: pickedLevels(r.levels), folders: r.folder.value.split('\n'), ...(r.machines ? { machines: pickedMachines(r.machines) } : {}),
            accounts: Object.fromEntries(r.accounts.filter((a) => !a.element.hidden).map((a) => [a.name, a.input.value])),
          })),
          orgs: element.querySelector('#orgs').hidden ? [] : orgs.rows.map((r) => ({ provider: r.provider.value, org: r.org.value, levels: pickedLevels(r.levels), folders: r.folder.value.split('\n'), ...(r.machines ? { machines: pickedMachines(r.machines) } : {}) })),
        });
        state = out.state;
        draft = null;
        await show('settings');
        const said = document.querySelector('.savebar p');
        said.textContent = ['Saved. It applies from now on.', ...out.notes].join(' ');
        if (state.required && !state.keys.length && !out.settings.providers.some((p) => p.on)) {
          dialog(h('div', { class: 'stack' }, h('h2', {}, 'Now make a key'),
            h('p', {}, 'No sign-in is turned on, so an access key is the only way in.'),
            h('div', { class: 'tools' }, closeButton('Later'), h('button', { type: 'button', class: 'main', onclick: newKey }, 'New key'))));
        }
      } catch (err) {
        save.disabled = false;
        status.textContent = 'Not saved.';
        if (err.status !== 401) showError(element, err);
      }
    },
  },
  !data.isHub && card(h('fieldset', { 'data-field': 'enabled' }, h('label', { class: 'check' }, enabled, h('span', {}, h('strong', {}, 'Require a login or an access key'),
    h('small', {}, 'Without it, whoever can reach the port has a shell on this machine.'))))),
  rest,
  h('div', { class: 'card savebar' }, status, save));
  sync();
  return { element };
}

function clearErrors(root) {
  root.querySelectorAll('.error').forEach((e) => e.remove());
  root.querySelectorAll('[aria-invalid]').forEach((e) => e.removeAttribute('aria-invalid'));
}

function showError(root, err) {
  const at = err.field && root.querySelector(`[data-field="${CSS.escape(err.field)}"]`);
  const message = h('p', { class: 'error', role: 'alert' }, err.message);
  if (!at) { root.querySelector('.savebar').prepend(message); return; }
  at.append(message);
  const input = at.querySelector('input,select,textarea');
  input?.setAttribute('aria-invalid', 'true');
  input?.focus();
  at.scrollIntoView({ block: 'center' });
}

// ------------------------------------------------------------ putting it up

const views = { activity, changes: changesView, machines: machinesView, access, approvals, settings };
let current = null;

async function show(name) {
  current = name;
  for (const a of $('nav').children) {
    if (a.hash === `#${name}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  const content = await views[name]();
  if (current !== name) return;
  $('view').replaceChildren(...content);
  drawLog();
  drawChanges();
  draw();
  loadChanges();
}

function draw() {
  const said = h('div', {}, notices());
  // The same words, the same buttons: leave them where they are.
  if (said.textContent !== $('notices').textContent) $('notices').replaceChildren(...said.childNodes);
  if (!state) return;
  $('machine').textContent = state.machine;
  drawAsking();
  drawGrants();
  const waiting = state.approvals.open.length;
  document.title = `${waiting ? `(${waiting}) ` : ''}${state.blockedSince ? 'Stopped · ' : ''}TerminalMCP ${state.isHub ? '' : 'on '}${state.machine}`;
  $('block').hidden = Boolean(state.blockedSince) || !session;
  $('nav-changes').hidden = !state.undo;
  $('nav-machines').hidden = !state.isHub;
  if (state.server.running) drawActivity();
  drawAccess();
  if (state.isHub) drawMachines();
}

let soon = null;
const refreshSoon = () => { soon ??= setTimeout(() => { soon = null; refresh(); }, 200); };

/** Follow the server's events, and again after it comes back. */
async function follow() {
  for (;;) {
    if (!session) return;
    try {
      const res = await fetch('/api/events', { headers: { Authorization: `Bearer ${session}` } });
      if (res.status === 401) { leave(); return; }
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let rest = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (rest + value).split('\n');
        rest = lines.pop();
        for (const line of lines) if (line) take(JSON.parse(line));
      }
    } catch { /* gone; try again */ }
    lost = true;
    draw();
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function take(message) {
  if (message.type === 'past') { events = message.events; drawLog(); }
  if (message.type === 'end') {
    events.push(message.event);
    if (events.length > 500) events.shift();
    addToLog(message.event);
  }
  refreshSoon();
}

const viewFromHash = () => (Object.hasOwn(views, location.hash.slice(1)) ? location.hash.slice(1) : 'activity');

async function main() {
  const given = new URLSearchParams(location.hash.slice(1));
  if (given.has('ticket')) {
    // Out of the address bar and the history first: it is worth a session.
    history.replaceState(null, '', `#${given.get('view') ?? 'activity'}`);
    const res = await fetch('/api/enter', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: given.get('ticket') }) });
    if (res.ok) {
      session = (await res.json()).session;
      sessionStorage.setItem('session', session);
    }
  }
  if (!session) { leave(); return; }
  $('block').addEventListener('click', () => act('block', { on: true }));
  window.addEventListener('hashchange', () => show(viewFromHash()));
  await refresh();
  if (!session) return;
  $('nav').hidden = false;
  await show(state.configured || location.hash === '#settings' ? viewFromHash() : 'activity');
  follow();
  setInterval(() => { if (!document.hidden) refresh(); }, 3000);
}

main();

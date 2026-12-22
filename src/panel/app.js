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
  constructor(message, status, field) { super(message); this.status = status; this.field = field; }
}

async function call(name, body) {
  const res = await fetch(`/api/${name}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${session}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (res.status === 401) { leave(); throw new Refused(data.error, 401); }
  if (!res.ok) throw new Refused(data.error, res.status, data.field);
  return data;
}

function leave() {
  session = null;
  sessionStorage.removeItem('session');
  $('nav').hidden = true;
  $('block').hidden = true;
  $('notices').replaceChildren();
  $('view').replaceChildren(h('section', {},
    h('h1', {}, 'Open the panel from a terminal'),
    h('p', { class: 'soft' }, 'For your safety this page only opens with a link that works once. Run this on the machine:'),
    copyable('terminalmcp panel')));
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
  if (state.problem) out.push(h('div', { class: 'notice bad' }, h('p', {}, `The settings cannot be read, so nobody gets in: ${state.problem}`)));
  else if (!state.required || state.server.noAuth) {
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
    h('span', { class: 'what' }, e.tool && h('b', {}, e.tool), e.tool ? h('code', {}, e.summary) : e.summary),
    h('span', { class: 'out num' }, outcome)),
  h('div', { class: 'more' },
    h('p', { class: 'soft small' }, [e.user, moment.format(e.at), e.ms !== undefined && `took ${span(e.ms)}`, e.via && `inside ${e.via}`].filter(Boolean).join(' · ')),
    e.error && h('p', { class: e.refused ? '' : 'error' }, e.error),
    e.args && e.args !== '{}' && h('pre', {}, e.args)));
}

const matches = (e) => (!filter.failed || !e.ok || e.exit) && (filter.steps || !e.parent)
  && (!filter.text || `${e.client} ${e.user} ${e.tool ?? ''} ${e.summary} ${e.error ?? ''}`.toLowerCase().includes(filter.text));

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
  ...state.calls.map((c) => ({ key: `call ${c.id}`, title: c.tool, note: `· ${c.client}`, text: c.summary, since: c.startedAt, stop: { call: c.id } })),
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

const VIA = { key: 'access key', github: 'GitHub', ervisio: 'Ervisio', open: 'not signed in', local: 'this machine' };

function activity() {
  const s = state.server;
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
        line.textContent = `${now.user === 'local' ? '' : `${now.user}, `}${VIA[now.via] ?? now.via} · ${now.calls} call${now.calls === 1 ? '' : 's'}${now.refused ? `, ${now.refused} refused` : ''} · last ${ago(now.lastSeen)}`;
        if (shown !== String(now.levels)) { shown = String(now.levels); levels.replaceChildren(now.levels ? levelTags(now.levels) : ''); }
        revoke.hidden = ![...state.keys, ...state.logins].some((k) => k.id === now.id);
      },
    ];
  });
  const s = state.server;
  const fact = (name, value) => value && [h('div', {}, h('dt', {}, name), h('dd', {}, value))];
  $('facts').replaceChildren(card(h('dl', { class: 'facts' },
    fact('Address', h('code', {}, s.address)),
    fact('From outside', s.publicAddress && h('code', {}, s.publicAddress)),
    fact('Folder', h('code', {}, s.cwd)),
    fact('Running since', `${moment.format(s.startedAt)}${s.service ? ', as a service' : ''}`),
    fact('Version', `${s.version}, ${s.tools} tools${s.readOnly ? ', read-only' : ''}`))));
}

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
    row((k) => k.name, 'Revoke this key?', (k) => `${k.person} · ${used(k.lastUsedAt)} · made ${day.format(k.createdAt)} · ${until(k.expiresAt)}`));
  syncRows($('logins'), state.logins, (l) => l.id, 'Nobody has signed in.',
    row((l) => l.client, 'Sign it out?', (l) => `${l.login} on ${VIA[l.provider] ?? l.provider} · ${used(l.lastUsedAt)} · ${until(l.expiresAt)}`));
}

async function newKey() {
  let settings;
  try { settings = await call('settings'); } catch { return; }
  const person = h('select', { id: 'k-person', onchange: () => fill() }, settings.people.map((p) => h('option', { value: p.name }, p.name)));
  const name = h('input', { id: 'k-name', placeholder: 'laptop, backup script…', maxlength: 64 });
  const days = h('input', { id: 'k-days', type: 'number', min: 0, max: 3650, value: 0, class: 'short' });
  const levels = h('div', {});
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
        const out = await call('key', { name: name.value, person: person.value, days: Number(days.value), levels: pickedLevels(levels) });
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
  h('div', { class: 'field' }, h('label', { for: 'k-days' }, 'Days it lasts'), days, h('p', { class: 'soft small' }, '0 means until you revoke it.')),
  error,
  h('div', { class: 'tools' }, closeButton('Cancel'), h('button', { class: 'main' }, 'Create key'))));
}

function showKey(secret) {
  const base = state.server.publicAddress ?? state.server.address ?? 'http://127.0.0.1:8787/mcp';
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
    h('h1', {}, data.exists ? 'Settings' : 'Decide who can use this machine'),
    h('p', { class: 'soft' }, 'For access over HTTP. A client on this machine that starts the server itself is not affected.')),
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
    ['quick', 'Through a Cloudflare quick tunnel', 'A new address at every start, so only access keys work from outside.'],
  ];
  const address = h('div', { class: 'checks', role: 'radiogroup', 'aria-label': 'Address' }, ADDRESSES.map(([value, label, note]) => h('label', { class: 'check' },
    h('input', { type: 'radio', name: 'address', value, checked: data.address === value, onchange: () => sync() }), h('span', {}, label, note && h('small', {}, note)))));
  const addressValue = () => address.querySelector('input:checked')?.value;
  const publicUrl = text(data.publicUrl, { type: 'url', placeholder: 'https://pc1.example.com', oninput: () => sync() });
  const tunnelToken = text('', { type: 'password', placeholder: data.hasTunnelToken ? 'Unchanged' : '' });
  const publicField = field('publicUrl', 'Public address', publicUrl);
  const tokenField = field('tunnelToken', 'Tunnel token', tunnelToken,
    'In the Cloudflare dashboard, under Zero Trust, Networks, Tunnels: create a tunnel, give it a public hostname that leads to http://127.0.0.1:8787, and paste the long value from the install command.');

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
    levels.addEventListener('change', () => hintFolders(row));
    row.element = h('div', { class: 'sub' },
      h('div', { class: 'head' }, part('name', field('', 'Name', name)), people.rows.length ? h('button', { type: 'button', class: 'quiet', onclick: () => remove(row) }, 'Remove') : null),
      h('div', { class: 'pair' }, accounts.map((a) => a.element)),
      part('levels', field('', 'May', levels)),
      row.folderField);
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
    levels.addEventListener('change', () => hintFolders(row));
    row.element = h('div', { class: 'sub' },
      h('div', { class: 'head' }, h('h3', {}, 'Every member of'), h('button', { type: 'button', class: 'quiet', onclick: () => remove(row) }, 'Remove')),
      h('div', { class: 'pair' }, part('provider', field('', 'Service', provider)), part('org', field('', 'Organization', org))),
      part('levels', field('', 'May', levels)),
      row.folderField);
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
    h('fieldset', { 'data-field': 'address' }, h('legend', {}, 'How this machine is reached'), address, publicField, tokenField),
    h('fieldset', {}, h('legend', {}, 'Signing in'),
      h('p', { class: 'soft' }, 'The service only says who somebody is. TerminalMCP gets no access to their repositories.'),
      providers.map((p) => p.element)),
    h('fieldset', {}, h('legend', {}, 'People'), people.element,
      h('div', {}, h('button', { type: 'button', onclick: () => { people.add({ name: '', levels: ['read'], folders: [], accounts: {} }).name.focus(); sync(); touched(); } }, 'Add a person'))),
    h('fieldset', { id: 'orgs' }, h('legend', {}, 'Organizations'), orgs.element,
      h('div', {}, h('button', { type: 'button', onclick: () => { orgs.add({ provider: providers.find((p) => p.on.checked)?.name ?? 'github', org: '', levels: ['read'], folders: [] }).org.focus(); touched(); } }, 'Let in an organization'))),
    h('fieldset', { id: 'duration' }, h('legend', {}, 'How long a login lasts'), field('sessionDays', 'Days', sessionDays, '0 means until it is revoked. For logins from now on.')));

  function sync() {
    rest.hidden = !enabled.checked;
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
          enabled: enabled.checked,
          address: addressValue(),
          publicUrl: publicUrl.value,
          tunnelToken: tunnelToken.value,
          sessionDays: sessionDays.value === '' ? NaN : Number(sessionDays.value),
          providers: Object.fromEntries(providers.map((p) => [p.name, { on: p.on.checked, clientId: p.clientId.value, clientSecret: p.clientSecret.value }])),
          people: people.rows.map((r) => ({
            was: r.was, name: r.name.value, levels: pickedLevels(r.levels), folders: r.folder.value.split('\n'),
            accounts: Object.fromEntries(r.accounts.filter((a) => !a.element.hidden).map((a) => [a.name, a.input.value])),
          })),
          orgs: element.querySelector('#orgs').hidden ? [] : orgs.rows.map((r) => ({ provider: r.provider.value, org: r.org.value, levels: pickedLevels(r.levels), folders: r.folder.value.split('\n') })),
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
  card(h('fieldset', { 'data-field': 'enabled' }, h('label', { class: 'check' }, enabled, h('span', {}, h('strong', {}, 'Require a login or an access key'),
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

const views = { activity, access, settings };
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
  draw();
}

function draw() {
  const said = h('div', {}, notices());
  // The same words, the same buttons: leave them where they are.
  if (said.textContent !== $('notices').textContent) $('notices').replaceChildren(...said.childNodes);
  if (!state) return;
  $('machine').textContent = state.machine;
  document.title = `${state.blockedSince ? 'Stopped · ' : ''}TerminalMCP on ${state.machine}`;
  $('block').hidden = Boolean(state.blockedSince) || !session;
  if (state.server.running) drawActivity();
  drawAccess();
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

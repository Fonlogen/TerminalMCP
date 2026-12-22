// The few pages a person sees while connecting a client. Plain HTML, no
// script, nothing loaded from anywhere: they are served by a process that can
// run commands, so there is as little to them as possible.

import { createHash } from 'node:crypto';
import { LEVELS, labelOf } from '../access.js';

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f6f4;--card:#fff;--ink:#1c1d1f;--soft:#5d6066;--line:#dcdcd7;--accent:#1f5fbf;--on:#fff;--warn:#8a4b00;--warnbg:#fff4e2}
@media (prefers-color-scheme:dark){:root{--bg:#131416;--card:#1c1e21;--ink:#ececea;--soft:#a3a6ac;--line:#34373c;--accent:#7fb0ff;--on:#0d1a30;--warn:#ffc98a;--warnbg:#33260f}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:21px;line-height:1.3;margin:0 0 8px;text-wrap:balance}
p{margin:0 0 16px;color:var(--soft)}
strong,code{color:var(--ink)}
code{font:14px ui-monospace,monospace;overflow-wrap:anywhere}
dl{margin:0 0 20px;padding:12px 0;border:solid var(--line);border-width:1px 0;display:grid;grid-template-columns:auto 1fr;gap:6px 16px;font-size:15px}
dt{color:var(--soft)}dd{margin:0;overflow-wrap:anywhere}
fieldset{border:0;margin:0 0 20px;padding:0}
legend{font-weight:600;padding:0;margin-bottom:8px}
label{display:flex;gap:10px;align-items:flex-start;padding:7px 0;cursor:pointer}
input{width:18px;height:18px;margin:3px 0 0;accent-color:var(--accent);flex:none}
label small{display:block;color:var(--soft);font-size:14px}
.warn{background:var(--warnbg);color:var(--warn);border-radius:8px;padding:10px 12px;font-size:15px}
.row{display:flex;gap:10px;flex-wrap:wrap}
button{font:inherit;font-weight:600;min-height:44px;padding:9px 18px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer;flex:1}
button.main{background:var(--accent);border-color:var(--accent);color:var(--on)}
button:focus-visible,input:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
form+form{margin-top:10px}form.wide button{width:100%}`;

const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
const e = escapeHtml;

export function sendPage(res, status, title, body, headers = {}) {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${e(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    // No form-action: it also governs the redirects that follow a submit, and
    // those end at whatever address the client was registered with.
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; base-uri 'none'; frame-ancestors 'none'`,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    // Not "no-referrer": that turns the Origin of our own forms into "null",
    // and Origin is how they are told apart from somebody else's.
    'Referrer-Policy': 'same-origin',
    ...headers,
  });
  res.end(html);
}

/** What the person is being asked to trust: the name is a claim, the address is not. */
function clientRows(client, redirectUri) {
  const url = new URL(redirectUri);
  const local = url.protocol === 'http:';
  const where = local ? 'a program on this computer' : url.protocol === 'https:' ? url.host : `the ${url.protocol}// application`;
  return (
    `<dt>Client</dt><dd><strong>${e(client.name)}</strong>${client.verified ? ` (described by ${e(client.verified)})` : ' (name not verified)'}</dd>` +
    `<dt>Goes back to</dt><dd><strong>${e(where)}</strong></dd>`
  );
}

export function loginPage(res, { request, client, redirectUri, providers, machine }) {
  const buttons = providers
    .map(
      (p, i) =>
        `<form class="wide" method="post" action="/oauth/login"><input type="hidden" name="request" value="${e(request)}">` +
        `<input type="hidden" name="provider" value="${e(p.name)}"><button${i === 0 ? ' class="main"' : ''}>Sign in with ${e(p.label)}</button></form>`,
    )
    .join('');
  sendPage(res, 200, 'Connect to TerminalMCP',
    `<h1>Connect a client to ${e(machine)}</h1>` +
    `<p>Something is asking to use TerminalMCP on this machine. Continue only if you have just started this yourself.</p>` +
    `<dl>${clientRows(client, redirectUri)}</dl>${buttons}`);
}

export function consentPage(res, { request, client, redirectUri, login, providerLabel, machine, offered, preset, folders, machines = null, until }) {
  const boxes = LEVELS.filter((l) => offered.includes(l))
    .map((l) => {
      const text = labelOf(l, machines !== null);
      const label = text[0].toUpperCase() + text.slice(1);
      const note = l === 'shell'
        ? 'Includes every file of this user account.'
        : l === 'desktop' ? 'As powerful as running commands: it can open a terminal.' : null;
      return `<label><input type="checkbox" name="level" value="${l}"${preset.includes(l) ? ' checked' : ''}><span>${e(label)}${note ? `<small>${e(note)}</small>` : ''}</span></label>`;
    })
    .join('');
  const names = folders.map((f) => `<code>${e(f)}</code>`).join(', ');
  // On a hub the folders are up to each machine; which machines is the question.
  const which = machines === null
    ? ''
    : `<fieldset><legend>On</legend>${machines.map((m) => `<label><input type="checkbox" name="machine" value="${e(m)}" checked><span>${e(m)}</span></label>`).join('')}` +
      `<p>${machines.length ? 'With all of them ticked, machines you add later are included.' : 'No machine has joined yet. Those that do are included.'}</p></fieldset>`;
  const where = machines !== null ? '' : offered.includes('shell')
    ? `<p>Without \u201cRun any command\u201d, ${folders.length ? `the granted folders are: ${names}` : 'it sees no files: no folder is set for that (terminalmcp setup)'}.</p>`
    : `<p>Granted folders: ${names || 'none'}.</p>`;
  sendPage(res, 200, 'Allow access',
    `<h1>Allow access to ${e(machine)}?</h1>` +
    `<dl>${clientRows(client, redirectUri)}<dt>Signed in as</dt><dd>${e(login)} on ${e(providerLabel)}</dd><dt>Lasts</dt><dd>${e(until)}</dd></dl>` +
    `<form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${e(request)}">` +
    `<fieldset><legend>It will be able to</legend>${boxes}</fieldset>${which}${where}` +
    `<div class="row"><button name="decision" value="deny">Cancel</button><button class="main" name="decision" value="allow">Allow</button></div></form>`);
}

export function messagePage(res, status, title, text, headers) {
  sendPage(res, status, title, `<h1>${e(title)}</h1><p>${e(text)}</p>`, headers);
}

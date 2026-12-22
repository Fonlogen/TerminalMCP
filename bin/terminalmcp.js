#!/usr/bin/env node
// TerminalMCP entry point.
//   terminalmcp                 start the MCP server on stdio
//   terminalmcp --print-config  print a client config snippet to paste
//   terminalmcp --doctor        check the environment and exit

import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { Server, serveStdio, SERVER_NAME, SERVER_VERSION, log } from '../src/server.js';
import { serveHttp } from '../src/http.js';
import { findCloudflared, installHint, startTunnel } from '../src/tunnel.js';
import { LEVELS, grantableFolders, parseLevels } from '../src/access.js';
import { Authenticator } from '../src/auth/index.js';
import { AuthStore, isLoopbackName } from '../src/auth/store.js';
import { authHome } from '../src/home.js';
import { Agent, joinHub, leaveHub, readLink } from '../src/hub/agent.js';
import { HUB_PORT, HubServer } from '../src/hub/server.js';
import { createGate, endRevoked } from '../src/auth/gate.js';
import { blockedSince, onBlocked, setBlockCommand, setBlocked } from '../src/block.js';
import { PANEL_PORT, RESTART_CODE, panelUrl, runningServers, startPanel } from '../src/panel/server.js';
import { drain } from '../src/running.js';
import { runService } from '../src/service.js';
import { askOnce, checkFolder, describeSettings, listOf, runKeys, runSetup } from '../src/setup.js';
import { resolveSecret } from '../src/plugins.js';
import { detectAvailable, resolveShell } from '../src/shells.js';
import { buildToolset, describeGroups, GROUP_NAMES, ALIASES } from '../src/tools/index.js';
import { Approvals } from '../src/approvals.js';
import { describeApprovals, runApprovals } from '../src/approvals-setup.js';
import { History, visible } from '../src/undo.js';
import { findBrowser } from '../src/cdp.js';
import { LINUX_CAPTURERS, sessionType } from '../src/screen.js';
import { BUILTIN_PLUGINS, describePlugins, loadPlugins, parsePluginList } from '../src/plugins.js';

// Every object in the process inherits from this one, so a property that found
// its way onto it would turn up everywhere, in the environment of a command for
// a start. Nothing here ever adds one.
Object.preventExtensions(Object.prototype);

// `terminalmcp … | head` stops reading before we stop writing.
process.stdout.on('error', (err) => { if (err.code !== 'EPIPE') throw err; });

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ENTRY = join(ROOT, 'bin', 'terminalmcp.js');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [rawKey, inlineVal] = a.slice(2).split(/=(.*)/s);
    const key = rawKey.replace(/-/g, '_');
    // A flag given more than once accumulates, so --allowed-root and --plugin
    // can each be repeated rather than the last one silently winning.
    const set = (v) => {
      if (out[key] === undefined) out[key] = v;
      else if (Array.isArray(out[key])) out[key].push(v);
      else out[key] = [out[key], v];
    };
    if (inlineVal !== undefined) { set(inlineVal); continue; }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { set(next); i++; } else { set(true); }
  }
  return out;
}

const HELP = `${SERVER_NAME} v${SERVER_VERSION} — full terminal control over MCP, zero dependencies.

Usage:
  terminalmcp [options]              start the server (stdio transport)
  terminalmcp --http                 start the server on HTTP instead of stdio
  terminalmcp --print-config         print an MCP client config snippet
  terminalmcp --doctor               report platform, shells and config, then exit
  terminalmcp --list-tools           list the exposed tools, then exit

On this machine:
  terminalmcp panel                  open the panel: who is connected, what runs, settings
                                     (--no-open: only print the address)
  terminalmcp block                  stop everything and run nothing more, for anybody
  terminalmcp unblock                release it
  terminalmcp approvals              whether you are asked before something dangerous is
                                     done, by any client, and where: then
                                     approvals panel, approvals telegram, approvals off,
                                     approvals test; approvals allow | refuse <id> answers
                                     (--kinds <list>, --telegram-token <token|env:NAME>)
  terminalmcp undo                   what clients have changed in files lately; then
                                     undo <id>, undo diff <id>, undo --since <id>
                                     (--force: also where a file was changed again),
                                     undo clear to delete the copies
  terminalmcp service install        start with the computer; server options may follow
  terminalmcp service status | logs | start | stop | restart | uninstall

Several machines behind one address (see "Hub" in the README):
  terminalmcp hub setup              who may use the hub, and its address
  terminalmcp hub                    run it, on a computer the others can reach
  terminalmcp hub invite             a code for one machine to join (--name <name>)
  terminalmcp hub machines           which have joined; hub remove <name> takes one out
                                     Also: hub key, hub panel, hub block, hub approvals,
                                     hub service
  terminalmcp join <url> <code>      let the hub at that address use this machine
                                     (--levels, --folder limit what it may do; --name)
  terminalmcp agent                  stay connected to it, without opening a port.
                                     A server started with --http does so as well.
  terminalmcp leave                  no longer

Who may use it over HTTP:
  terminalmcp setup                  choose: login with GitHub or Ervisio, access keys,
                                     people and permissions, public address
  terminalmcp setup --web            the same, in the browser
  terminalmcp key create             make an access key (--name, --person, --levels, --days)
  terminalmcp key list               settings, keys and logins
  terminalmcp key revoke <id>        end one of them, at once
  Until setup has been run there is NO authentication over HTTP.

Setup without questions (terminalmcp setup --yes ...):
  --person <name>        whose settings the next four are (default: the owner)
  --github <login>, --ervisio <login>    their accounts (or <login>:<numeric id>)
  --levels <list>        read, files, shell, desktop (default: all for the owner)
  --folder <dir>         a folder their clients see without "shell" (repeatable)
  --machines <list>      on a hub: which machines they may use (default: all)
  --github-client-id <id>, --github-client-secret <secret|env:NAME>
  --ervisio-client-id <id>, --ervisio-client-secret <secret|env:NAME>
  --github-url <url>, --ervisio-url <url>    a self-hosted instance
  --org <github:NAME>    let in an organization (--org-levels, --org-folder, and on a
                         hub --org-machines). What is left out stays as it was.
  --public-url <url>     https address this machine is reached at
  --tunnel-token <tok>   Cloudflare tunnel that serves it
  --quick-tunnel, --no-tunnel
  --session-days <n>     how long a login lasts (default 30, 0 = until revoked)
  --key <name>           also create an access key
  --approvals <where>    ask you before something dangerous: panel, telegram (with
                         --telegram-token, --telegram-chat), both with a comma, or none
  --disable              turn authentication off

HTTP transport:
  --http                 serve over HTTP rather than stdio
  --port <n>             port to listen on (default 8787)
  --host <addr>          bind address (default 127.0.0.1; use 0.0.0.0 to expose)
  --path <path>          Streamable HTTP endpoint (default /mcp)
  --panel-port <n>       port of the panel, always on 127.0.0.1 (default 8788)
  --no-panel             do not serve the panel
  --no-auth              do not ask for the login or key that setup configured
  --allowed-origin <o>   let web pages from this origin call the server (repeatable).
                         Pages on this machine always may, others are refused.
  --no-cors              do not send CORS headers
  --strict-sessions      reject requests carrying an unknown Mcp-Session-Id
  --sse-replies          answer POSTs with an SSE stream even when JSON would do
                         (only needed behind a proxy that cuts idle responses)
  --max-body-bytes <n>   request body cap (default 33554432)
  --tunnel               also open a Cloudflare tunnel: the one from setup, or else a
                         quick one, printing its https://<random>.trycloudflare.com
                         URL. Needs cloudflared. A tunnel from setup opens by itself;
                         --no-tunnel keeps it closed.
                         Implies --http, and binds 127.0.0.1 unless --host says
                         otherwise: the tunnel reaches the server, so the port
                         does not need to be open on the network as well.
                         THE URL IS PUBLIC. Run setup first, or it is open to anyone.
  --cloudflared <path>   use this cloudflared binary instead of looking for one

Options:
  --cwd <dir>            default working directory for commands
  --shell <name|path>    auto | bash | gitbash | zsh | fish | sh | cmd | powershell | pwsh | wsl | /path/to/shell
  --config <file>        explicit config file (else terminalmcp.config.json / ~/.terminalmcp/config.json)
  --timeout-ms <n>       default per-command timeout (0 = unlimited)
  --max-output-bytes <n> byte cap per returned stream
  --login                run commands through a login shell
  --read-only            block writes and command execution
  --no-undo              keep no copies of what the file tools change
  --allowed-root <dir>   restrict file tools to this directory (repeatable)
  --log-file <file>      append a JSONL audit log of tool calls
  --vars-file <file>     mirror the server variable store to this file so it survives a restart
  --persist-secrets      also write variables marked secret to that file
  --max-vars <n>         how many variables may be stored (default 200)
  --max-var-bytes <n>    size cap per variable (default 1048576)
  --plugin <name|path>   enable an optional plugin (repeatable): fivem, discord, telegram,
                         or a path to your own .js. Off by default — plugin schemas
                         cost tokens too. Credentials go in the config file or env vars.
  --browser-path <file>  Chromium-family binary for the browser tool (else auto-detected)
  --no-headless          launch the browser with a visible window
  --shots-dir <dir>      where screenshots are saved (default <cwd>/.terminalmcp/shots)
  --max-image-width <n>  scale screenshots to this width before returning (default 1200).
                         An image costs roughly width x height / 750 tokens, so this matters.
  --tools <profile>      which tool groups to expose (default all). Tool schemas cost tokens
                         on every request, so trim them when you do not need them:
                           all      everything (28 tools, ~13.9k tokens)
                           core     shell, jobs, bulk, files, vars (10 tools, ~4.8k)
                           dev      core + search, git, fs, dev, data (~9.2k)
                           ops      core + search, fs, archive, sys, net (~8.5k)
                           web      core + browser, screen, net, search, fs (~10.6k)
                           desktop  core + screen, input, fs, search
                         Or a list: --tools core,git,search  /  --tools all,-watch,-archive
                         Groups are sent in the order you name them. That matters because
                         some clients cap how much tool schema they accept and drop the
                         tail without saying so — list what you need most, first.
                         Groups: ${GROUP_NAMES.join(', ')}
  -h, --help             this text
  -v, --version          print the version

Env: TERMINALMCP_SHELL, TERMINALMCP_CWD, TERMINALMCP_TIMEOUT_MS, TERMINALMCP_MAX_OUTPUT_BYTES,
     TERMINALMCP_LOGIN, TERMINALMCP_KEEP_ANSI, TERMINALMCP_READ_ONLY, TERMINALMCP_LOG_FILE,
     TERMINALMCP_ALLOWED_ROOTS, TERMINALMCP_CONFIG, TERMINALMCP_TOOLS, TERMINALMCP_VARS_FILE,
     TERMINALMCP_BROWSER_PATH, TERMINALMCP_BROWSER_HEADLESS, TERMINALMCP_SHOTS_DIR,
     TERMINALMCP_PLUGINS,
     TERMINALMCP_HTTP, TERMINALMCP_HTTP_HOST, TERMINALMCP_HTTP_PORT, TERMINALMCP_HTTP_PATH,
     TERMINALMCP_HTTP_CORS, TERMINALMCP_HTTP_ALLOWED_ORIGINS,
     TERMINALMCP_HOME (where setup keeps its files, default ~/.terminalmcp)
`;

function overridesFrom(args) {
  const o = {};
  if (typeof args.cwd === 'string') o.cwd = args.cwd;
  if (typeof args.shell === 'string') o.shell = args.shell;
  if (args.timeout_ms !== undefined) o.timeoutMs = Number(args.timeout_ms);
  if (args.max_output_bytes !== undefined) o.maxOutputBytes = Number(args.max_output_bytes);
  if (args.login) o.login = true;
  if (args.keep_ansi) o.keepAnsi = true;
  if (args.read_only) o.readOnly = true;
  if (args.no_undo) o.undo = { enabled: false };
  if (typeof args.log_file === 'string') o.logFile = args.log_file;
  if (args.allowed_root) {
    o.allowedRoots = Array.isArray(args.allowed_root) ? args.allowed_root : [args.allowed_root];
  }
  if (args.max_jobs !== undefined) o.maxJobs = Number(args.max_jobs);
  if (typeof args.tools === 'string') o.tools = args.tools;
  if (typeof args.vars_file === 'string') o.varsFile = args.vars_file;
  if (args.persist_secrets) o.persistSecrets = true;
  if (args.max_vars !== undefined) o.maxVars = Number(args.max_vars);
  if (args.max_var_bytes !== undefined) o.maxVarBytes = Number(args.max_var_bytes);

  if (args.plugin) o.plugins = Array.isArray(args.plugin) ? args.plugin : [args.plugin];
  if (typeof args.plugins === 'string') o.plugins = args.plugins;

  const browser = {};
  if (typeof args.browser_path === 'string') browser.executable = args.browser_path;
  if (args.no_headless) browser.headless = false;
  if (Object.keys(browser).length) o.browser = browser;

  const shots = {};
  if (typeof args.shots_dir === 'string') shots.dir = args.shots_dir;
  if (args.max_image_width !== undefined) shots.maxWidth = Number(args.max_image_width);
  if (Object.keys(shots).length) o.screenshots = shots;

  const http = {};
  if (args.http) http.enabled = true;
  if (args.port !== undefined) http.port = Number(args.port);
  if (typeof args.host === 'string') http.host = args.host;
  if (typeof args.path === 'string') http.path = args.path;
  if (args.no_cors) http.cors = false;
  if (args.strict_sessions) http.strictSessions = true;
  if (args.sse_replies) http.sseReplies = true;
  if (args.max_body_bytes !== undefined) http.maxBodyBytes = Number(args.max_body_bytes);
  if (args.allowed_origin) http.allowedOrigins = [args.allowed_origin].flat().map(String);
  if (args.tunnel) {
    http.enabled = true;
    http.tunnel = true;
    // Binding the loopback is enough with a tunnel, and it is one fewer way in.
    if (typeof args.host !== 'string') http.host = '127.0.0.1';
  }
  if (typeof args.cloudflared === 'string') http.cloudflaredPath = args.cloudflared;
  if (Object.keys(http).length) o.http = http;

  return o;
}

function printConfigSnippet(cfg, settings) {
  if (cfg.http.enabled) {
    printHttpConfigSnippet(cfg, settings);
    return;
  }
  const block = {
    mcpServers: {
      terminal: {
        command: 'node',
        args: [ENTRY],
        env: {
          TERMINALMCP_CWD: cfg.cwd,
          ...(cfg.shell !== 'auto' ? { TERMINALMCP_SHELL: String(cfg.shell) } : {}),
        },
      },
    },
  };

  const lines = [
    '# Claude Code / Claude Desktop / Cursor  (claude_desktop_config.json, .mcp.json)',
    JSON.stringify(block, null, 2),
    '',
    '# Claude Code, one-liner:',
    `claude mcp add terminal -- node "${ENTRY}"`,
    '',
    '# VS Code (.vscode/mcp.json):',
    JSON.stringify(
      { servers: { terminal: { type: 'stdio', command: 'node', args: [ENTRY] } } },
      null,
      2,
    ),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function printHttpConfigSnippet(cfg, settings) {
  const { host, port, path, ssePath } = cfg.http;
  // 0.0.0.0 is a bind address, not something a client can dial.
  const dialHost = host === '0.0.0.0' || host === '::' ? '<this-machine-ip>' : host;
  const base = (settings?.enabled && settings.publicUrl) || `http://${dialHost}:${port}`;

  const lines = [
    `# Start the server first:  node "${ENTRY}" --http --host ${host} --port ${port}`,
    ...(settings?.enabled
      ? [
        '# Authentication is on. A client that can sign in opens the browser by itself;',
        '# for the others, "terminalmcp key create" makes a key to send as the header',
        '#   Authorization: Bearer <key>',
      ]
      : []),
    '',
    '# Claude Code, one-liner:',
    `claude mcp add --transport http terminal ${base}${path}`,
    '',
    '# Claude Desktop / Cursor (.mcp.json, claude_desktop_config.json):',
    JSON.stringify(
      { mcpServers: { terminal: { type: 'http', url: `${base}${path}` } } },
      null,
      2,
    ),
    '',
    '# VS Code (.vscode/mcp.json):',
    JSON.stringify(
      { servers: { terminal: { type: 'http', url: `${base}${path}` } } },
      null,
      2,
    ),
    '',
    '# Older clients that only speak the 2024-11-05 HTTP+SSE transport:',
    JSON.stringify(
      { mcpServers: { terminal: { type: 'sse', url: `${base}${ssePath}` } } },
      null,
      2,
    ),
    '',
    `# Health check:  curl ${base}/health`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** Whether the browser tool will find something to drive, without launching it. */
function describeBrowser(cfg) {
  try {
    const b = findBrowser(cfg.browser.executable);
    return `${b.path} (${b.kind}, found via ${b.source})${cfg.browser.headless ? ', headless' : ', windowed'}`;
  } catch {
    return 'no Chromium-family browser found — `browser attach` can still drive one started with --remote-debugging-port';
  }
}

/** Whether the screen tool has a desktop and a capture back end. */
function describeScreen() {
  const session = sessionType();
  if (!session) return 'no graphical session (DISPLAY/WAYLAND_DISPLAY unset) — desktop capture unavailable, browser screenshots still work';
  if (session === 'windows') {
    return 'windows — PowerShell + System.Drawing (if a shot fails, run screen { action: "probe" }: '
      + 'capture needs the interactive desktop, which a service or an SSH login does not have)';
  }
  if (session === 'quartz') return 'macOS — screencapture (needs Screen Recording permission)';
  const found = LINUX_CAPTURERS.filter((c) => onPathSync(c.name)).map((c) => c.name);
  return found.length
    ? `${session} — ${found.join(', ')}`
    : `${session} — no capture tool installed (try: apt install ${session === 'wayland' ? 'grim' : 'maim'})`;
}

function onPathSync(name) {
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of (process.env.PATH || '').split(sep).filter(Boolean)) {
    if (existsSync(join(dir, name))) return true;
  }
  return false;
}

/**
 * A large toolset is silently lossy on some clients.
 *
 * Observed in the wild: a client that accepted the first 26 tools and dropped
 * the remaining three without a word — the server had sent all of them, the
 * transport was fine, and nothing anywhere said otherwise. The only signal was
 * that the missing ones were the tail of the list. Since there is no way to
 * detect this from the server side, say it up front instead.
 */
function warnIfToolsetIsLarge(server) {
  const kb = server.toolBytes / 1024;
  if (kb < 40) return;
  process.stderr.write(
    `[terminalmcp] NOTE: ${server.tools.length} tools, ${kb.toFixed(1)} KB of schema ` +
    `(~${server.toolTokens} tokens) on every request.\n` +
    '[terminalmcp]       Some MCP clients cap how much tool schema they accept and drop the\n' +
    '[terminalmcp]       rest silently — one has been seen stopping at about 41 KB. If tools\n' +
    '[terminalmcp]       go missing in your client, that is where to look: compare its list\n' +
    '[terminalmcp]       against --list-tools (or GET /health over HTTP).\n' +
    '[terminalmcp]       Trim with --tools, e.g. --tools core,screen or --tools all,-browser.\n' +
    '[terminalmcp]       Groups are sent in the order you name them, so what you list first\n' +
    '[terminalmcp]       is what survives a client that truncates.\n',
  );
}

function doctor(cfg, plugins, settings, store) {
  const toolset = buildToolset(cfg.tools, { cfg, jobs: { list: () => [] } }, plugins.groups);
  const shell = (() => {
    try {
      return resolveShell(cfg.shell, cfg.shells);
    } catch (err) {
      return { name: 'ERROR', command: err.message, mode: '-' };
    }
  })();
  const out = [
    `${SERVER_NAME} v${SERVER_VERSION}`,
    `node        ${process.version}`,
    `platform    ${process.platform}/${process.arch}`,
    `entry       ${ENTRY}`,
    `cwd         ${cfg.cwd}`,
    `config      ${cfg.configPath || '(none, using defaults)'}`,
    `shell spec  ${cfg.shell}`,
    `resolved    ${shell.name} -> ${shell.command} (mode=${shell.mode})`,
    `shells here ${detectAvailable().map((s) => `${s.name}=${s.command}`).join('\n            ') || '(none detected!)'}`,
    `timeout     ${cfg.timeoutMs}ms`,
    `max output  ${cfg.maxOutputBytes} bytes`,
    `max jobs    ${cfg.maxJobs}`,
    `read-only   ${cfg.readOnly}`,
    `allowedRoots ${cfg.allowedRoots.length ? cfg.allowedRoots.join(', ') : '(unrestricted)'}`,
    `denyCommands ${cfg.denyCommands.length || 0} pattern(s)`,
    `approvals   you are ${describeApprovals(new Approvals({ home: store.home, command: store.command }))}`,
    `undo        ${cfg.undo.enabled ? `copies kept for ${cfg.undo.days} day(s), up to ${Math.round(cfg.undo.maxBytes / 1048576)} MB, in ${join(store.home, 'undo')}` : 'off'}`,
    `vars store  ${cfg.varsFile ? `mirrored to ${cfg.varsFile}` : 'memory only'}, max ${cfg.maxVars} x ${cfg.maxVarBytes}B`,
    `browser     ${describeBrowser(cfg)}`,
    `screen      ${describeScreen()}`,
    `images      scaled to <=${cfg.screenshots.maxWidth}px wide, saved under ${cfg.screenshots.dir || '<cwd>/.terminalmcp/shots'}`,
    `profile     ${cfg.tools} -> ${toolset.groups.join(', ')}`,
    `tools       ${toolset.tools.length} tools, ~${toolset.estimatedTokens} tokens ` +
      `(${(toolset.bytes / 1024).toFixed(1)} KB) of schema per request` +
      `${toolset.bytes / 1024 >= 40 ? '  <-- large; some clients silently drop the tail (see --help)' : ''}`,
    ...describeGroups(toolset.groups, plugins.groups).map(
      (g) =>
        `  ${g.active ? '[x]' : '[ ]'} ${g.name.padEnd(9)} ~${String(g.estimatedTokens).padStart(5)} tok  ` +
        `${g.plugin ? 'plugin: ' : ''}${g.toolNames.join(', ')}`,
    ),
    `plugins     ${parsePluginList(cfg.plugins).length ? '' : 'none enabled'}`,
    ...describePlugins(plugins),
    `transport   ${
      cfg.http.enabled
        ? `http on ${cfg.http.host}:${cfg.http.port}${cfg.http.path}${settings?.enabled ? '' : ' (no auth)'}`
        : 'stdio'
    }`,
    `tunnel      ${describeTunnel(cfg, settings)}`,
    'access over HTTP',
    ...(settings ? describeSettings(settings, store) : [`NOT SET UP${store.hub ? '' : ': no authentication'}. Run "${store.command} setup".`]).map((l) => `  ${l}`),
  ];
  process.stdout.write(`${out.join('\n')}\n`);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    process.stdout.write(`\nWARNING: node ${process.version} is too old; TerminalMCP needs >= 18.\n`);
    process.exitCode = 1;
  }
}

/** Whether a quick tunnel is wanted, and whether it could be opened. */
function describeTunnel(cfg, settings = null) {
  const found = findCloudflared({ explicit: cfg.http.cloudflaredPath });
  if (settings?.enabled && settings.tunnel) {
    return `${settings.tunnel.mode}, opened with --http${found ? ` -> ${found}` : `, but cloudflared is not installed:\n            ${installHint().replace(/\n/g, '\n            ')}`}`;
  }
  if (!cfg.http.tunnel) {
    return found
      ? `off (--tunnel would use ${found})`
      : 'off (cloudflared not installed, so --tunnel would fail)';
  }
  return found
    ? `on -> ${found}, public URL printed at startup${settings?.enabled ? '' : ' (NO AUTH)'}`
    : `on, but cloudflared is not installed:\n            ${installHint().replace(/\n/g, '\n            ')}`;
}

async function main() {
  const words = process.argv.slice(2);
  // Two words that change what the rest is about.
  const mode = words[0] === 'hub' || words[0] === 'agent' ? words.shift() : 'server';
  const isHub = mode === 'hub';
  const args = parseArgs(words);

  if (args.help || args.h) { process.stdout.write(HELP); return; }
  if (args.version || args.v) { process.stdout.write(`${SERVER_VERSION}\n`); return; }

  // A hub is a different thing from the server that may run next to it: other
  // people, other keys. So it has the same files in a folder of its own, and
  // everything that works on those works on it.
  if (isHub) process.env.TERMINALMCP_HOME = join(authHome(), 'hub');
  const configure = (given) => {
    if (typeof given.config === 'string') process.env.TERMINALMCP_CONFIG = given.config;
    const overrides = overridesFrom(given);
    if (!isHub) return loadConfig({ overrides });
    // Not the config file of whatever folder this is started in.
    const cfg = loadConfig({ overrides, port: HUB_PORT, files: [process.env.TERMINALMCP_CONFIG ?? join(authHome(), 'config.json')] });
    cfg.http.enabled = true;
    return cfg;
  };
  /** Rules about commands and files, where there are no commands and no files. */
  const assertHubConfig = (cfg) => {
    const useless = ['readOnly', 'allowedRoots', 'denyCommands', 'denyPaths'].filter((k) => (Array.isArray(cfg[k]) ? cfg[k].length : cfg[k]));
    if (!isHub || !useless.length) return;
    throw new Error(
      `${useless.join(', ')}: a hub runs nothing itself, so this would protect nothing. Set it on the machines ` +
      '(for example "terminalmcp agent --read-only"), or give people less in "terminalmcp hub setup".',
    );
  };
  let port;
  try { ({ port } = configure(args).http); } catch { /* said when it matters */ }
  const store = new AuthStore(authHome(), { hub: isHub, port: port ?? (isHub ? HUB_PORT : 8787) });
  setBlockCommand(store.command);
  const copies = () => (isHub ? null : new History({ ...configure(args).undo, dir: join(store.home, 'undo') }));
  const commands = {
    ...(isHub ? hubCommands(store, args) : {
      undo: () => undo(copies(), args),
      join: () => join_(store, args),
      leave: () => leave(store),
    }),
    setup: () => (args.web ? openPanel(store, args, 'settings', copies()) : runSetup({ store, args })),
    key: () => runKeys({ store, args }),
    approvals: () => runApprovals({
      approvals: new Approvals({ home: store.home, command: store.command, log: (text) => process.stderr.write(`${text}\n`) }),
      args,
      say: (line = '') => process.stdout.write(`${line}\n`),
      askToken: () => askOnce('Token of the bot (or env:NAME to read it from a variable)', { secret: true }),
    }),
    panel: () => openPanel(store, args, '', copies()),
    block: () => { setBlocked(true); process.stdout.write(`Blocked: nothing runs until "${store.command} unblock".\n`); return 0; },
    unblock: () => { setBlocked(false); process.stdout.write('Released.\n'); return 0; },
    service: () => runService({
      store,
      entry: ENTRY,
      argv: ((argv) => (mode === 'agent' && argv[0] === 'install' ? [...argv, '--agent'] : argv))(process.argv.slice(process.argv.indexOf('service') + 1)),
      joined: readLink(store.home),
      // What those options come to, with the config file taken into account.
      understand: (argv) => {
        const given = parseArgs(argv);
        const cfg = configure(given);
        assertHubConfig(cfg);
        return { ...cfg.http, noAuth: Boolean(given.no_auth) };
      },
    }),
  };
  if (Object.hasOwn(commands, args._[0] ?? '')) {
    // A command is over when it says so. A request that never ends (Node 18 has
    // those) keeps nothing alive, and the program would leave in silence.
    const awake = setInterval(() => {}, 2 ** 30);
    try {
      checkOptions(args._[0], args);
      // The address that is printed is the one of the server that is running.
      if (['key', 'setup', 'invite'].includes(args._[0]) && args.port === undefined) {
        const live = (await runningServers(store.home)).find((x) => x.httpPort);
        if (live) store.localUrl = `http://127.0.0.1:${live.httpPort}`;
      }
      process.exitCode = await commands[args._[0]]();
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    } finally {
      clearInterval(awake);
    }
    return;
  }
  if (args._.length) {
    process.stderr.write(`Unknown command "${args._[0]}". See terminalmcp --help.\n`);
    process.exit(2);
  }

  let cfg;
  try {
    cfg = configure(args);
    assertHubConfig(cfg);
  } catch (err) {
    process.stderr.write(`Config error: ${err.message}\n`);
    process.exit(2);
  }

  // Broken settings stop the server: not knowing who is allowed is no reason
  // to let everybody in. stdio does not use them, so it does not care.
  let settings = null;
  try {
    settings = store.settings();
  } catch (err) {
    if (cfg.http.enabled) {
      process.stderr.write(`Authentication settings: ${err.message}\nFix the file, or run "${store.command} setup" after moving it away.\n`);
      process.exit(2);
    }
  }
  if (isHub && (!settings?.enabled || args.no_auth)) {
    process.stderr.write('A hub is a way into every machine behind it, so it always asks who is there.\nRun "terminalmcp hub setup" first.\n');
    process.exit(2);
  }
  if (isHub && cfg.http.tunnel && settings.tunnel?.mode !== 'named') {
    process.stderr.write('The address of a quick tunnel changes at every start, and the machines have to find the hub again.\nRun "terminalmcp hub setup" and use a tunnel with a fixed address.\n');
    process.exit(2);
  }
  if (mode === 'agent') {
    let link = null;
    try {
      link = readLink(store.home);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    if (!link) {
      process.stderr.write('This machine has not joined a hub yet. On the hub, run "terminalmcp hub invite"; it says what to run here.\n');
      process.exit(2);
    }
    cfg.http.enabled = false;
  }

  if (args.print_config) { printConfigSnippet(cfg, settings); return; }

  // Plugins are loaded before anything reports on the toolset, so --doctor and
  // --list-tools describe what the server will actually expose.
  const plugins = await loadPlugins(cfg);
  for (const e of plugins.errors) process.stderr.write(`[terminalmcp] plugin ${e.name}: ${e.message}\n`);

  if (args.doctor) { doctor(cfg, plugins, settings, store); return; }
  if (args.list_tools) {
    const set = buildToolset(cfg.tools, { cfg, jobs: { list: () => [] } }, plugins.groups);
    const lines = [
      `profile "${cfg.tools}" -> ${set.tools.length} tools, ~${set.estimatedTokens} tokens of schema`,
      '',
      `groups (bundles: ${Object.keys(ALIASES).join(', ')})`,
      ...describeGroups(set.groups, plugins.groups).map(
        (g) =>
          `  ${g.active ? '[x]' : '[ ]'} ${g.name.padEnd(9)} ~${String(g.estimatedTokens).padStart(5)} tok  ` +
          `${g.plugin ? 'plugin: ' : ''}${g.label}`,
      ),
      '',
      ...set.tools.map((t) => `${t.name}\n  ${t.description}`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  const secured = Boolean(settings?.enabled) && !args.no_auth;
  const tunnel = cfg.http.enabled && !args.no_tunnel && (cfg.http.tunnel || (secured && settings.tunnel !== null));
  if (tunnel && settings?.enabled && args.no_auth) {
    process.stderr.write('--no-auth and a tunnel together would give everybody a shell on this machine. Drop one of them.\n');
    process.exit(2);
  }

  const server = isHub ? new HubServer(cfg, plugins, { store, log }) : new Server(cfg, plugins);
  warnIfToolsetIsLarge(server);
  log(
    `v${SERVER_VERSION} ready — shell=${cfg.shell} cwd=${cfg.cwd} ` +
    `tools=${server.tools.length} (${server.toolGroups.join(',')}, ~${server.toolTokens} tok)` +
    `${plugins.loaded.length ? ` plugins=${plugins.loaded.map((p) => p.name).join(',')}` : ''}` +
    `${cfg.readOnly ? ' [READ-ONLY]' : ''}`,
  );

  try {
    const asking = server.approvals.settings();
    if (asking?.channels.length) log(`the owner is asked before what is dangerous: ${asking.channels.join(', ')}`);
  } catch (err) {
    log(`what is dangerous does not run, because the settings of the approvals cannot be read: ${err.message}`);
  }
  // Switched off, what is still there goes when its time has come all the same.
  if (!isHub) (server.history ?? new History({ ...cfg.undo, dir: join(store.home, 'undo'), log })).start();
  server.approvals.start();
  if (blockedSince() !== null) log(`BLOCKED by the owner: nothing runs until "${store.command} unblock"`);
  onBlocked((at) => {
    log('blocked by the owner: stopping everything');
    server.stopEverything({ leftover: true, before: at });
  });

  if (!cfg.http.enabled && mode !== 'agent') { serveStdio(server); return; }

  // Not for the commands it runs: they are not the service.
  const asService = process.env.TERMINALMCP_SERVICE === '1' && Boolean(process.channel);
  delete process.env.TERMINALMCP_SERVICE;
  if (asService) {
    process.on('disconnect', () => {
      log('the service is gone; stopping');
      // The handlers, not the signal: Windows would end it without them.
      process.emit('SIGTERM');
    });
  }

  // Everybody's values and everybody's calls are in the last two, so a folder
  // they are in cannot be given to somebody who may only see their own.
  server.privateDirs = [store.home, cfg.logFile, cfg.varsFile].filter(Boolean).map((p) => resolve(p));
  if (secured && !isHub && mode !== 'agent') {
    const candidates = [...settings.people, ...settings.orgs].flatMap((w) => w.folders).concat(cfg.cwd);
    for (const folder of new Set(candidates)) {
      if (!grantableFolders([folder], server.privateDirs).length) {
        log(`clients without "shell" will not see ${folder}: it contains the credentials, the audit log or the variables file`);
      }
    }
  }

  // Set once the tunnel is up; the panel and the gate both ask.
  // `active` from before there is an address: by the time there is one, it is
  // too late to decide that it needed a login.
  const open = { active: tunnel, url: null };
  let auth = null;
  const gate = createGate({
    store, log,
    disabled: Boolean(args.no_auth),
    always: isHub,
    tunnelOpen: () => open.active,
    make: () => {
      auth = new Authenticator({
        store, log, mcpPath: cfg.http.path, ssePath: cfg.http.ssePath,
        audit: (entry) => {
          server.local.audit(entry);
          server.monitor.note({ user: entry.login ?? entry.account ?? '', client: entry.client ?? '', tool: null, summary: entry.event.replaceAll('_', ' '), ok: entry.event === 'login' });
        },
        defaultFolder: cfg.cwd, privatePaths: server.privateDirs,
      });
      auth.tunnelUrl = open.url;
      return auth;
    },
  });
  if (mode === 'agent') runWithoutPort(server);
  else serveHttp(server, { ...cfg.http, gate, machines: server.machines });

  if (!args.no_auth && mode !== 'agent') endRevoked({ store, monitor: server.monitor });

  // Also when this machine has joined nothing yet: "terminalmcp join" is then
  // all it takes.
  let agent = null;
  if (!isHub && !args.no_hub) {
    agent = new Agent({ server, home: store.home, version: SERVER_VERSION, log });
    agent.start();
    process.on('SIGTERM', () => agent.stop());
    process.on('SIGINT', () => agent.stop());
  }

  if (!args.no_panel) {
    const started = { tunnel: JSON.stringify(settings?.enabled ? settings.tunnel : null), url: settings?.publicUrl ?? null };
    try {
      await startPanel({
        store, server, log, machines: server.machines ?? null,
        httpPort: mode === 'agent' ? null : cfg.http.port,
        port: args.panel_port === undefined ? PANEL_PORT : Number(args.panel_port),
        restart: asService ? () => {
          log('restarting, as asked in the panel');
          server.stopEverything();
          Promise.all([drain(), server.approvals.settled(1500)]).then(() => process.exit(RESTART_CODE));
        } : null,
        status: (now) => ({
          version: SERVER_VERSION,
          cwd: cfg.cwd,
          startedAt: Date.now() - Math.round(process.uptime() * 1000),
          kind: mode,
          hub: agent?.status() ?? null,
          address: mode === 'agent' ? null : `http://${cfg.http.host}:${cfg.http.port}${cfg.http.path}`,
          publicAddress: open.url ? `${open.url}${cfg.http.path}` : (now?.enabled && now.publicUrl ? `${now.publicUrl}${cfg.http.path}` : null),
          tunnelOpen: open.active,
          onNetwork: mode !== 'agent' && (open.active || !isLoopbackName(cfg.http.host)),
          noAuth: Boolean(args.no_auth),
          service: asService,
          tools: server.tools.length,
          readOnly: cfg.readOnly,
          // The login and the people apply at once; a tunnel is opened at start.
          restartFor: !args.no_auth && !args.no_tunnel && now?.enabled
            && (JSON.stringify(now.tunnel) !== started.tunnel || (now.tunnel?.mode === 'named' && now.publicUrl !== started.url)) ? 'tunnel' : null,
        }),
      });
      log(`  panel:           ${commandHint()} ${isHub ? 'hub ' : ''}panel`);
    } catch (err) {
      log(`the panel could not be started: ${err.message}`);
    }
  }
  if (tunnel) {
    await openTunnel(cfg, secured ? settings : null, (url) => {
      open.url = url;
      open.active = url !== null;
      if (auth) auth.tunnelUrl = url;
    });
  }
}

/** The process of an agent: what serveHttp() does about signals, without the server. */
function runWithoutPort(server) {
  const leaveNow = (why) => {
    log(`${why}: stopping`);
    server.stopEverything();
    Promise.all([drain(), server.approvals.settled(1500)]).then(() => process.exit(0));
  };
  process.on('SIGINT', () => leaveNow('SIGINT'));
  process.on('SIGTERM', () => leaveNow('SIGTERM'));
  process.on('uncaughtException', (err) => log(`uncaught: ${err.stack || err.message}`));
  process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err?.stack || err}`));
  // The panel may be switched off, and the hub away for a while.
  setInterval(() => {}, 2 ** 30);
}

const one = (value, flag) => {
  if (value !== undefined && typeof value !== 'string') throw new Error(`--${flag} needs a value, once.`);
  return value;
};

/**
 * What each command understands. A typo in one of these decides who may do
 * what, so it is an error and not something to pass over.
 */
const COMMAND_OPTIONS = {
  setup: [
    'yes', 'web', 'no_open', 'person', 'github', 'ervisio', 'levels', 'folder', 'machines', 'org', 'org_levels', 'org_folder', 'org_machines',
    ...['github', 'ervisio'].flatMap((p) => [`${p}_client_id`, `${p}_client_secret`, `${p}_url`]),
    'public_url', 'tunnel_token', 'quick_tunnel', 'no_tunnel', 'session_days', 'key', 'disable', 'panel_port', 'approvals', 'telegram_token', 'telegram_chat',
  ],
  key: ['name', 'person', 'levels', 'machines', 'days'],
  panel: ['no_open', 'panel_port'],
  approvals: ['kinds', 'telegram_token', 'telegram_chat'],
  undo: ['since', 'force'],
  invite: ['name'],
  join: ['name', 'levels', 'folder'],
};

function checkOptions(command, args) {
  // These are followed by options of the server itself.
  if (command === 'service') return;
  const known = [...(COMMAND_OPTIONS[command] ?? []), 'port', 'config', 'cwd'];
  const flag = (k) => `--${k.replaceAll('_', '-')}`;
  for (const k of Object.keys(args)) {
    if (k === '_' || known.includes(k)) continue;
    const near = known.find((x) => x.startsWith(k) || k.startsWith(x));
    throw new Error(`"${command}" has no option ${flag(k)}.${near ? ` Did you mean ${flag(near)}?` : ''}`);
  }
}

function hubCommands(store, args) {
  const say = (line) => process.stdout.write(`${line}\n`);
  return {
    invite: () => {
      const settings = store.settings();
      if (!settings?.enabled) throw new Error('Run "terminalmcp hub setup" first.');
      const code = store.invite({ name: one(args.name, 'name') ?? null });
      say('On the machine that should join, within 15 minutes:');
      say(`  terminalmcp join ${settings.publicUrl ?? store.localUrl} ${code}`);
      if (!settings.publicUrl) say('That address only works on this computer. For the others, give the hub a public one: "terminalmcp hub setup".');
      return 0;
    },
    machines: () => {
      const { machines } = store.state();
      if (!machines.length) say('None yet. "terminalmcp hub invite" makes a code for one.');
      for (const m of machines) say(`${m.name}  ${m.platform || 'unknown system'}  joined ${new Date(m.createdAt).toISOString().slice(0, 10)}  last seen ${m.lastSeenAt ? new Date(m.lastSeenAt).toLocaleString() : 'never'}`);
      return 0;
    },
    remove: () => {
      const gone = store.removeMachine(args._[1] ?? '');
      if (!gone) throw new Error('Which one? terminalmcp hub remove <name>, with a name from "terminalmcp hub machines".');
      say(`${gone.name} is out. The hub cannot use it any more, and its token is worthless.`);
      return 0;
    },
  };
}

/** The same as the tool and the panel, for whoever sits at this machine. */
async function undo(history, args) {
  const say = (line = '') => process.stdout.write(`${line}\n`);
  const [, first, second] = args._;
  // A flag takes the word after it: "undo --force <id>".
  const force = args.force !== undefined;
  const id = typeof args.force === 'string' ? args.force : first;
  const line = (c) => `${c.id}  ${new Date(c.at).toLocaleString()}  ${visible(c.client)}${c.user === 'local' ? '' : ` (${visible(c.user)})`}  ` +
    `${c.reverts.length ? `undo of ${c.reverts.join(', ')}` : `${c.tool}, ${c.did}`}\n${c.paths.map((p) => `    ${visible(p)}`).join('\n')}${c.files > c.paths.length ? `\n    … ${c.files} in all` : ''}` +
    `${c.undone ? `\n    undone by ${c.undone}` : ''}${c.complete ? '' : '\n    interrupted'}`;

  if (id === 'clear') {
    const { bytes } = history.usage();
    const n = history.clear();
    say(`Deleted the copies of ${n} change(s), about ${Math.round(bytes / 1048576)} MB. They cannot be undone any more.`);
    return 0;
  }
  if (id === 'diff') {
    const change = history.get(second);
    if (!change) throw new Error('Which one? terminalmcp undo diff <id>, with an id from "terminalmcp undo".');
    say(await history.describe(change));
    return 0;
  }
  const since = one(args.since, 'since');
  if (id === undefined && since === undefined) {
    const all = history.list();
    if (!all.length) say(`Nothing. What clients do to files with the file tools is kept for ${history.days} day(s); what commands do is not.`);
    for (const c of all.slice(0, 30).reverse()) say(line(c));
    if (all.length > 30) say(`and ${all.length - 30} older`);
    return 0;
  }
  const plan = since === undefined ? [id] : history.since(since)?.map((c) => c.id);
  if (!plan) throw new Error(`There is no change ${since}.`);
  if (!plan.length) { say('There is nothing to undo.'); return 0; }
  try {
    const out = await history.revert(plan, { force, meta: { user: 'local', owner: 'local', client: 'command line' } });
    say(`Undone: ${out.undone.join(', ')}. To take that back: terminalmcp undo ${out.id}`);
    for (const path of out.left) say(`Left as it is: ${visible(path)}`);
    for (const note of out.notes) say(`Not kept: ${note}`);
    return 0;
  } catch (err) {
    if (err.done?.length) say(`Undone before that: ${err.done.join(', ')} (as ${err.by}).`);
    throw err.problems ? new Error(`${err.message}\nNothing of it was touched. See "terminalmcp undo diff ${err.change}"; --force undoes it anyway, and keeps what is there now.`) : err;
  }
}

async function join_(store, args) {
  const [, url, code] = args._;
  if (!url || !code) throw new Error('terminalmcp join <address of the hub> <code>. The code comes from "terminalmcp hub invite", or from the panel of the hub.');
  const levels = args.levels === undefined ? LEVELS : parseLevels(listOf(args.levels, 'levels'));
  const everything = levels.includes('shell') || levels.includes('desktop');
  if (args.folder !== undefined && everything) {
    throw new Error('--folder limits nothing for a hub that has "shell" or "desktop": with those it reaches every file anyway. Add --levels read, or --levels files.');
  }
  const link = await joinHub({
    home: store.home, url, code, name: one(args.name, 'name'), levels, folders: listOf(args.folder, 'folder').map((f) => checkFolder(f, store.home)),
  });
  process.stdout.write([
    `Joined ${link.url} as "${link.name}".`,
    `Whoever the hub lets in may use this machine with at most: ${link.levels.join(', ')}.`,
    everything
      ? 'So the hub is as good as an account on this computer. "leave", and join with --levels read or files, to give it less.'
      : `It sees ${link.folders.length ? link.folders.join(', ') : 'the folder the agent is started in'}, and nothing else.`,
    '',
    'Stay connected:',
    `  ${commandHint()} agent`,
    'or from every login:',
    `  ${commandHint()} service install --agent`,
    '',
  ].join('\n'));
  return 0;
}

async function leave(store) {
  const was = await leaveHub(store.home);
  if (!was) process.stdout.write('This machine had not joined a hub.\n');
  else {
    process.stdout.write(`Left ${was.url}.\n`);
    if (!was.told) process.stdout.write(`The hub could not be told. It has no way in any more; to clear the entry there: terminalmcp hub remove ${was.name}\n`);
  }
  return 0;
}

/** What to type to run this program again. */
function commandHint() {
  return process.argv[1]?.endsWith('.js') ? `node ${process.argv[1]}` : 'terminalmcp';
}

/**
 * Open the panel of the server that is running. When none is, there is still
 * something to set up, so a panel without a server is started for that.
 */
async function openPanel(store, args, view = '', history = null) {
  let [info] = await runningServers(store.home);
  let alone = false;
  if (!info) {
    ({ info } = await startPanel({ store, history, port: args.panel_port === undefined ? PANEL_PORT : Number(args.panel_port) }));
    alone = true;
    // An interrupted program does not run its exit handlers.
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
  }
  const url = panelUrl(store, info, view);
  process.stdout.write(`${url}\n\nThis link works once, for two minutes, on this machine only. If no page opens, paste it into a browser.\n`);
  if (process.env.SSH_CONNECTION) {
    process.stdout.write(`From another one:  ssh -L ${info.panelPort}:127.0.0.1:${info.panelPort} <this machine>  and then open it there.\n`);
  }
  if (!args.no_open && !process.env.SSH_CONNECTION) openBrowser(url, store.home);
  if (alone) process.stdout.write(`\n${store.hub ? 'The hub is not running' : 'No server is running over HTTP'}, so this only has the settings. Ctrl+C closes it.\n`);
  return 0;
}

/**
 * By way of a file. The address of the panel is as good as a key for the next
 * two minutes, and what a program is started with can be read by every account
 * of this machine.
 */
function openBrowser(address, home) {
  const url = join(home, 'run', 'open.html');
  try {
    rmSync(url, { force: true });
    writeFileSync(url, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${address.replaceAll('&', '&amp;')}"><title>TerminalMCP</title>`, { mode: 0o600 });
  } catch {
    return;
  }
  const [cmd, args] = process.platform === 'win32'
    ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  // No browser to open: the address is on the screen.
  child.on('error', () => {});
  child.unref();
}

/**
 * Open the tunnel and say, loudly, what has just become reachable.
 *
 * The server is already serving by this point: a tunnel that cannot be opened
 * is a reason to say so, not a reason to take the server down with it.
 */
async function openTunnel(cfg, settings, onOpen) {
  const { host, port, path, ssePath } = cfg.http;
  const named = settings?.tunnel?.mode === 'named';
  log(named ? `opening the Cloudflare tunnel of ${settings.publicUrl}...` : 'opening a Cloudflare quick tunnel...');

  let tunnel;
  try {
    const token = named ? resolveSecret(settings.tunnel.token) : null;
    if (named && !token) throw new Error('the tunnel token is not set; run "terminalmcp setup"');
    tunnel = await startTunnel({
      token,
      publicUrl: settings?.publicUrl,
      port,
      host,
      bin: cfg.http.cloudflaredPath,
      // cloudflared's own log is noisy and goes nowhere by default; keep the
      // lines that matter so a failure after startup is not invisible.
      onLog: (text) => {
        for (const line of text.split(/\r?\n/)) {
          if (/ERR|failed|unable|retrying/i.test(line) && line.trim()) {
            log(`cloudflared: ${line.replace(/^\S+\s+(INF|WRN|ERR)\s+/, '').trim()}`);
          }
        }
      },
    });
  } catch (err) {
    process.stderr.write(
      `\n[terminalmcp] the tunnel could not be opened: ${err.message}\n` +
      `[terminalmcp] the server is still listening on http://${host}:${port}${path}\n\n`,
    );
    onOpen(null);
    return;
  }

  // Its address is ours too, now that we know it.
  onOpen(tunnel.url);

  const stop = () => tunnel.stop();
  process.on('exit', stop);
  // The HTTP transport installs its own signal handlers and shuts down
  // gracefully, and it registered them first, so it runs first. These exist so
  // that a tunnel can never be the reason a signal is ignored: the timer is a
  // fallback, unref'd so it cannot hold the process open when the graceful
  // path gets there on its own.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      stop();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
  // A tunnel to a server that has stopped serving is worse than no tunnel.
  tunnel.proc.on('exit', () => {
    onOpen(null);
    log('cloudflared exited; the public URL is dead');
  });

  process.stderr.write(
    [
      '',
      '  ============================================================',
      `   PUBLIC URL   ${tunnel.url}${path}`,
      `   legacy SSE   ${tunnel.url}${ssePath}`,
      `   health       ${tunnel.url}/health`,
      '  ------------------------------------------------------------',
      '   claude mcp add --transport http terminal ' + `${tunnel.url}${path}`,
      '  ------------------------------------------------------------',
      ...(settings
        ? [
          '   A login or an access key is required ("terminalmcp key list").',
          ...(named ? [] : [
            '   This address is new at every start, so signing in with GitHub or',
            '   Ervisio does not work on it: use an access key.',
          ]),
        ]
        : [
          '   ANYONE WITH THIS URL HAS A SHELL ON THIS MACHINE.',
          '   There is no authentication. The hostname is random, but random',
          '   is not secret: it travels wherever you paste it. Close this',
          '   window when you are done — the URL dies with it, and the next',
          '   run gets a different one.',
          '   "terminalmcp setup" puts a login or a key in front of it.',
        ]),
      '  ============================================================',
      '',
    ].join('\n'),
  );
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err.stack || err.message}\n`);
  process.exit(1);
});

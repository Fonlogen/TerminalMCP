// Who may call what.
//
// Four levels, each of which a person or a client may or may not have:
//
//   read     look at files in the granted folders
//   files    change files in the granted folders
//   shell    run commands — and so, everything the user account can do
//   desktop  drive the screen, the mouse, the keyboard and a browser
//
// `shell` contains `files` contains `read`. `desktop` stands apart, but be
// honest about it: whoever can type on the real desktop can open a terminal,
// so it is worth as much as `shell`. The two lower levels are the only real
// boundary, which is why everything below is default-deny: a tool or an action
// this file has never heard of needs `shell`, plugins included.

import { basename } from 'node:path';
import { PolicyError, isInside, overlaps, realPathOf } from './guards.js';

export const LEVELS = ['read', 'files', 'shell', 'desktop'];

export const LEVEL_LABELS = {
  read: 'read files in the granted folders',
  files: 'change files in the granted folders',
  shell: 'run any command on this machine',
  desktop: 'control the screen, mouse, keyboard and browser',
};

/** The same for a hub, where it is not this machine that is meant. */
export const labelOf = (level, hub = false) => (hub ? LEVEL_LABELS[level].replace(' on this machine', '') : LEVEL_LABELS[level]);

const IMPLIES = { shell: ['files', 'read'], files: ['read'], desktop: [], read: [] };

/** Tools with one level whatever the arguments. */
const TOOL_LEVEL = {
  file_read: 'read',
  fs_list: 'read',
  search_files: 'read',
  shell_info: 'read',
  project_info: 'read',
  code: 'read',
  encode: 'read',
  watch: 'read',
  // The steps are checked one by one, as they run.
  tool_bulk: 'read',

  file_write: 'files',
  file_edit: 'files',

  browser: 'desktop',
  screen: 'desktop',
  input: 'desktop',
  input_bulk: 'desktop',
};

const each = (level, actions) => Object.fromEntries(actions.map((a) => [a, level]));

/** Tools whose level depends on `action`. Anything unlisted needs `shell`. */
const ACTION_LEVEL = {
  vars: { ...each('read', ['set', 'get', 'list', 'delete', 'append', 'incr', 'load']), save: 'files' },
  // config_get reads the global git config, which is outside any folder.
  git: each('read', [
    'status', 'log', 'diff', 'show', 'blame', 'branches', 'tags', 'remotes', 'stash_list', 'file_history', 'current', 'root',
  ]),
  // symlink is missing on purpose: a link is how one folder reaches another.
  fs_op: {
    ...each('read', ['stat', 'readlink', 'hash', 'disk_usage', 'tree']),
    ...each('files', ['copy', 'move', 'delete', 'mkdir', 'touch', 'chmod']),
  },
  archive: { list: 'read', ...each('files', ['create', 'extract', 'gzip', 'gunzip']) },
  undo: { ...each('read', ['list', 'diff']), revert: 'files' },
  json_tool: { ...each('read', ['get', 'keys', 'validate']), ...each('files', ['set', 'delete', 'merge', 'format']) },
  diff: { ...each('read', ['files', 'text']), apply: 'files' },
  // Everything else here starts the package manager, which runs scripts.
  pkg: each('read', ['detect', 'scripts']),
  // Not `env` (keys and tokens), nor what identifies the account or network.
  sys_info: each('read', ['overview', 'cpu', 'memory', 'disk', 'uptime']),
};

const DEFAULT_ACTION = { pkg: 'detect', sys_info: 'overview', undo: 'list' };

/** Known levels only, without duplicates, in a stable order. */
export function normaliseLevels(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/);
  const wanted = new Set(list.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  return LEVELS.filter((l) => wanted.has(l));
}

/** Like normaliseLevels, but a word it does not know is an error. */
export function parseLevels(input) {
  const list = (Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/)).filter(Boolean);
  const bad = list.filter((s) => !LEVELS.includes(String(s).toLowerCase()));
  if (bad.length) throw new Error(`Unknown permission: ${bad.join(', ')}. Use: ${LEVELS.join(', ')}.`);
  return normaliseLevels(list);
}

/** The levels plus everything they contain. */
export function expandLevels(levels) {
  const out = new Set();
  for (const l of normaliseLevels(levels)) {
    out.add(l);
    for (const i of IMPLIES[l]) out.add(i);
  }
  return LEVELS.filter((l) => out.has(l));
}

/** What both sides allow. */
export function intersectLevels(a, b) {
  const right = new Set(expandLevels(b));
  return expandLevels(a).filter((l) => right.has(l));
}

// Which machines of a hub: a list of names, or ["*"] for all of them, also the
// ones that join later. Means nothing on a server that is not a hub.
const ALL_MACHINES = ['*'];

export function normaliseMachines(list) {
  if (list === undefined || list === null) return ALL_MACHINES;
  const names = [list].flat().map((n) => String(n).trim().toLowerCase()).filter(Boolean);
  return names.includes('*') || names.includes('all') ? ALL_MACHINES : [...new Set(names)];
}

export const mayUse = (machines, name) => {
  const list = normaliseMachines(machines);
  return list.includes('*') || list.includes(String(name).toLowerCase());
};

export function intersectMachines(a, b) {
  const [x, y] = [normaliseMachines(a), normaliseMachines(b)];
  if (x.includes('*')) return y;
  return y.includes('*') ? x : x.filter((n) => y.includes(n));
}

/**
 * What several rules allow on one machine. Each of them gives what it gives
 * where it gives it: "read on prod" and "shell on sandbox" together are not a
 * shell on prod.
 */
export function levelsOn(rights, machine) {
  return expandLevels(rights.filter((r) => mayUse(r.machines, machine)).flatMap((r) => r.levels));
}

/** What is left of somebody's rules for one key or login. */
export function limitRights(rules, { levels, machines }) {
  return rules
    .map((r) => ({ levels: intersectLevels(levels, r.levels), machines: intersectMachines(machines, r.machines) }))
    .filter((r) => r.levels.length && r.machines.length);
}

/** The level a call needs. */
export function requiredLevel(tool, args = {}) {
  if (Object.hasOwn(TOOL_LEVEL, tool)) return TOOL_LEVEL[tool];
  if (tool === 'search_text') return typeof args?.replace === 'string' ? 'files' : 'read';
  if (Object.hasOwn(ACTION_LEVEL, tool)) {
    const action = args?.action ?? DEFAULT_ACTION[tool];
    const table = ACTION_LEVEL[tool];
    return typeof action === 'string' && Object.hasOwn(table, action) ? table[action] : 'shell';
  }
  return 'shell';
}

/** Throw unless `levels` covers this call. */
export function assertAllowed(levels, tool, args) {
  const need = requiredLevel(tool, args);
  if (expandLevels(levels).includes(need)) return;
  const what = typeof args?.action === 'string' ? `${tool} "${args.action}"` : tool;
  throw new PolicyError(
    `${what} needs the "${need}" permission (${LEVEL_LABELS[need]}), and this account has: ` +
    `${normaliseLevels(levels).join(', ') || 'none'}. This is a setting of the owner, not an error to work around.`,
  );
}

/**
 * The tool list for these levels: tools that could never succeed are left out,
 * and an `action` enum keeps only the actions that could. The model does not
 * plan around what it cannot see.
 */
export function filterTools(tools, levels) {
  const have = new Set(expandLevels(levels));
  if (have.size === LEVELS.length) return tools;
  const out = [];
  for (const tool of tools) {
    const table = Object.hasOwn(ACTION_LEVEL, tool.name) ? ACTION_LEVEL[tool.name] : null;
    if (!table) {
      if (have.has(requiredLevel(tool.name))) out.push(tool);
      continue;
    }
    const action = tool.inputSchema?.properties?.action;
    const kept = (action?.enum ?? []).filter((a) => have.has(table[a] ?? 'shell'));
    if (!kept.length) continue;
    if (kept.length === action.enum.length) { out.push(tool); continue; }
    out.push({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, action: { ...action, enum: kept } },
      },
    });
  }
  return out;
}

/**
 * Files that turn "may edit files" into "may run commands": git runs programs
 * named in .git (hooks, fsmonitor), and this server loads code named in its
 * own config. The odd shapes are Windows spelling ".git" in other ways.
 */
const CONTROL_FILES = [
  /(^|[\\/])\.git[\s.]*(:[^\\/]*)?([\\/]|$)/i,
  /(^|[\\/])git~\d+([\\/]|$)/i,
  // Characters HFS+ ignores in a name, so that ".g<zwnj>it" is ".git".
  /[\u200c-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/,
  /(^|[\\/])\.?terminalmcp(\.config)?\.json[\s.]*(:[^\\/]*)?$/i,
];

/**
 * The real paths of the folders that can be granted at all. One that contains
 * a private folder (where the credentials are kept) is not among them: a
 * search through it would walk right into them.
 */
export function grantableFolders(folders, privateDirs = []) {
  return folders.map((f) => realPathOf(f)).filter((real) => !privateDirs.some((d) => overlaps(real, d)));
}

/**
 * The configuration a caller without `shell` runs under: only the granted
 * folders, no environment, and no way to edit the files above. `writable` is
 * for somebody who may look at more folders than they may change.
 */
export function restrictConfig(cfg, { folders = [], writable = null, privateDirs = [] } = {}) {
  const limits = (cfg.allowedRoots ?? []).map((r) => realPathOf(r));
  const rootsOf = (list) => {
    const roots = [];
    for (const real of grantableFolders(list, privateDirs)) {
      // allowedRoots applies to everybody: a folder can only narrow it.
      if (!limits.length || limits.some((l) => isInside(l, real))) roots.push(real);
      else roots.push(...limits.filter((l) => isInside(real, l)));
    }
    return [...new Set(roots)];
  };
  const allowedRoots = rootsOf(folders);
  const inside = allowedRoots.some((r) => isInside(r, realPathOf(cfg.cwd)));
  return {
    ...cfg,
    restricted: true,
    allowedRoots,
    // Where it may also change something, when that is not everywhere it may look.
    writeRoots: writable ? rootsOf(writable) : null,
    cwd: inside || !allowedRoots.length ? cfg.cwd : allowedRoots[0],
    denyPaths: [...(cfg.denyPaths ?? []), ...CONTROL_FILES],
    // The path of the config file is nobody else's business.
    configPath: cfg.configPath ? basename(cfg.configPath) : null,
  };
}

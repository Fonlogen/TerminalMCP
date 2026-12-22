// Shell sessions: `cd`, variables and functions that are still there for the
// next command.
//
// What a session is made of, and why there is no process behind it, is in
// shellstate.js. Here is who has which, and the order of things: a session does
// one command at a time, and the owner is asked about a command with everything
// it is going to find there.
//
// They live in memory only. A name that is not known is an error and never a
// new session: a command that was written for one place and one set of variables
// must not run in another because the server has started again.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { PolicyError } from './policy.js';
import { checkpoint, isGone } from './running.js';
import { ensureScriptDir, resolveShell } from './shells.js';
import { KINDS_OF_STATE, chunksOf, partsOf } from './shellstate.js';
import { cmd, comparable, power, psFile, psPipe } from './shellstate-windows.js';

const IS_WIN = process.platform === 'win32';
const IDLE_MS = 24 * 60 * 60 * 1000;
/** What the state may come to, in bytes. It has to fit into the environment of a process, next to the variables in there already. */
const MAX_STATE = process.platform === 'darwin' ? 400 * 1024 : 1024 * 1024;
/** And one variable. Linux takes 128 KB. */
const MAX_VARIABLE = 100000;

const NAME = /^[A-Za-z_]\w*$/;
/** Shown and known without being asked for: they are of the shell itself. */
const PASSING = /^(PWD|OLDPWD|SHLVL|_)$/;
/** These decide where a command goes or what it finds, whether it is an exported one or not. */
const DECIDES = /^(PATH|PATHEXT|CDPATH|IFS|HOME|USERPROFILE|PS4)$/i;
/** And these only what something looks like. */
const LOOKS = /^(PS[1-3]|PROMPT|COLUMNS|LINES|TERM|COLORTERM|LANG|LC_\w+|VIRTUAL_ENV_PROMPT)$/i;
/** What makes a pattern mean something else. */
const PATTERNS = /glob|nomatch|brace|shwordsplit|cshnull|autocd|cdable/i;
/** Between the words of a line, when quotes do not count. */
const BETWEEN = /[\s;&|()<>{}$=,:[\]`]+/;

const size = (text) => Buffer.byteLength(text, 'utf8');
const sorted = (object) => Object.entries(object ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** Which of the ways to carry the state a shell has. */
function carrierOf(shell) {
  const name = programOf(shell);
  if (name === 'wsl') return null;
  if (/^(ba|da|a|k|mk|pdk|z|rba)?sh(-[\d.]+)?$|^busybox$/.test(name)) return 'unix';
  if (name === 'fish') return 'fish';
  if (/^(pwsh|powershell)(-preview)?$/.test(name)) return 'power';
  return name === 'cmd' ? 'cmd' : null;
}
const programOf = (shell) => shell.command.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');

/** The names of variables that a text makes something of, in whatever way: $X, ${X[@]}, ${=X}, $((X)), $env:X, @X, %X%, !X!. */
function namedIn(text) {
  const out = new Set();
  for (const [place] of String(text).matchAll(/\$\{[^}]*\}|\(\([^)]*\)\)|\$[^\s"';&|)]+|@\w+|%[^%\s]+%|![^!\s]+!/g)) for (const [name] of place.matchAll(/[A-Za-z_]\w*/g)) out.add(name);
  return out;
}

/** What $'…' stands for, as far as letters go. */
const spelled = (text) => text.replace(/\\(?:x([\da-f]{1,2})|u([\da-f]{1,4})|([0-7]{1,3}))/gi, (_, x, u, o) => String.fromCharCode(x || u ? parseInt(x ?? u, 16) : parseInt(o, 8)));

/** The words in a list as bash, zsh and ksh write it: ([0]="a b" [1]="c"). */
const wordsOf = (list) => list.slice(1, -1).replace(/(^|\s)\[[^\]]*\]=/g, '$1').replace(/["']/g, '').trim();

export class Session {
  constructor(cfg, { shell: spec, room = () => MAX_STATE }) {
    this.cfg = cfg;
    this.shell = resolveShell(spec ?? cfg.shell, cfg.shells);
    this.carrier = carrierOf(this.shell);
    if (!this.carrier) throw new Error(`A session needs bash, zsh, sh, fish, PowerShell or cmd; "${this.shell.name}" is none of these.`);
    this.spec = spec;
    this.room = room;
    // Easy to tell apart and to repeat, and not to be guessed.
    this.id = [...randomBytes(6)].map((b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
    // How things are. Never changed, only replaced: so whoever holds on to one
    // has a session as it was, and can see whether it still is.
    this.at = { cwd: cfg.cwd, state: null, bytes: 0 };
    this.madeAt = Date.now();
    this.usedAt = Date.now();
    this.waiting = 0;
    /** By how many longer runs it is in use, also between their commands. */
    this.held = 0;
    this.queue = Promise.resolve();
  }

  get cwd() { return this.at.cwd; }
  get state() { return this.at.state; }
  get busy() { return this.waiting > 0 || this.held > 0; }

  /** The same as it is now, for something that starts from it and goes its own way. */
  copy() { return Object.assign(Object.create(Session.prototype), this); }

  /** Do `work` when what this session is doing is done. */
  async within(work) {
    const before = this.queue;
    let done;
    this.queue = new Promise((r) => { done = r; });
    this.waiting++;
    try {
      let ready = false;
      before.then(() => { ready = true; });
      while (!ready) {
        await Promise.race([before, new Promise((r) => { setTimeout(r, 200); })]);
        checkpoint();
        if (isGone()) throw new PolicyError('The client has given up waiting. Nothing was run.');
      }
      this.usedAt = Date.now();
      return await work();
    } finally {
      this.waiting--;
      this.usedAt = Date.now();
      // Also when this one gave up in the queue: not before those ahead of it.
      before.then(done);
    }
  }

  /** Where a command would run: here, or in a folder seen from here. */
  folder(cwd) {
    const dir = resolve(this.cwd, cwd ?? '.');
    if (!existsSync(dir)) throw new Error(cwd ? `cwd does not exist: ${dir}` : `The folder of session ${this.id} is not there any more: ${dir}. Give "cwd" to go on somewhere else.`);
    if (!statSync(dir).isDirectory()) throw new Error(`cwd is not a directory: ${dir}`);
    return dir;
  }

  // ------------------------------------------------- what the owner has to know

  /** Stands for everything there is in it. The same when nothing has changed. */
  digest() {
    const { at } = this;
    if (!at.digest) {
      const s = at.state;
      at.digest = createHash('sha256').update(JSON.stringify([this.shell.command, at.cwd, s && [
        s.before, sorted(s.variables), sorted(s.env), sorted(s.functions), sorted(s.aliases), sorted(s.endings), s.aliasText, [...s.exported ?? []].sort(), [...s.declared ?? []].sort(), s.settings, s.options, comparable(s.script), [...s.exportedFunctions ?? []].sort(),
      ], sorted(at.odd)])).digest('hex');
    }
    return at.digest;
  }

  /** The variables as a program gets them from here. */
  _handed() { return { ...process.env, ...this.cfg.env }; }

  /** And as they are in a shell that has just started, with what the files of the user have added. */
  _usual() { return this.at.base?.variables ?? this._handed(); }

  /** The functions and aliases that `text` can come to call, with those they call in turn: { name: { body, isAlias } }. */
  definedIn(text) {
    const out = {};
    if (!this.state) return out;
    const { functions = {}, aliases = {}, endings = {}, variables = {} } = this.state;
    // With `set -x`, the shell runs what is in there in front of every line.
    if (/\$\(|`/.test(variables.PS4 ?? '') && variables.PS4 !== this._usual().PS4) out.PS4 = { body: `: "${variables.PS4}"`, isAlias: false };
    const anyCase = this.carrier === 'power' || this.carrier === 'cmd';
    const same = (t) => (anyCase ? t.toLowerCase() : t);
    const all = new Map();
    const { base } = this.at;
    // What a shell has from its own files is there without a session as well.
    const isNew = (kind) => ([n, body]) => base?.[kind]?.[n] !== body;
    for (const [n, body] of Object.entries(functions).filter(isNew('functions'))) all.set(same(n), { name: n, body, isAlias: false });
    for (const [n, body] of Object.entries(aliases).filter(isNew('aliases'))) all.set(same(n), { name: n, body: all.has(same(n)) ? `${body}\n${all.get(same(n)).body}` : body, isAlias: true });
    // In zsh, `x.log` can be a command as well.
    for (const [n, body] of Object.entries(endings).filter(isNew('endings'))) all.set(`.${n}`, { name: `.${n}`, body, isAlias: true, anywhere: true });
    if (!all.size) return out;
    const anywhere = [...all].filter(([n, d]) => d.anywhere || BETWEEN.test(n)).map(([n]) => n);
    // `cl'ea'n` and `\clean` are clean.
    const bare = (t) => same(String(t).replace(/\\\r?\n/g, '').replace(/\$'((?:\\[\s\S]|[^'\\])*)'/g, (_, c) => spelled(c)).replace(/\$(?=['"])/g, '').replace(anyCase ? /[`'"^]/g : /[\\'"]/g, ''));
    const queue = [text, this._byThemselves(bare(text))];
    const filled = new Set();
    while (queue.length) {
      const next = queue.pop();
      // `$EDITOR x` calls what that says.
      for (const n of namedIn(next)) if (!filled.has(n) && Object.hasOwn(variables, n)) { filled.add(n); queue.push(variables[n]); }
      const t = bare(next);
      for (const n of [...new Set(t.split(BETWEEN)), ...anywhere.filter((a) => t.includes(a))]) {
        const d = all.get(n);
        if (!d) continue;
        all.delete(n);
        out[d.name] = { body: d.body, isAlias: d.isAlias };
        queue.push(d.body);
      }
    }
    return out;
  }

  /** The functions that nobody has to call. */
  _byThemselves(text) {
    const { functions = {}, variables = {}, options = [] } = this.state;
    const goes = /(^|[^\w-])(cd|chdir|pushd|popd)([^\w-]|$)/.test(text) || options.some((o) => /autocd/.test(o));
    return [
      ...Object.keys(functions).filter((n) => /^(TRAP[A-Z]+\d*|zshexit|command_not_found_handler?|fish_command_not_found)$/.test(n) || (goes && n === 'chpwd')),
      ...Object.entries(functions).filter(([, body]) => /^function[^\n]*\s(--on-|-[evsj]\s)/m.test(body) && this.carrier === 'fish').map(([n]) => n),
      variables.zshexit_functions, goes && variables.chpwd_functions,
    ].filter(Boolean).join(' ');
  }

  /**
   * What makes a command here another one than it would be elsewhere:
   *   vars      [[name, value]], null for one that is not set any more
   *   values    of those, the ones that `text` names
   *   defined   the functions and aliases it can come to call
   *   options   as they would be written
   *   isPlain   whether there is nothing of all that
   */
  about(text) {
    const none = { vars: [], values: {}, defined: {}, options: [], isPlain: true };
    const { state } = this;
    if (!state) return none;
    const defined = this.definedIn(text);
    const all = [text, ...Object.values(defined).map((d) => d.body)].join('\n');
    const anyCase = this.carrier === 'power' || this.carrier === 'cmd';
    const same = (n) => (anyCase ? n.toLowerCase() : n);
    const named = new Set([...namedIn(all)].map(same));
    const usual = { ...(this.carrier === 'unix' ? { IFS: ' \t\n', PS4: programOf(this.shell) === 'zsh' ? '+%N:%i> ' : '+ ' } : {}), ...this._usual() };
    const handed = new Set(state.env ? Object.keys(state.env) : state.exported);
    const vars = [];
    const values = {};
    for (const [name, value] of sorted(state.variables)) {
      const n = name.replace(/^env:/, '');
      if (PASSING.test(n) || value === usual[n]) continue;
      const isNamed = named.has(same(n));
      if (!isNamed && (LOOKS.test(n) || (!(handed.has(n) && (n !== name || !Object.hasOwn(state.variables, `env:${n}`))) && !DECIDES.test(n)))) continue;
      // All of a list, and not only what comes first in it.
      const list = /^(?:declare|typeset|set|local|export)\b[^=]*?(?:=|\s)(\(.*\))$/s.exec(state.declarations?.[n] ?? '')?.[1];
      vars.push([name, list ?? value]);
      if (isNamed) values[n] = list ? wordsOf(list) : value;
    }
    const has = new Set(Object.keys(state.variables).map((n) => same(n.replace(/^env:/, ''))));
    for (const n of Object.keys(usual)) if (NAME.test(n) && !PASSING.test(n) && !has.has(same(n)) && (named.has(same(n)) || DECIDES.test(n))) vars.push([n, null]);
    if (state.before && /(^|[\s;&|(])(cd|pushd|chdir)\s+(-|\+)|~[-+\d]|OLDPWD|\b(popd|dirs)\b/.test(all)) vars.push(['OLDPWD', state.before], ...(state.settings ?? []).filter((l) => l.includes('pushd')).map((l) => ['next folder', l.replace(/^builtin pushd -n -- | >\/dev\/null$/g, '')]));
    const { base } = this.at;
    const options = [...(state.settings ?? []), ...(state.options ?? [])].filter((o) => !base?.settings.includes(o) && !base?.options.includes(o)).map((o) => o.replace(/^builtin /, ''))
      .filter((o) => PATTERNS.test(o) && !/^(shopt -u|set \+o|set -o braceexpand)|glob(asciiranges|skipdots)$/.test(o));
    return { vars, values, defined, options, isPlain: !Object.keys(defined).length && !options.length && !vars.length };
  }

  // --------------------------------------------------------------- running in it

  /**
   * Everything it takes to start a command here: { file, args, cwd, env, pipe,
   * finish, cleanup }. With `pipe`, what comes out of the fourth stream is for
   * finish(), which takes the new state over and returns what there is to say
   * about that, if anything.
   */
  async prepare(command, { cwd, env = {}, login } = {}) {
    const dir = this.folder(cwd);
    // Going somewhere else is a `cd`.
    const was = this.state;
    const state = was && (dir === was.cwd ? was : { ...was, cwd: dir, before: was.cwd });
    const usual = this._handed();
    // No shell has a name for these, and some lose them.
    // (Functions that bash has handed over are in the state, or have been unset.)
    const odd = Object.fromEntries(Object.entries({ ...usual, ...this.at.odd, ...env }).filter(([n]) => !NAME.test(n) && !(state?.kind === 'bash' && n.startsWith('BASH_FUNC_') && !Object.hasOwn(env, n))));
    // The variables it had, and not those of the server: one may have been unset.
    const has = !state ? { ...usual, ...env } : { ...(state.env ?? {
      ...odd,
      ...Object.fromEntries(state.exported.filter((n) => Object.hasOwn(state.variables, n)).map((n) => [n, state.variables[n]])),
      PWD: dir, ...(state.before ? { OLDPWD: state.before } : {}), ...(usual.SHLVL ? { SHLVL: usual.SHLVL } : {}),
    }), ...env };
    // One that is too large for the system is still in the state itself.
    const large = state ? Object.fromEntries(Object.entries(has).filter(([, v]) => size(String(v)) > MAX_VARIABLE)) : {};
    const base = Object.fromEntries(Object.entries(has).filter(([n]) => !Object.hasOwn(large, n)));
    const files = [];
    const scratch = async (end, text) => {
      const path = join(await ensureScriptDir(), `session-${randomBytes(6).toString('hex')}${end}`);
      files.push(path);
      if (text !== undefined) writeFileSync(path, text, { mode: 0o600 });
      return path;
    };
    const cleanup = () => { for (const f of files) rmSync(f, { force: true }); };

    if (this.carrier === 'cmd') {
      const out = await scratch('.out');
      files.push(`${out}.env`, `${out}.cwd`);
      const script = await scratch('.cmd', cmd.wrap(await scratch('.cmd', `@echo off\r\n${command}\r\n`), out));
      const back = () => {
        try { return cmd.read(readFileSync(`${out}.env`, 'utf16le'), readFileSync(`${out}.cwd`, 'utf16le')); } catch { return null; }
      };
      return { file: this.shell.command, args: this.shell.scriptArgs(script), cwd: dir, env: base, pipe: false, finish: () => this._take(back()), cleanup };
    }

    const name = programOf(this.shell);
    const kind = this.carrier === 'power' ? power : KINDS_OF_STATE[this.carrier];
    const chunks = chunksOf(kind.before(state, command, this.carrier === 'power' ? large : env, { name }));
    const names = Object.keys(chunks);
    const out = IS_WIN ? await scratch('.out') : null;
    let args;
    if (this.carrier === 'power') args = this.shell.scriptArgs(await scratch('.ps1', `\uFEFF${power.wrap(names, out ? psFile(out) : psPipe)}`));
    else {
      const flags = !state && (login ?? this.cfg.login) && this.shell.loginFlags ? this.shell.loginFlags : this.shell.argFlags;
      args = [
        // What ~/.zshenv sets is in there already, and may have been changed since.
        ...(state && name === 'zsh' ? ['-f'] : []),
        ...(this.shell.mode === 'script' ? ['-c'] : flags),
        `${out ? `exec 3>${KINDS_OF_STATE.unix.quote(out.replace(/\\/g, '/'))}\n__tmcp_file=1\n` : ''}${kind.wrap(names)}`,
      ];
    }
    return {
      file: this.shell.command,
      args,
      cwd: dir,
      env: { ...base, ...chunks },
      pipe: !out,
      finish: (data) => {
        let next = null;
        try {
          const parts = partsOf(out ? readFileSync(out, 'utf8') : data.toString('utf8'));
          next = parts && kind.read(parts);
        } catch { /* it has not got that far, or is not one of ours */ }
        return this._take(next, { kind, odd, name, env });
      },
      cleanup,
    };
  }

  /** The new state, or null for a command that has not left one. */
  _take(said, { kind = null, odd = {}, name = '', env = {} } = {}) {
    const { base: first, ...state } = said ?? {};
    if (!state.cwd) return 'the session is as it was before: the command ended the shell, or was ended, before it could say what had changed';
    const notes = [];
    if (state.lost?.length) notes.push(`could not be put back, and is gone from the session: ${state.lost.slice(0, 10).join(', ')}`);
    const spoilt = Object.entries(state.variables).filter(([n, v]) => (state.declarations?.[n] ?? v).includes('\uFFFD')).map(([n]) => n);
    if (spoilt.length && this.carrier === 'unix' && state.kind !== 'bash') notes.push(`not text in UTF-8, and not kept as it was: ${spoilt.slice(0, 10).join(', ')}`);
    const handed = Object.entries(state.env ?? Object.fromEntries((state.exported ?? []).map((n) => [n, state.variables[n] ?? '']))).filter(([, v]) => size(String(v)) <= MAX_VARIABLE);
    const bytes = handed.reduce((n, [k, v]) => n + k.length + size(String(v)) + 2, 0) + (kind ? size(kind.before(state, '', {}, { name })) : 0);
    // Unless the first call has had a say in it: what a variable can bring in at
    // the start goes from another ~/.zshenv to a function called git.
    const base = first && Object.keys(env).length ? null : first ?? this.at.base;
    if (bytes > Math.min(MAX_STATE, this.room() + this.at.bytes)) {
      // The rest stays as it was, but it is not in the old folder any more.
      this.at = { ...this.at, base, cwd: state.cwd, digest: null, state: this.state && { ...this.state, cwd: state.cwd, before: this.state.cwd } };
      return 'what the session consists of is too large to be kept; only the folder has been';
    }
    this.at = { cwd: state.cwd, state, bytes, odd, base };
    return notes.length ? notes.join('; ') : null;
  }
}

/** The sessions of one account. */
export class Sessions {
  constructor(cfg, { max = 20, room } = {}) {
    this.cfg = cfg;
    this.max = max;
    this.room = room;
    this.map = new Map();
  }

  _sweep() {
    for (const [id, s] of this.map) if (!s.busy && Date.now() - s.usedAt > IDLE_MS) this.map.delete(id);
  }

  /** One like a new one would be, or the one of that name; null when there is none. Nothing comes of it. */
  peek(name, { shell } = {}) {
    try { return name === 'new' ? new Session(this.cfg, { shell }) : this.map.get(name) ?? null; } catch { return null; }
  }

  has(id) { return this.map.has(id); }

  /** "new", or the name of one there is. */
  take(name, { shell } = {}) {
    this._sweep();
    if (name === 'new') {
      const session = new Session(this.cfg, { shell, room: this.room });
      // The one that nobody has used for the longest time makes room.
      if (this.map.size >= this.max) {
        const idle = [...this.map.values()].filter((s) => !s.busy).sort((a, b) => a.usedAt - b.usedAt)[0];
        if (!idle) throw new Error(`All ${this.max} shell sessions are busy.`);
        this.map.delete(idle.id);
      }
      this.map.set(session.id, session);
      return session;
    }
    const session = typeof name === 'string' ? this.map.get(name) : undefined;
    if (!session) {
      throw new Error(`There is no shell session ${JSON.stringify(name)}. session:"new" starts one and says what it is called. Sessions end with the server, after a day without use, or when there are too many; what was set in one that has ended has to be set again.`);
    }
    if (shell !== undefined && resolveShell(shell, this.cfg.shells).command !== session.shell.command) throw new Error(`Session ${name} is a ${session.shell.name}. For another shell, start another session.`);
    return session;
  }

  /** Forget one that nothing has been done in. */
  drop(session) { if (!session.state && !session.busy) this.map.delete(session.id); }

  end(id) { return this.map.delete(id); }

  bytes() { return [...this.map.values()].reduce((n, s) => n + s.at.bytes, 0); }

  list() {
    this._sweep();
    return [...this.map.values()].map((s) => ({ id: s.id, shell: s.shell.name, cwd: s.cwd, madeAt: s.madeAt, usedAt: s.usedAt, busy: s.busy })).sort((a, b) => b.usedAt - a.usedAt);
  }
}

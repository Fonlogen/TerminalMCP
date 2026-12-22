// Shell sessions: `cd`, variables and functions that are still there for the
// next command.
//
// What a session is made of, and why there is no process behind it, is in
// shellstate.js. Here is who has which, and the order of things: a session does
// one command at a time, and the owner is asked about a command with the folder
// and the variables it is going to find.
//
// They live in memory only. A name that is not known is an error and never a
// new session: a command that was written for one place and one set of variables
// must not run in another because the server has started again.

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { checkpoint } from './running.js';
import { ensureScriptDir, resolveShell } from './shells.js';
import { KINDS_OF_STATE, chunksOf, partsOf } from './shellstate.js';
import { cmd, power, psFile, psPipe } from './shellstate-windows.js';

const IS_WIN = process.platform === 'win32';
const IDLE_MS = 24 * 60 * 60 * 1000;
/** What the state may come to. It has to fit into the environment of a process. */
const MAX_STATE = 1024 * 1024;

/** Which of the ways to carry the state a shell has. */
function carrierOf(shell) {
  const name = shell.command.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');
  if (name === 'wsl') return null;
  if (/^(ba|da|a|k|mk|pdk|z|rba)?sh(-[\d.]+)?$|^busybox$/.test(name)) return 'unix';
  if (name === 'fish') return 'fish';
  if (/^(pwsh|powershell)(-preview)?$/.test(name)) return 'power';
  return name === 'cmd' ? 'cmd' : null;
}

/** Names that can be read off a line: $NAME, ${NAME…}, $env:NAME, %NAME%, !NAME!. */
const NAMED = /\$(?:env:)?([A-Za-z_]\w*)|\$\{(?:env:|[#!])?([A-Za-z_]\w*)|%([A-Za-z_]\w*)%|!([A-Za-z_]\w*)!/g;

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
    this.cwd = cfg.cwd;
    this.state = null;
    this.bytes = 0;
    this.madeAt = Date.now();
    this.usedAt = Date.now();
    this.waiting = 0;
    this.queue = Promise.resolve();
  }

  get busy() { return this.waiting > 0; }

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
    return dir;
  }

  /** What the owner has to know about a command here: the variables it names, as far as they are of this session. */
  namesIn(text) {
    const out = {};
    if (!this.state) return out;
    const usual = { ...process.env, ...this.cfg.env };
    // Also those that a function it calls makes use of.
    const all = [text, ...Object.values(this.definedIn(text)).map((d) => d.body)].join('\n');
    for (const m of all.matchAll(NAMED)) {
      const name = m[1] ?? m[2] ?? m[3] ?? m[4];
      const value = this.state.variables[name];
      if (value !== undefined && value !== usual[name]) out[name] = value;
    }
    return out;
  }

  /** And the functions and aliases it calls, with those they call in turn: { name: { body, isAlias } }. */
  definedIn(text) {
    const out = {};
    const { functions = {}, aliases = {} } = this.state ?? {};
    const look = (t, depth) => {
      for (const [word] of String(t).matchAll(/[^\s;&|()<>"'`{}]+/g)) {
        if (Object.hasOwn(out, word) || Object.keys(out).length >= 50 || depth > 10) continue;
        if (Object.hasOwn(aliases, word)) { out[word] = { body: aliases[word], isAlias: true }; look(aliases[word], depth + 1); } else if (Object.hasOwn(functions, word)) {
          out[word] = { body: functions[word], isAlias: false };
          look(functions[word], depth + 1);
        }
      }
    };
    look(text, 0);
    return out;
  }

  /**
   * Everything it takes to start a command here: { file, args, cwd, env, pipe,
   * finish, cleanup }. With `pipe`, what comes out of the fourth stream is for
   * finish(), which takes the new state over and returns what there is to say
   * about that, if anything.
   */
  async prepare(command, { cwd, env = {}, login } = {}) {
    const dir = this.folder(cwd);
    // Going somewhere else is a `cd`.
    const state = this.state && (dir === this.cwd ? this.state : { ...this.state, cwd: dir, before: this.cwd });
    const usual = { ...process.env, ...this.cfg.env };
    // The variables it had, and not those of the server: one may have been unset.
    const base = !state ? usual : state.env ?? {
      ...Object.fromEntries(state.exported.filter((n) => Object.hasOwn(state.variables, n)).map((n) => [n, state.variables[n]])),
      PWD: dir, ...(state.before ? { OLDPWD: state.before } : {}), ...(usual.SHLVL ? { SHLVL: usual.SHLVL } : {}),
    };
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
      return { file: this.shell.command, args: this.shell.scriptArgs(script), cwd: dir, env: { ...base, ...env }, pipe: false, finish: () => this._take(back()), cleanup };
    }

    const kind = this.carrier === 'power' ? power : KINDS_OF_STATE[this.carrier];
    const chunks = chunksOf(kind.before(state, command));
    const names = Object.keys(chunks);
    const out = IS_WIN ? await scratch('.out') : null;
    let args;
    if (this.carrier === 'power') args = this.shell.scriptArgs(await scratch('.ps1', `\uFEFF${power.wrap(names, out ? psFile(out) : psPipe)}`));
    else {
      const flags = !state && (login ?? this.cfg.login) && this.shell.loginFlags ? this.shell.loginFlags : this.shell.argFlags;
      args = [...(this.shell.mode === 'script' ? ['-c'] : flags), `${out ? `exec 3>${KINDS_OF_STATE.unix.quote(out.replace(/\\/g, '/'))}\n` : ''}${kind.wrap(names)}`];
    }
    return {
      file: this.shell.command,
      args,
      cwd: dir,
      env: { ...base, ...env, ...chunks },
      pipe: !out,
      finish: (data) => {
        let parts = null;
        try { parts = partsOf(out ? readFileSync(out, 'utf8') : data.toString('utf8')); } catch { /* it has not got that far */ }
        let next = null;
        try { next = parts && kind.read(parts); } catch { /* not one of ours */ }
        return this._take(next, parts?.reduce((n, p) => n + p.length, 0));
      },
      cleanup,
    };
  }

  _take(state, bytes = 0) {
    if (!state?.cwd) return `the session is as it was before: the command ended the shell, or was ended, before it could say what had changed`;
    this.cwd = state.cwd;
    if (bytes > Math.min(MAX_STATE, this.room() + this.bytes)) return 'what the session consists of is too large to be kept; only the folder has been';
    this.state = state;
    this.bytes = bytes;
    return null;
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

  /** "new", or the name of one there is. */
  take(name, { shell } = {}) {
    this._sweep();
    if (name === 'new') {
      // The one that nobody has used for the longest time makes room.
      if (this.map.size >= this.max) {
        const idle = [...this.map.values()].filter((s) => !s.busy).sort((a, b) => a.usedAt - b.usedAt)[0];
        if (!idle) throw new Error(`All ${this.max} shell sessions are busy.`);
        this.map.delete(idle.id);
      }
      const session = new Session(this.cfg, { shell, room: this.room });
      this.map.set(session.id, session);
      return session;
    }
    const session = typeof name === 'string' ? this.map.get(name) : undefined;
    if (!session) {
      throw new Error(`There is no shell session ${JSON.stringify(name)}. session:"new" starts one and says what it is called. Sessions end with the server, and after a day without use; what was set in one that has ended has to be set again.`);
    }
    if (shell !== undefined && resolveShell(shell, this.cfg.shells).command !== session.shell.command) throw new Error(`Session ${name} is a ${session.shell.name}. For another shell, start another session.`);
    return session;
  }

  /** Forget one that nothing has been done in. */
  drop(session) { if (!session.state && !session.busy) this.map.delete(session.id); }

  end(id) { return this.map.delete(id); }

  bytes() { return [...this.map.values()].reduce((n, s) => n + s.bytes, 0); }

  list() {
    this._sweep();
    return [...this.map.values()].map((s) => ({ id: s.id, shell: s.shell.name, cwd: s.cwd, madeAt: s.madeAt, usedAt: s.usedAt, busy: s.busy })).sort((a, b) => b.usedAt - a.usedAt);
  }
}

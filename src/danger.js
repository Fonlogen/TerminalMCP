// Which commands are worth asking about before they run.
//
// Not a list of forbidden words: a command is taken apart the way a shell does
// it — quotes, pipes, substitutions, `sudo env X=1 sh -c "…"` — and then it is
// looked at what each part would run. So `echo "rm -rf /"` is nothing, and
// `find . -name x | xargs rm` is something.
//
// This is there for mistakes, and for an agent that is too sure of itself. It
// is not a wall. A script it has written first, a program with a harmless name,
// a clever enough detour: none of that is seen here. What must not happen
// whatever is tried belongs in the permissions, and in an account of its own.

import { homedir, tmpdir } from 'node:os';
import { posix } from 'node:path';
import process from 'node:process';

/** What can be asked about. The last one always is. */
export const KINDS = {
  delete: 'Deleting files for good',
  admin: 'Administrator rights',
  git: 'Git: forced pushes, and what throws work away',
  data: 'Dropping or emptying databases and volumes',
  system: 'Services, users, disks, the firewall, shutting down',
  outward: 'Publishing, deploying, deleting things in the cloud',
  remote: 'Running what was just downloaded, or what cannot be seen',
  self: 'TerminalMCP itself: its settings, keys and approvals',
};

const MAX_LENGTH = 200000;
const MAX_DEPTH = 8;
/** How many programs one line may come to, with everything that is in it. */
const MAX_PROGRAMS = 20000;
/** Stands for what a substitution gives. */
const SOMETHING = '\uFFFC';

// ------------------------------------------------------------------ taking apart

/**
 * Split a command line into the simple commands in it.
 *
 * Returns [{ words, from, input }]: `words` are { text, hidden, subs } — hidden
 * when part of it is only known once it runs, subs being the substitutions in
 * it — `from` is the command whose output it reads, `input` what a here-document
 * gives it. The commands inside substitutions are in the list as well.
 */
export function takeApart(source, { windows = false } = {}) {
  const out = [];
  const text = String(source);
  let i = 0;
  let words = [];
  let word = null;
  let piped = null;
  let input = null;
  // Here-documents whose bodies begin after this line.
  let bodies = [];
  // PowerShell: `& $x` runs it, `$x` alone only shows it.
  let called = false;

  const letter = (c, hidden = false) => { word ??= { text: '', hidden: false, subs: [], quoted: false }; word.text += c; if (hidden) word.hidden = true; };
  const endWord = () => { if (word) words.push(word); word = null; };
  const endCommand = (pipe = false) => {
    endWord();
    const command = words.length || input !== null ? { words, from: piped, input, called } : null;
    called = false;
    if (command) {
      out.push(command);
      for (const b of bodies) if (b.command === null) b.command = command;
    }
    words = [];
    input = null;
    piped = pipe ? command : null;
  };
  /** The text up to the bracket that closes the one before `at`. */
  const inside = (at, open, close) => {
    let depth = 1;
    let quote = null;
    let k = at;
    for (; k < text.length; k++) {
      const c = text[k];
      if (c === '\\' && quote !== "'") { k++; continue; }
      if (quote) { if (c === quote) quote = null; continue; }
      if (c === "'" || c === '"') quote = c;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) break;
    }
    return [text.slice(at, k), k + 1];
  };
  /** `$…` and `…` from position i on. False when it is just a character. */
  const substitution = () => {
    const c = text[i];
    if (c === '$' && text[i + 1] === '(') {
      const [body, next] = inside(i + 2, '(', ')');
      letter(SOMETHING, true);
      word.subs.push(body);
      i = next;
      return true;
    }
    if (c === '$' && text[i + 1] === '{') {
      const [body, next] = inside(i + 2, '{', '}');
      letter(`\${${body}}`, true);
      i = next;
      return true;
    }
    if (c === '$') {
      const m = /^\$(?:[A-Za-z_][\w:]*|[0-9@*#?!$-])/.exec(text.slice(i, i + 200));
      if (!m) return false;
      letter(m[0], true);
      i += m[0].length;
      return true;
    }
    if (c === '`' && !windows) {
      const end = text.indexOf('`', i + 1);
      const body = text.slice(i + 1, end === -1 ? undefined : end);
      letter(SOMETHING, true);
      word.subs.push(body);
      i = end === -1 ? text.length : end + 1;
      return true;
    }
    return false;
  };

  while (i < text.length) {
    const c = text[i];
    if (c === "'" || (c === '$' && text[i + 1] === "'")) {
      const coded = c === '$';
      if (coded) i++;
      const end = text.indexOf("'", i + 1);
      const body = text.slice(i + 1, end === -1 ? undefined : end);
      // $'\x72m' is "rm".
      letter(coded ? body.replace(/\\x([0-9a-f]{1,2})|\\([0-7]{1,3})|\\(.)/gi, (_, x, o, other) => (other ? { n: '\n', t: '\t' }[other] ?? other : String.fromCharCode(parseInt(x ?? o, x ? 16 : 8)))) : body);
      word.quoted = true;
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (c === '"') {
      letter('');
      word.quoted = true;
      i++;
      while (i < text.length && text[i] !== '"') {
        if ((text[i] === '\\' && !windows) || (text[i] === '`' && windows)) { letter(text[i + 1] ?? ''); i += 2; continue; }
        if (!substitution()) letter(text[i++]);
      }
      i++;
      continue;
    }
    if (c === '\\' && !windows) {
      // A backslash before the end of a line joins the two.
      if (text[i + 1] === '\n') { i += 2; continue; }
      if (text[i + 1] === '\r' && text[i + 2] === '\n') { i += 3; continue; }
      if (text[i + 1] !== undefined) letter(text[i + 1]);
      i += 2;
      continue;
    }
    if (windows && (c === '^' || c === '`')) { if (text[i + 1] !== '\n' && text[i + 1] !== undefined) letter(text[i + 1]); i += 2; continue; }
    if ((c === '<' || c === '>') && text[i + 1] === '(') {
      const [body, next] = inside(i + 2, '(', ')');
      letter(SOMETHING, true);
      word.subs.push(body);
      word.fromCommand = true;
      i = next;
      continue;
    }
    if (substitution()) continue;
    if (c === '#' && !word) { while (i < text.length && text[i] !== '\n') i++; continue; }

    if (c === '<' && text[i + 1] === '<' && text[i + 2] === '<') {
      endWord();
      i += 3;
      words.push({ text: '<<<', op: true, subs: [] });
      continue;
    }
    if (c === '<' && text[i + 1] === '<') {
      const m = /^<<-?\s*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()]+))/.exec(text.slice(i, i + 300));
      if (m) {
        endWord();
        bodies.push({ mark: m[1] ?? m[2] ?? m[3], literal: m[3] === undefined || m[0].includes('\\'), command: null });
        input ??= '';
        i += m[0].length;
        continue;
      }
    }
    if (c === '>' || c === '<') {
      // The number of the stream is not an argument.
      if (word && /^\d$/.test(word.text) && !word.quoted) word = null; else endWord();
      const m = /^(?:>>|>&|>\||<&|<>|>|<)/.exec(text.slice(i, i + 3));
      i += m[0].length;
      words.push({ text: m[0], op: true, subs: [] });
      continue;
    }
    if (c === '&' && text[i + 1] === '>') { endWord(); i++; continue; }
    if (c === '\n') {
      endCommand();
      i++;
      for (const b of bodies) {
        let body = '';
        while (i < text.length) {
          const end = text.indexOf('\n', i);
          const line = text.slice(i, end === -1 ? undefined : end);
          i = end === -1 ? text.length : end + 1;
          if (line.trim() === b.mark) break;
          body += `${line}\n`;
        }
        if (b.command) b.command.input = (b.command.input ?? '') + body;
        // Unless its mark is quoted, what is substituted in it is run.
        if (!b.literal) for (const m of body.matchAll(/\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`/g)) out.push(...takeApart(m[1] ?? m[2], { windows }));
      }
      bodies = [];
      continue;
    }
    if (c === '|') { const or = text[i + 1] === '|'; endCommand(!or); i += or || text[i + 1] === '&' ? 2 : 1; continue; }
    if (c === '&' || c === ';') { const isCall = windows && c === '&' && !words.length && !word; endCommand(); called = isCall; i++; continue; }
    // PowerShell: a bracket after a word is a value, `iex (irm …)`, and what is
    // in braces is run.
    if (windows && c === '(' && (words.length || word)) {
      const [body, next] = inside(i + 1, '(', ')');
      letter(SOMETHING, true);
      word.subs.push(body);
      i = next;
      continue;
    }
    if (windows && (c === '{' || c === '}')) { endCommand(); i++; continue; }
    // A group is its own command; `f() {` is not one.
    if (c === '(' || c === ')') { endCommand(); i++; continue; }
    if (/\s/.test(c)) { endWord(); i++; continue; }
    // NAME=value in front of a command, whatever the quotes in the value.
    if (c === '=' && word && !word.hasEquals) {
      word.hasEquals = true;
      word.isVariable = !word.quoted && !word.hidden && /^[A-Za-z_]\w*\+?$/.test(word.text);
    }
    letter(c);
    i++;
  }
  endCommand();
  return out;
}

// --------------------------------------------------------------------- looking

const set = (s) => new Set(s.split(/\s+/));
const SHELLS = set('sh bash zsh dash ksh ash fish csh tcsh mksh pdksh yash rbash rzsh osh nu xonsh elvish ion');
const POWERSHELLS = set('powershell pwsh');
/** Programs that take a program, and the option that comes before it, alone or at the end of others: -c, -Bc. */
const PYTHON = /^-[a-zA-Z]*c$/;
const NODE = /^(-[a-zA-Z]*[ep]|--eval|--print)$/;
const INTERPRETERS = { python: PYTHON, py: PYTHON, node: NODE, nodejs: NODE, bun: NODE, deno: /^eval$/, perl: /^-[a-zA-Z0-9]*[eE]$/, ruby: /^-[a-zA-Z]*e$/, php: /^-[a-zA-Z]*r$/, osascript: /^-e$/, lua: /^-e$/ };
const isInterpreter = (name) => Object.hasOwn(INTERPRETERS, name) || /^python\d/.test(name);
const isOnTheWeb = (text) => /\b(DownloadString|DownloadFile|Net\.WebClient)\b/i.test(text);
const DOWNLOADERS = set('curl wget fetch aria2c http https iwr irm invoke-webrequest invoke-restmethod');
/** Variables that hold a program by custom: "$PYTHON" x.py. */
const USUAL = /^\$\{?(PYTHON|NODE|NPM|CC|CXX|MAKE|GO|JAVA|RUBY|PIP|PHP|EDITOR|PAGER|BROWSER)\d?(:-[\w/.-]+)?\}?$/;
const KEYWORDS = set('if then else elif do while until ! { } coproc');
/** Programs that run another one, and which of their options take a value. */
const WRAPPERS = {
  busybox: '', toybox: '', env: '-u --unset -C --chdir -S', nohup: '', nice: '-n --adjustment', ionice: '-c -n -p', setsid: '', stdbuf: '-i -o -e', time: '-f -o', command: '', builtin: '', exec: '-a',
  xargs: '-a -d -E -I -L -n -P -s --max-args --max-procs --delimiter --arg-file', parallel: '-j --jobs', watch: '-n --interval', caffeinate: '-t -w', unbuffer: '', strace: '-e -o -p -s', ltrace: '-e -o', proxychains: '-f', proxychains4: '-f',
  run0: '-u -g --user --group --unit --chdir', sudo: '-u -g -h -p -C -T -r -t -U -D -R --user --group --host --prompt --chdir', doas: '-u -C', pkexec: '--user', gsudo: '-u', chroot: '--userspec --groups', npx: '-p --package -c --call', bunx: '', pnpx: '', start: '', wsl: '-d -u --distribution --user --cd', call: '', chronic: '', ts: '',
};
const ADMIN = set('sudo doas pkexec gsudo su runas run0');

const nameOf = (word) => word.text.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '').replace(/^([a-z]+)-\d[\d.]*$/, '$1')
  // `npx tool@5`
  .replace(/^([\w.-]+)@[\w.^~-]+$/, '$1');
const has = (args, ...flags) => args.some((a) => flags.includes(a.text));
/** Whether a one-letter option is there, alone or among others: -r, -fr. */
const short = (args, letters) => args.some((a) => /^-[a-zA-Z]+$/.test(a.text) && [...letters].some((l) => a.text.slice(1).includes(l)));
const isPlain = (a) => !a.text.startsWith('-') || a.quoted || a.text === '-';
const plain = (args) => args.filter(isPlain);

/**
 * The ways to read `tool -x y verb …`: whether y belongs to -x is something only
 * the tool knows, and then the verb is what comes after it.
 */
function readings(args) {
  const out = [args];
  for (let rest = args; out.length < 6;) {
    const k = rest.findIndex(isPlain);
    if (k < 1 || rest[k - 1].text.includes('=')) break;
    rest = rest.slice(k + 1);
    if (!rest.length) break;
    out.push(rest);
  }
  return out;
}

// What a build makes again, and what nobody keeps.
const MADE_AGAIN = set('.cache node_modules dist build target __pycache__ .pytest_cache .mypy_cache .ruff_cache .next .nuxt .svelte-kit .turbo .parcel-cache coverage .nyc_output .gradle .tox htmlcov');
const SCRATCH_FILE = /^(?:\*|[\w.-]+)?\.(?:pyc|pyo|o|obj|tsbuildinfo|log|tmp|temp|swp|bak~|orig~)$/;

function isScratch(word) {
  if (word.hidden) return false;
  const p = posix.normalize(word.text.replace(/\\/g, '/').replace(/\/+$/, ''));
  if (p.split('/').includes('..')) return false;
  for (const t of new Set(['/tmp', '/var/tmp', '/private/tmp', tmpdir().replace(/\\/g, '/')])) if (p.startsWith(`${t}/`) && p.length > t.length + 1 && p !== `${t}/*`) return true;
  if (/^(\/|~|[a-zA-Z]:)/.test(p)) return false;
  const last = p.split('/').pop();
  return MADE_AGAIN.has(last) || SCRATCH_FILE.test(last);
}

/** Take the programs off that only run another one. */
function unwrap(words, found, windows = false) {
  let w = words;
  for (let guard = 0; guard < 30 && w.length; guard++) {
    if (w[0].isVariable) { w = w.slice(1); continue; }
    if (windows) {
      // cmd: `@del`, `if exist x del x`, `for %i in (…) do del %i`
      if (/^@./.test(w[0].text)) { w = [{ ...w[0], text: w[0].text.slice(1) }, ...w.slice(1)]; continue; }
      if (/^if$/i.test(w[0].text) && w.length > 1) {
        let k = 1;
        while (/^(\/i|not)$/i.test(w[k]?.text)) k++;
        if (/^(exist|defined|errorlevel)$/i.test(w[k]?.text)) k++;
        w = w.slice(k + 1);
        continue;
      }
      const then = /^for$/i.test(w[0].text) ? w.findIndex((x) => /^do$/i.test(x.text)) : -1;
      if (then !== -1) { w = w.slice(then + 1); continue; }
      // PowerShell: `$x = command`
      if (/^\$[\w:]+$/.test(w[0].text) && /^[+-]?=$/.test(w[1]?.text)) { w = w.slice(2); continue; }
      const set_ = /^\$[\w:]+[+-]?=(.+)$/s.exec(w[0].text);
      if (set_) { w = [{ ...w[0], text: set_[1], hidden: set_[1].includes('$') || set_[1].includes(SOMETHING) }, ...w.slice(1)]; continue; }
    }
    if (!w[0].quoted && w[0].text === 'function') { w = w.slice(2); continue; }
    if (!w[0].quoted && KEYWORDS.has(w[0].text)) { w = w.slice(1); continue; }
    const name = nameOf(w[0]);
    if (ADMIN.has(name)) found('admin', `runs as another user: ${name}`);
    if (!Object.hasOwn(WRAPPERS, name) || w[0].hidden) break;
    const valued = new Set(WRAPPERS[name].split(' '));
    let k = 1;
    while (k < w.length) {
      const t = w[k].text;
      if (t === '--') { k++; break; }
      if (name === 'env' && /^(-S|--split-string)$/.test(t) && w[k + 1]) return { rest: [], line: w.slice(k + 1).map((x) => x.text).join(' ') };
      // start "title" program
      if (name === 'start' && w[k].quoted && k === 1 && w.length > 2) { k++; continue; }
      if (/^-/.test(t)) { k += valued.has(t) ? 2 : 1; continue; }
      if ((name === 'env' || name === 'sudo') && /^\w+=/.test(t)) { k++; continue; }
      break;
    }
    if (k >= w.length) return { name, rest: [] };
    w = w.slice(k);
    // `watch "rm x"`: one word that is a line.
    if (/^(watch|parallel|chronic)$/.test(name) && /\s/.test(w[0].text)) return { rest: [], line: w[0].text };
    if (name === 'chroot') w = w.slice(1);
  }
  // `timeout 5 rm x`: a time comes first.
  if (w.length > 1 && nameOf(w[0]) === 'timeout') {
    let k = 1;
    while (k < w.length && w[k].text.startsWith('-')) k += /^(-k|-s|--signal|--kill-after)$/.test(w[k].text) ? 2 : 1;
    return unwrap(w.slice(k + 1), found, windows);
  }
  return { rest: w };
}

const FLUSH = /(^|[\s"'])flush(all|db)\b/im;
const RULES = {
  // ------------------------------------------------------------- deleting
  rm(args, found) {
    const targets = plain(args);
    if (targets.length && targets.every(isScratch)) return;
    found('delete', short(args, 'rR') || has(args, '--recursive') ? 'deletes folders and everything in them' : 'deletes files');
  },
  shred: (_, found) => found('delete', 'overwrites files so that they cannot be recovered'),
  dd(args, found) { if (args.some((a) => /^of=\/dev\/(?!null|zero|stdout|stderr|tty|fd)/.test(a.text))) found('system', 'writes straight to a disk'); },
  rsync(args, found) { if (args.some((a) => /^--(del$|delete|remove-source)/.test(a.text))) found('delete', 'deletes what the other side does not have'); },
  robocopy(args, found) { if (args.some((a) => /^\/(mir|purge|move)$/i.test(a.text))) found('delete', 'deletes what the other side does not have'); },
  rclone(args, found) { if (/^(sync|move|purge|delete|deletefile|rmdirs?|cleanup)$/.test(plain(args)[0]?.text)) found('delete', 'deletes files, possibly remote ones'); },
  find(args, found, look) {
    const names = args.flatMap((a, k) => (/^-i?name$/.test(a.text) && args[k + 1] ? [args[k + 1]] : []));
    // "not these" and "these, or else" are about the others.
    const scratch = names.length > 0 && names.every(isScratch) && !args.some((a) => /^(!|-not|-o|-or|-prune)$/.test(a.text));
    if (has(args, '-delete') && !scratch) found('delete', 'deletes everything it finds');
    for (let k = 0; k < args.length; k++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[k].text)) continue;
      let end = k + 1;
      while (end < args.length && args[end].text !== ';' && args[end].text !== '+') end++;
      const inner = args.slice(k + 1, end);
      // What is inside is looked at there, and not again from here.
      k = end;
      // "{}" is whatever it found.
      if (!(scratch && inner[0] && nameOf(inner[0]) === 'rm')) look(inner);
    }
  },
  // ------------------------------------------------------------------ git
  git(args, found, look, { deeper, given, exists }) {
    let k = 0;
    while (k < args.length && args[k].text.startsWith('-')) k += /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(args[k].text) ? 2 : 1;
    const verb = args[k]?.text;
    const rest = args.slice(k + 1);
    const words = plain(rest);
    const force = has(rest, '--force') || short(rest, 'f');
    switch (verb) {
      case 'push':
        if (force || rest.some((a) => /^--force-/.test(a.text) || (/^\+./.test(a.text)))) found('git', 'overwrites what is on the remote');
        else if (has(rest, '--mirror', '--prune')) found('git', 'makes the remote like this, deleting what is not here');
        else if (has(rest, '--delete') || short(rest, 'd') || rest.some((a) => /^:./.test(a.text))) found('git', 'deletes a branch or tag on the remote');
        break;
      case 'reset': if (has(rest, '--hard', '--merge', '--keep')) found('git', 'throws away what is not committed'); break;
      case 'clean': if (force && !has(rest, '--dry-run') && !short(rest, 'n')) found('git', 'deletes files that git does not know'); break;
      case 'checkout':
      case 'switch':
        if (force || has(rest, '--discard-changes', '.')) found('git', 'throws away what is not committed');
        else if (verb === 'checkout' && !short(rest, 'bBt') && !has(rest, '--orphan', '--track', '--detach')) {
          // With a branch it changes to that. With files, it overwrites them.
          const k_ = rest.findIndex((a) => a.text === '--');
          const isPlace = (w) => /^(\.\/?|:\/.*)$|\*/.test(w.text) || exists(w.text);
          if (k_ !== -1 ? k_ < rest.length - 1 : words.length > 1 || (words.length === 1 && (has(rest, '--ours', '--theirs') || isPlace(words[0])))) found('git', 'throws away what is not committed');
        }
        break;
      case 'submodule': {
        const k_ = rest.findIndex((a) => a.text === 'foreach');
        const each = k_ === -1 ? [] : rest.slice(k_ + 1).filter((a, i) => i > 1 || !/^(--recursive|-q|--quiet)$/.test(a.text));
        if (each.length === 1) deeper(each[0].text); else if (each.length) look(each);
        break;
      }
      case 'bisect': if (words[0]?.text === 'run') look(rest.slice(rest.indexOf(words[0]) + 1)); break;
      case 'rebase': rest.forEach((a, i) => { if (/^(-x|--exec)$/.test(a.text) && rest[i + 1]) deeper(rest[i + 1].text); else if (a.text.startsWith('--exec=')) deeper(a.text.slice(7)); }); break;
      case 'apply': if (given && /^(deleted file mode|\+\+\+ \/dev\/null)/m.test(given)) found('delete', 'deletes files, by a patch'); break;
      case 'restore': if (!(has(rest, '--staged') || short(rest, 'S')) || has(rest, '--worktree') || short(rest, 'W')) found('git', 'throws away what is not committed'); break;
      case 'checkout-index': if (force) found('git', 'throws away what is not committed'); break;
      case 'read-tree': if (has(rest, '--reset')) found('git', 'throws away what is not committed'); break;
      case 'branch': if (short(rest, 'D') || (force && words.length > 1 && !short(rest, 'd')) || (force && (has(rest, '--delete') || short(rest, 'd')))) found('git', 'deletes a branch that may not be merged'); break;
      case 'stash': if (/^(drop|clear)$/.test(words[0]?.text)) found('git', 'throws away what was set aside'); break;
      case 'reflog': if (/^(expire|delete)$/.test(words[0]?.text)) found('git', 'deletes the way back to old commits'); break;
      case 'gc': if (rest.some((a) => /^--prune=/.test(a.text))) found('git', 'deletes the way back to old commits'); break;
      case 'rm': if (force && !has(rest, '--cached')) found('git', 'deletes files that may not be committed'); break;
      case 'filter-branch':
      case 'filter-repo': found('git', 'rewrites the history'); break;
      case 'update-ref': if (short(rest, 'd')) found('git', 'deletes a branch'); break;
      case 'worktree': if (words[0]?.text === 'remove' && force) found('git', 'deletes a working folder with what is in it'); break;
      default: break;
    }
  },
  // --------------------------------------------------------------- system
  systemctl(args, found) { if (/^(stop|disable|mask|kill|isolate|reboot|poweroff|halt|suspend|hibernate|rescue|emergency)$/.test(plain(args)[0]?.text)) found('system', `${plain(args)[0].text}s a service or the machine`.replace('ys a', 'ies a')); },
  service(args, found) { if (plain(args)[1]?.text === 'stop') found('system', 'stops a service'); },
  launchctl(args, found) { if (/^(unload|bootout|remove|disable|kill|reboot)$/.test(plain(args)[0]?.text)) found('system', 'stops a service'); },
  sc(args, found) { if (/^(stop|delete|config)$/i.test(plain(args).find((a) => !a.text.startsWith('\\'))?.text)) found('system', 'stops or changes a service'); },
  telinit(args, found) { RULES.init(args, found); },
  init(args, found) { if (/^[06]$/.test(args[0]?.text)) found('system', 'shuts the machine down'); },
  kill(args, found) { if (args.some((a, k) => k > 0 && a.text === '-1') || has(args, '--', '-1') && args.at(-1).text === '-1') found('system', 'ends every program there is'); },
  chmod(args, found) {
    if (!short(args, 'R') && !has(args, '--recursive')) return;
    const [mode, ...paths] = plain(args);
    if (/^0?[0-7]?[0-7][0-7][2367]$|^(?:[ugo]*[ao][ugo]*)?[+=][rxX]*w/.test(mode?.text ?? '') || paths.some((p) => /^(\/|~|[a-zA-Z]:)/.test(p.text) && !isScratch(p))) found('system', 'changes who may use a whole folder');
  },
  chgrp(args, found) { if (short(args, 'R') || has(args, '--recursive')) found('system', 'changes who owns a whole folder'); },
  cp(args, found) { if (/^\/dev\/(sd|hd|nvme|vd|xvd|disk|mmcblk|mapper)/.test(plain(args).at(-1)?.text)) found('system', 'writes straight to a disk'); },
  dpkg(args, found) { if (has(args, '-r', '-P', '--remove', '--purge')) found('system', 'removes software'); },
  net(args, found) { if (/^stop$/i.test(args[0]?.text)) found('system', 'stops a service'); },
  chown(args, found) { if (short(args, 'R') || has(args, '--recursive')) found('system', 'changes who owns a whole folder'); },
  crontab(args, found) { if (short(args, 'r') || plain(args).length) found('system', 'replaces or deletes what runs on a schedule'); },
  diskutil(args, found) { if (/^(erase|partition|reformat|zero|secureerase|apfs)/i.test(plain(args)[0]?.text)) found('system', 'erases a disk'); },
  reg(args, found) { if (/^(delete|import|restore)$/i.test(plain(args)[0]?.text)) found('system', 'changes the registry'); },
  vssadmin(args, found) { if (/^delete$/i.test(plain(args)[0]?.text)) found('system', 'deletes backups'); },
  wmic(args, found) { if (args.some((a) => /^(delete|terminate)$/i.test(a.text))) found('system', 'deletes or ends something'); },
  // ----------------------------------------------------- data and outwards
  docker(args, found, look) {
    const [a, b] = plain(args).map((x) => x.text);
    const after = (word) => args.slice(args.findIndex((x) => x.text === word) + 1);
    if (a === 'compose') { for (const r of readings(after('compose'))) RULES['docker-compose'](r, found, look); return; }
    if ((a === 'volume' && /^(rm|remove|prune)$/.test(b)) || (a === 'system' && b === 'prune')) found('data', 'deletes volumes or whatever is not in use');
    if (a === 'rm' && short(args, 'v')) found('data', 'deletes the volumes as well');
    if (a === 'push' || (a === 'image' && b === 'push') || (/^(build|buildx)$/.test(a) && has(args, '--push'))) found('outward', 'publishes an image');
    if (a === 'exec' || (a === 'container' && b === 'exec')) inContainer(after('exec'), look);
    // What is not shared with it is gone with it anyway.
    if ((a === 'run' || (a === 'container' && b === 'run')) && args.some((x) => /^(-v|--volume|--mount|--volumes-from)(=|$)|^-[a-zA-Z]*v$/.test(x.text))) inContainer(after('run'), look);
  },
  'docker-compose'(args, found, look) {
    const [a] = plain(args).map((x) => x.text);
    if ((a === 'down' || a === 'rm') && (short(args, 'v') || has(args, '--volumes'))) found('data', 'deletes the volumes as well');
    if (a === 'push') found('outward', 'publishes an image');
    if (a === 'exec' || a === 'run') inContainer(args.slice(args.findIndex((x) => x.text === a) + 1), look);
  },
  kubectl(args, found, look) {
    const w = plain(args).map((a) => a.text);
    if (/^(delete|drain|replace)$/.test(w[0])) found('outward', 'deletes something in the cluster');
    if (w[0] === 'scale' && args.some((a, k) => /^--replicas=0$/.test(a.text) || (a.text === '--replicas' && args[k + 1]?.text === '0'))) found('outward', 'switches something in the cluster off');
    if (w[0] === 'exec') { const k = args.findIndex((a) => a.text === '--'); if (k !== -1) look(args.slice(k + 1)); }
  },
  helm(args, found) { if (/^(uninstall|delete|rollback)$/.test(plain(args)[0]?.text)) found('outward', 'removes something from the cluster'); },
  terraform(args, found) { if (/^(apply|destroy|import|taint)$/.test(plain(args)[0]?.text) || /^(state rm|run-all (apply|destroy)|run (apply|destroy))$/.test(plain(args).slice(0, 2).map((a) => a.text).join(' '))) found('outward', 'changes real infrastructure'); },
  pulumi(args, found) { if (/^(up|update|destroy)$/.test(plain(args)[0]?.text)) found('outward', 'changes real infrastructure'); },
  gh(all, found) {
    const k_ = all.findIndex((x) => /^(-R|--repo)$/.test(x.text));
    const args = k_ === -1 ? all : [...all.slice(0, k_), ...all.slice(k_ + 2)];
    const [a, b] = plain(args).map((x) => x.text);
    if (/^(delete|archive|rename)$/.test(b) || (a === 'pr' && b === 'merge') || (a === 'release' && /^(create|edit|upload)$/.test(b)) || (a === 'repo' && b === 'edit')) found('outward', `${a} ${b} on GitHub`);
    if (a === 'api' && args.some((x, k) => /^(-X|--method)$/.test(x.text) && /^(DELETE|PUT|PATCH)$/i.test(args[k + 1]?.text) || /^(-X|--method=)(DELETE|PUT|PATCH)$/i.test(x.text))) found('outward', 'changes or deletes something on GitHub');
  },
  redis(args, found, _, { read }) { if (args.some((a) => /^flush(all|db)$/i.test(a.text)) || FLUSH.test(read ?? '')) found('data', 'empties a database'); },
  mysqladmin(args, found) { if (has(args, 'drop')) found('data', 'drops a database'); },
  dropdb: (_, found) => found('data', 'drops a database'),
};
const alias = (names, rule) => { for (const n of names.split(' ')) RULES[n] = typeof rule === 'string' ? RULES[rule] : rule; };
alias('unlink rimraf', 'rm');
alias('del erase rd rmdir ri remove-item', (args, found) => {
  // rmdir of a Unix only deletes what is empty.
  const wide = args.some((a) => /^(\/s|-r(e(c(u(r(s(e)?)?)?)?)?)?)$/i.test(a.text));
  const targets = args.filter((a) => !/^[/-]/.test(a.text) || a.quoted);
  if (targets.length && targets.every(isScratch)) return;
  if (wide) found('delete', 'deletes folders and everything in them');
  else if (!args.name || args.name !== 'rmdir') found('delete', 'deletes files');
});
alias('srm wipe sdelete', 'shred');
alias('shutdown reboot halt poweroff stop-computer restart-computer', (args, found) => { if (!has(args, '-c', '/a')) found('system', 'shuts down or restarts the machine'); });
alias('wipefs fdisk sfdisk gdisk sgdisk parted diskpart format format-volume clear-disk remove-partition mkswap cryptsetup', (_, found) => found('system', 'changes or erases a disk'));
alias('useradd userdel usermod adduser deluser groupadd groupdel passwd chpasswd visudo', (_, found) => found('system', 'changes the accounts of this machine'));
alias('iptables ip6tables nft ufw firewall-cmd netsh pfctl', (args, found) => { if (args.length && !/^(-L|-S|status|show|list|--list.*|-nL|-nvL)$/.test(args[0].text)) found('system', 'changes the firewall or the network'); });
alias('bcdedit set-executionpolicy', (_, found) => found('system', 'changes how this machine starts or what it runs'));
alias('apt apt-get yum dnf zypper brew snap winget choco scoop flatpak', (args, found) => { if (/^(remove|purge|autoremove|erase|uninstall|dist-upgrade|full-upgrade)$/.test(plain(args)[0]?.text)) found('system', 'removes software'); });
alias('pacman', (args, found) => { if (args.some((a) => /^-R/.test(a.text))) found('system', 'removes software'); });
alias('podman nerdctl', 'docker');
alias('podman-compose', 'docker-compose');
alias('tofu terragrunt', 'terraform');
alias('oc', 'kubectl');
alias('redis-cli valkey-cli', 'redis');
const isRelease = (name = '') => /(^|[:_-])(deploy|publish|release|ship)([:._-]|$)/.test(name) && !/(notes|check|dry|dry-?run|plan|status|logs?|preview|test|lint)$/.test(name);
alias('make just task rake', (args, found) => { if (plain(args).some((a) => isRelease(a.text))) found('outward', 'by its name, publishes or deploys something'); });
alias('deno', (args, found) => { const w = plain(args).map((a) => a.text); if (w[0] === 'task' && isRelease(w[1])) found('outward', 'by its name, publishes or deploys something'); if (w[0] === 'publish') found('outward', 'publishes a package'); });
alias('npm pnpm yarn bun', (args, found) => { const w = plain(args).map((a) => a.text); if (isRelease(/^(run(-script)?|task)$/.test(w[0]) ? w[1] : args.name === 'yarn' ? (w[0] === 'workspace' ? w[2] : w[0]) : '')) found('outward', 'by its name, publishes or deploys something'); if (/^(publish|unpublish|deprecate|owner|access)$/.test(w[0]) || (w[0] === 'npm' && w[1] === 'publish')) found('outward', 'publishes or changes a package'); });
alias('cargo', (args, found) => { if (/^(publish|yank|owner)$/.test(plain(args).find((a) => !a.text.startsWith('+'))?.text)) found('outward', 'publishes a package'); });
alias('poetry uv hatch flit', (args, found) => { if (plain(args)[0]?.text === 'publish') found('outward', 'publishes a package'); });
alias('twine', (args, found) => { if (plain(args)[0]?.text === 'upload') found('outward', 'publishes a package'); });
alias('gem', (args, found) => { if (/^(push|yank)$/.test(plain(args)[0]?.text)) found('outward', 'publishes a package'); });
alias('aws gcloud az doctl gsutil bq oci linode-cli hcloud', (args, found) => { if (plain(args).some((a) => /^(rm|rb|delete|destroy|purge|terminate|(delete|terminate|remove|purge)-[\w-]+)$/.test(a.text)) || has(args, '--delete')) found('outward', 'deletes something in the cloud'); else if (args.name === 'gcloud' && plain(args).some((a) => a.text === 'deploy')) found('outward', 'deploys something'); });
alias('semantic-release release-it np', (args, found) => { if (!has(args, '--dry-run', '-d')) found('outward', 'publishes a release'); });
alias('lerna changeset nx', (args, found) => { if (/^(publish|release)$/.test(plain(args)[0]?.text)) found('outward', 'publishes a package'); });
alias('pm2 forever supervisorctl', (args, found) => { if (/^(stop|stopall|delete|del|kill|shutdown)$/.test(plain(args)[0]?.text)) found('system', 'stops a service'); });
alias('svn hg', (args, found) => { const verb = plain(args)[0]?.text; if (/^(revert|strip|rollback)$/.test(verb) || (/^(up|update|checkout|co)$/.test(verb) && (short(args, 'C') || has(args, '--clean')))) found('git', 'throws away what is not committed'); });
alias('heroku vercel netlify fly flyctl wrangler firebase serverless sls railway render eas', (args, found) => {
  const t = plain(args).map((a) => a.text).join(' ');
  if (/(^|[ :])(deploy|publish|destroy|delete|remove|rm|promote|rollback)\b/.test(t) || has(args, '--prod', '--production') || /pg:reset|apps:destroy/.test(t)) found('outward', 'deploys or deletes something online');
});
alias('stop-service disable-service remove-service', (_, found) => found('system', 'stops a service'));

/** `[options] <container> <command…>` */
const CONTAINER_VALUED = /^(-[aehlmpuvwc]|-[a-zA-Z]*[evwup]|--(name|volume|mount|env|env-file|user|workdir|publish|network|net|network-alias|label|label-file|memory|cpus|cpu-shares|platform|hostname|add-host|device|gpus|ip|link|log-driver|log-opt|pull|restart|shm-size|tmpfs|ulimit|volumes-from|cap-add|cap-drop|security-opt|dns|expose|pid|ipc|userns|runtime|stop-signal|stop-timeout|cidfile|group-add|index|sysctl|detach-keys))$/;
function inContainer(args, look) {
  let entry = null;
  let j = 0;
  while (j < args.length && args[j].text.startsWith('-')) {
    if (args[j].text === '--entrypoint') { entry = args[j + 1]; j += 2; continue; }
    if (args[j].text.startsWith('--entrypoint=')) entry = { ...args[j], text: args[j].text.slice(13) };
    j += CONTAINER_VALUED.test(args[j].text) ? 2 : 1;
  }
  look([...(entry ? [entry] : []), ...args.slice(j + 1)]);
}

const SQL = [
  [/\bdrop\s+(table|database|schema|view|index|user|role|collection|keyspace)\b/i, 'drops a table or a database'],
  [/\balter\s+table\b[^;]*\bdrop\b/i, 'drops a part of a table'],
  [/\btruncate\s+(table\s+)?["`\w]/i, 'empties a table'],
  [/\bdelete\s+from\s+[\w."`]+\s*(;|$)/i, 'deletes every row of a table'],
  [/\.(dropDatabase|drop|deleteMany\(\s*\{\s*\})\s*\(?/, 'drops or empties a collection'],
];
/** The ones whose first word says what they do. */
const VERBED = set('systemctl service launchctl sc docker docker-compose podman podman-compose nerdctl kubectl oc helm terraform tofu terragrunt pulumi gh diskutil reg vssadmin apt apt-get yum dnf zypper brew snap winget choco scoop flatpak npm pnpm yarn bun deno cargo poetry uv hatch flit twine gem lerna changeset nx pm2 forever supervisorctl svn hg rclone');
const SQL_CLIENTS = set('psql mysql mariadb sqlite3 sqlcmd mongosh mongo cqlsh clickhouse-client duckdb usql');
const FRAMEWORKS = /\b(db:(drop|reset|wipe|purge|schema:load)|migrate:(fresh|reset|refresh)|migrate\s+reset|schema:drop|database:drop)\b|--force-reset\b|--accept-data-loss\b/;
const CODE_DELETES = /\b(rmtree|removedirs|rmdirSync|rmSync|unlinkSync|rimraf|FileUtils\.rm\w*|unlink(?=\s*[("' $])|fs(?:\.promises|p|(?:\/promises)?["']\)(?:\.promises)?)?\.(?:rm|unlink|rmdir))\b|\bos\.(remove|unlink|rmdir)\b|\.unlink\(|\bshutil\.rmtree\b/;

const wordOf = (text) => ({ text: String(text), hidden: false, subs: [], quoted: false });

/** In the home folder, by whatever name that goes there. */
const HOME_NAME = /^(~|\$\{?HOME\}?|%USERPROFILE%|\$env:USERPROFILE|\$\{?USERPROFILE\}?)(?=[\\/]|$)/i;

/**
 * What a command is worth asking about: [{ kind, why }], each kind once.
 *
 * `command` is a line for a shell, or a list: a program and its arguments,
 * which no shell gets to see. `shell` is the one the line goes to, as
 * [program, ...flags]; `stdin` is what is typed into it, `typed` says that the
 * line itself is, into who knows what. `isOwn` says of a path, from the folder
 * where this runs, whether it leads to one of our own files; `exists` whether
 * there is anything.
 *
 * `defined` has the functions and aliases that the line can come to call, and
 * `values` the variables it names, where there are such from before.
 */
export function dangersOf(command, {
  shell = null, stdin = null, typed = false, defined = {}, values = {}, isOwn = () => false, exists = () => false, windows = process.platform === 'win32',
} = {}) {
  const out = new Map();
  const found = (kind, why) => { if (!out.has(kind)) out.set(kind, why); };
  const ctx = {
    found, windows, depth: 0, isOwn, exists, defined: defined ?? {}, within: 0,
    // What was downloaded in this very line, to see it being run.
    fetched: new Set(),
    // Where `cd` has led so far; `lost` when that cannot be told.
    place: { dirs: ['.'], lost: false },
    left: { programs: MAX_PROGRAMS, inside: 0, seen: new Set() },
  };
  const input = stdin === null || stdin === undefined ? null : String(stdin);
  const length = (Array.isArray(command) ? command.join(' ') : String(command)).length + (input?.length ?? 0);
  const line = (text, win) => {
    const commands = takeApart(text, { windows: win });
    // The first one to read gets it, and which that is does not show.
    if (input !== null) for (const c of commands) if (!c.from) c.input ??= input;
    lookAt(commands, { ...ctx, windows: win });
  };
  const bodies = Object.values(ctx.defined).map((d) => String(d.body));
  if (length + bodies.reduce((n, b) => n + b.length, 0) > MAX_LENGTH * (bodies.length ? 4 : 1)) found('remote', 'is too long to be looked through');
  else if (Array.isArray(command)) lookAt([{ words: command.map(wordOf), from: null, input }], ctx);
  else if (shell) {
    const name = nameOf(wordOf(shell[0]));
    // The line itself is taken apart below, so as a word it says nothing.
    lookAt([{ words: [...shell.map(wordOf), { ...wordOf(command), isLine: !isInterpreter(name) }], from: null, input }], ctx);
    // And as what it is, for a shell that nobody has heard of, or one that gets
    // it as a file. Twice the same finding is one.
    if (isInterpreter(name)) code(String(command), ctx);
    else line(String(command), name === 'cmd' || POWERSHELLS.has(name));
  } else {
    line(String(command), windows);
    if (typed) {
      code(String(command), ctx);
      if (FLUSH.test(command)) found('data', 'empties a database');
    }
  }
  if (Object.keys(ctx.defined).length + Object.keys(values).length && length <= MAX_LENGTH) {
    const win = windows || ['cmd', ...POWERSHELLS].includes(nameOf(wordOf(shell?.[0] ?? '')));
    const known = Object.fromEntries(Object.entries(values).map(([k, v]) => [win ? k.toLowerCase() : k, v]));
    // With what is known of it already. Next to how it is written, not instead.
    const filled = (text) => text.replace(/"(\$\{\w+\[@\]\})"/g, '$1').replace(/\$\{[=~^]*(\w+)(?:\[[^\]]*\])?\}|\$(?:env:|[=~^]+)?(\w+)|%(\w+)%/gi, (all, a, b, c) => { const n = win ? (a ?? b ?? c).toLowerCase() : a ?? b ?? c; return Object.hasOwn(known, n) ? known[n] : all; });
    const text = String(command);
    if (filled(text) !== text) line(filled(text), win);
    // An alias can stand in the middle of a line as well: in zsh one of any
    // place, elsewhere behind one that ends in a blank.
    const aliases = Object.entries(ctx.defined).filter(([, d]) => d.isAlias);
    let spelledOut = filled(text);
    for (let round = 0; aliases.length && round < 3 && spelledOut.length < 20000; round++) {
      for (const [n, { body }] of aliases) spelledOut = spelledOut.replace(new RegExp(`(^|[\\s;&|(){}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s;&|(){}])`, win ? 'gi' : 'g'), (_, a) => `${a}${body}`);
      line(spelledOut, win);
    }
    // Each for itself: whether, and with what, it is called does not always show.
    for (const [name, { body }] of Object.entries(ctx.defined)) {
      const { [name]: _, ...others } = ctx.defined;
      for (const t of new Set([String(body), filled(String(body))])) lookAt(takeApart(t, { windows: win }), { ...ctx, windows: win, defined: others });
    }
  }
  return [...out].map(([kind, why]) => ({ kind, why }));
}

/** What stands for the arguments of a function in it: all of them, or one. */
const ALL_OF_THEM = /^(\$[@*]|\$\{[@*]\}|\$argv|\$args|@args)$/i;
const ONE_OF_THEM = /^\$(?:\{([1-9])(?::?-)?\}|([1-9])|argv\[([1-9])\])$/;

/** A program in another language, on its own. */
const code = (text, ctx) => inCode(text, ctx.found, (t) => lookAt(takeApart(t, { windows: false }), { ...ctx, depth: ctx.depth + 1 }), (argv) => lookAt([{ words: argv.map(wordOf), from: null, input: null }], { ...ctx, depth: ctx.depth + 1 }));

function lookAt(commands, ctx) {
  const { found, windows, depth, left } = ctx;
  if (depth > MAX_DEPTH) { found('remote', 'is nested too deep to be looked through'); return; }
  // Another shell has other rules, and what is typed into the outer one goes there.
  const deeper = (text, { win = windows, input = null, from = null } = {}) => {
    const inner = takeApart(text, { windows: win });
    for (const c of inner) {
      if (c.from) continue;
      if (input !== null) c.input ??= input;
      else c.from = from;
    }
    lookAt(inner, { ...ctx, windows: win, depth: depth + 1 });
  };

  for (const command of commands) {
    const { words, input } = command;
    let { from } = command;
    for (const w of words) for (const sub of w.subs) deeper(sub);

    // Where its output goes is not an argument.
    const args = [];
    let given = input;
    const into = [];
    const files = [];
    for (let k = 0; k < words.length; k++) {
      if (!words[k].op) { args.push(words[k]); continue; }
      const op = words[k].text;
      const target = words[++k];
      if (!target) break;
      if (op === '<<<') { given = (given ?? '') + target.text; continue; }
      files.push(target);
      // `bash < <(curl …)` is `curl … | bash`.
      if (op === '<' && target.fromCommand) from = takeApart(target.subs[0], { windows }).at(-1) ?? null;
      if (/^>/.test(op)) {
        into.push(target.text);
        if (/^\/dev\/(sd|hd|nvme|vd|xvd|disk|mmcblk|mapper)/.test(target.text)) found('system', 'writes straight to a disk');
      }
    }
    // What is only printed is not gone for; where it is printed to is.
    aboutUs([...(args.length && /^(echo|printf|write-output|write-host)$/.test(nameOf(args[0])) ? args.slice(0, 1) : args), ...files], ctx);

    /**
     * A function or an alias from before, with what it is given here. What it is
     * called may be the name of a program, and that is looked at all the same:
     * most of these go on to call it, and `command git` always does.
     */
    const standsFor = ([first, ...rest]) => {
      const name = first && Object.keys(ctx.defined).find((n) => n === first.text || (windows && n.toLowerCase() === first.text.toLowerCase()));
      if (!name || ctx.within > 6) return;
      const { body, isAlias } = ctx.defined[name];
      const what = `${name} ${rest.map((w) => w.text).join(' ')}`;
      if (left.seen.has(what)) return;
      left.seen.add(what);
      // Not inside itself, where `ls` in `alias ls='ls -l'` is the program again.
      const { [name]: _, ...others } = ctx.defined;
      const next = { ...ctx, depth: depth + 1, within: ctx.within + 1, defined: others };
      if (isAlias) {
        const inner = takeApart(body, { windows });
        inner.at(-1)?.words.push(...rest);
        lookAt(inner, next);
        return;
      }
      // With all of them, and without those that `shift` may have taken off.
      const shifts = Math.min(3, rest.length, body.match(/\bshift\b/g)?.length ?? 0);
      for (let k = 0; k <= shifts; k++) {
        const inner = takeApart(body, { windows });
        const given = rest.slice(k);
        for (const c of inner) {
          c.words = c.words.flatMap((w) => {
            if (ALL_OF_THEM.test(w.text)) return given;
            const n = ONE_OF_THEM.exec(w.text);
            return n ? rest.slice((n[1] ?? n[2] ?? n[3]) - 1, n[1] ?? n[2] ?? n[3]) : [w];
          });
        }
        lookAt(inner, next);
      }
    };
    const simple = (list) => {
      // A line can be built so that it comes to more than there are stars.
      if (--left.programs < 0 || left.inside > 60) { found('remote', 'is too tangled to be looked through'); return; }
      // Before anything is taken off: `env` can be one as well.
      standsFor(list.slice(Math.max(0, list.findIndex((w) => !w.isVariable))));
      const { rest, line } = unwrap(list, found, windows);
      if (line !== undefined) { deeper(line); return; }
      if (!rest.length) return;
      if (rest[0] !== list[0]) standsFor(rest);
      if (DOWNLOADERS.has(nameOf(rest[0]))) for (const file of [...into, ...savedBy(rest)]) ctx.fetched.add(posix.normalize(file));
      left.inside++;
      try { one(rest, { ...ctx, from, given, deeper, simple, called: command.called }); } finally { left.inside--; }
    };
    simple(args);
  }
}

/** What a program hands on, where that can be read off the line: echo, cat with a here-document. */
function handedOn(command) {
  const { rest } = unwrap(command.words.filter((w) => !w.op), () => {});
  if (!rest.length) return null;
  const [first, ...args] = rest;
  const name = nameOf(first);
  if (name === 'cat' && !args.some((a) => !a.text.startsWith('-'))) return command.input;
  if (!/^(echo|printf|write-output)$/.test(name) || args.some((a) => a.hidden)) return null;
  return args.filter((a, k) => k || !/^-[neE]+$/.test(a.text)).map((a) => a.text).join(' ').replaceAll('\\n', '\n');
}

const POWER_VALUED = /^-(ex|ep|executionpolicy|version|v|windowstyle|w|configurationname|inputformat|if|outputformat|of|workingdirectory|wd|psconsolefile)$/i;

/** One program with its arguments. */
function one(rest, ctx) {
  const { found, windows, from, given, deeper, simple, fetched, exists, called } = ctx;
  const [first, ...args] = rest;
  const name = nameOf(first);
  args.name = name;

  // Also under its bare name: there may have been a `cd`.
  const isFetched = (w) => Boolean(w) && [...fetched].some((f) => f === posix.normalize(w.text) || posix.basename(f) === posix.basename(w.text));
  if (isFetched(first) || ((SHELLS.has(name) || isInterpreter(name) || name === 'source' || name === '.') && isFetched(args.find((a) => !a.text.startsWith('-'))))) {
    found('remote', 'runs what it has just downloaded');
    return;
  }
  // `source <(tool completion bash)` is how tools are set up; from the internet it is something else.
  if ((name === 'source' || name === '.') && args[0]?.fromCommand) { fromElsewhere(args.slice(0, 1), found, true); return; }
  if (/^(deno|bun|npx|bunx)$/.test(name) && /^https?:/i.test(plain(args).find((a) => a.text !== 'run')?.text)) { found('remote', 'runs what it downloads'); return; }

  // What was in the brackets has been looked at.
  if (windows && first.text === SOMETHING) return;
  if (windows && /^\$/.test(first.text) && !called) {
    // PowerShell shows a value, or asks something of it.
    if (/\.(delete|remove)\w*/i.test(first.text)) found('delete', 'deletes files');
    return;
  }
  // `$CMD x`: what that is shows when it runs. `$HOME/bin/x` is a place.
  if ((first.hidden || first.text.includes(SOMETHING)) && !first.text.includes('/') && !USUAL.test(first.text) && !(args.length && args.every((a) => /^(--?help|--?version|-h|-V)$/.test(a.text)))) { found('remote', 'what it runs is only known once it runs'); return; }

  // What it reads: known, or at least from where.
  const read = given ?? (from ? handedOn(from) : null);
  const source = from && read === null ? sourceOf(from) : null;
  if (name === 'tee' && from && sourceOf(from) === 'the internet') for (const a of plain(args)) fetched.add(posix.normalize(a.text));
  const isInput = (a) => /^(-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(a.text);

  if ((name === 'source' || name === '.') && args[0] && isInput(args[0])) {
    if (read !== null) deeper(read); else if (source) found('remote', `runs whatever comes out of ${source}`);
    return;
  }
  if (name === 'trap' && args[0] && isPlain(args[0])) { deeper(args[0].text); return; }

  if (SHELLS.has(name) || POWERSHELLS.has(name) || name === 'cmd' || name === 'su') {
    const isPower = POWERSHELLS.has(name);
    const win = isPower || name === 'cmd';
    if (isPower && args.some((a) => /^-e(nc(odedcommand)?|c)?$/i.test(a.text))) { found('remote', 'its command is encoded'); return; }
    const flag = args.findIndex((a) => (name === 'cmd' ? /^\/[ck]$/i.test(a.text) : isPower ? /^-c(ommand)?$/i.test(a.text) : /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a.text) || a.text === '--command'));
    let words = null;
    if (flag !== -1) words = win ? args.slice(flag + 1) : args.slice(flag + 1).filter((a, k) => k || !a.text.startsWith('-')).slice(0, 1);
    else if (name === 'powershell' && !args.some((a) => /^-f(ile)?$/i.test(a.text))) {
      let k = 0;
      while (k < args.length && args[k].text.startsWith('-')) k += POWER_VALUED.test(args[k].text) ? 2 : 1;
      if (k < args.length && args[k].text !== '-') words = args.slice(k);
    }
    if (words) {
      // `curl … | xargs sh -c`
      if (!words.length && source) found('remote', `runs whatever comes out of ${source}`);
      if (words.length && words.every(isAllHidden)) fromElsewhere(words, found);
      else deeper(words.map((c) => c.text).join(' '), { win, input: read, from: read === null ? from : null });
      return;
    }
    if (name === 'su') return;
    const script = args.find((a) => !a.text.startsWith('-') || a.text === '-');
    if (script?.fromCommand) { fromElsewhere([script], found, true); return; }
    if (!script || isInput(script) || args.some((a) => a.text === '-s')) {
      if (read !== null) deeper(read, { win });
      else if (source) found('remote', `runs whatever comes out of ${source}`);
    }
    return;
  }

  if (name === 'eval' || name === 'invoke-expression' || name === 'iex') {
    if (!args.length) { if (read !== null) deeper(read); else if (source) found('remote', `runs whatever comes out of ${source}`); return; }
    if (args.every((a) => isAllHidden(a) || a.subs.some(isOnTheWeb))) fromElsewhere(args, found);
    else deeper(args.map((a) => a.text).join(' '));
    return;
  }

  if (name === 'nix-shell' || name === 'nix') {
    const k = args.findIndex((a) => /^(--run|--command|-c)$/.test(a.text));
    if (k !== -1) deeper(args.slice(k + 1).map((a) => a.text).join(' '));
    return;
  }

  if (isInterpreter(name)) {
    const flag = INTERPRETERS[name] ?? PYTHON;
    // Not after the script: from there on they are its own.
    const upTo = args.findIndex((a) => !a.text.startsWith('-') && !flag.test(a.text));
    const k = args.findIndex((a, at) => (flag.test(a.text) || /^--(eval|print)=/.test(a.text)) && (upTo === -1 || at <= upTo));
    const script = args.find((a) => !a.text.startsWith('-') || isInput(a));
    const module = args.findIndex((a) => a.text === '-m');
    if (k !== -1) {
      const word = args[k].text.includes('=') ? { ...args[k], text: args[k].text.slice(args[k].text.indexOf('=') + 1) } : args[k + 1];
      if (word && isAllHidden(word)) fromElsewhere([word], found);
      else if (word) code(word.text, ctx);
    } else if (/^py/.test(name) && module !== -1) simple(args.slice(module + 1));
    else if (script?.fromCommand) fromElsewhere([script], found, true);
    else if (!script || isInput(script)) {
      if (read !== null) code(read, ctx);
      else if (source) found('remote', `runs whatever comes out of ${source}`);
    }
    if (FRAMEWORKS.test(args.map((a) => a.text).join(' ')) || /(manage\.py|-m django) (sql)?flush\b/.test(args.map((a) => a.text).join(' '))) found('data', 'drops or empties a database');
    // These two are more than that.
    if (name !== 'bun' && name !== 'deno') return;
  }

  if (name === 'ssh') {
    let k = 0;
    while (k < args.length && args[k].text.startsWith('-')) k += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k].text) ? 2 : 1;
    if (args.length > k + 1) deeper(args.slice(k + 1).map((a) => a.text).join(' '), { win: false, input: read, from: read === null ? from : null });
    else if (read !== null) deeper(read, { win: false });
    else if (source) found('remote', `runs whatever comes out of ${source}`);
    return;
  }
  if (name === 'start-process' && args.some((a) => /^runas$/i.test(a.text))) found('admin', 'runs with administrator rights');
  if (/^mkfs(\.|$)/.test(name) || /^newfs/.test(name)) found('system', 'erases a disk');

  const all = args.map((a) => a.text).join(' ');
  if (SQL_CLIENTS.has(name)) for (const [re, why] of SQL) if (re.test(all) || re.test(read ?? '')) found('data', why);
  if ((FRAMEWORKS.test(all) || (name === 'manage.py' && args[0]?.text === 'flush')) && all.length < 2000) found('data', 'drops or empties a database');

  // `npm exec tool`, `pnpm dlx tool`, `yarn tool`, `uv run tool`
  if (/^(npm|pnpm|yarn|uv|poetry|bundle|pipx|rye|hatch|bun)$/.test(name)) {
    const words = plain(args).filter((a) => a.text !== '--');
    const runs = /^(exec|x|dlx|run|create)$/.test(words[0]?.text);
    const script = runs && /^(npm|yarn|bun)$/.test(name) && words[0].text === 'run';
    const at = script ? null : runs ? words[1] : /^(pnpm|yarn)$/.test(name) && Object.hasOwn(RULES, nameOf(words[0] ?? wordOf(''))) ? words[0] : null;
    if (at) simple(args.slice(args.indexOf(at)));
  }
  // `./deploy.sh`
  if (/\.(sh|py|js|rb|ps1|bat|cmd)$/.test(first.text) && isRelease(name)) found('outward', 'by its name, publishes or deploys something');
  if (!Object.hasOwn(RULES, name)) return;
  for (const reading of VERBED.has(name) ? readings(args) : [args]) {
    reading.name = name;
    RULES[name](reading, found, simple, { deeper, given, read, exists });
  }
}

/** Where a download goes: -o file, or named after the address. */
function savedBy([program, ...args]) {
  const out = [];
  const url = args.find((a) => /^https?:/i.test(a.text))?.text.replace(/[?#].*$/, '').split('/').pop();
  args.forEach((a, k) => {
    if (/^(-o|--output|-outfile|--output-document)$/i.test(a.text) && !(nameOf(program) === 'curl' && a.text === '-O') && args[k + 1]) out.push(args[k + 1].text);
    else if (/^--(output|output-document)=/.test(a.text)) out.push(a.text.split('=').slice(1).join('='));
    // `curl -fsSLo file`: the last of several letters may be the one with a value.
    else if (/^-[a-zA-Z]+o$/.test(a.text) && args[k + 1]) out.push(args[k + 1].text);
    // `wget -Ofile`
    else if (nameOf(program) === 'wget' && /^-O./.test(a.text)) out.push(a.text.slice(2));
  });
  if (url && (nameOf(program) === 'wget' || args.some((a) => /^-[a-zA-Z]*O$|^--remote-name$/.test(a.text)))) out.push(url);
  return out;
}

const sourceOf = (command) => {
  const { rest } = unwrap(command.words.filter((w) => !w.op), () => {});
  const name = rest.length ? nameOf(rest[0]) : 'another command';
  return DOWNLOADERS.has(name) ? 'the internet' : name;
};

/** Nothing in it is there to be read. */
const isAllHidden = (w) => w.hidden && !w.text.replace(/\uFFFC|\$\{[^}]*\}|\$\w+/g, '').trim();

/** Code that comes from a substitution or a variable. */
function fromElsewhere(words, found, always = false) {
  const downloads = words.some((w) => w.subs.some((s) => isOnTheWeb(s) || takeApart(s).some((c) => c.words.length && DOWNLOADERS.has(nameOf(c.words[0])))) || isOnTheWeb(w.text));
  if (downloads) found('remote', 'runs what it downloads');
  // `eval "$(ssh-agent)"` names what it runs, `eval "$x"` does not.
  else if (always ? false : words.every((w) => !w.subs.length)) found('remote', 'what it runs is only known once it runs');
  else if (words.some((w) => w.subs.some((s) => /\b(base64|xxd|openssl)\b/.test(s)))) found('remote', 'what it runs is encoded');
}

const TEXTS = /(["'`])((?:\\.|(?!\1).)*)\1/gs;

/** A program in another language, given on the command line. */
function inCode(text, found, deeper, run) {
  if (CODE_DELETES.test(text)) found('delete', 'its code deletes files');
  // What it may hand to a shell, or start by itself.
  if (/(?<!["'`\w])(system|exec\w*|spawn\w*|popen|Popen|run|call|check_call|check_output|shell_exec|passthru|do shell script)\b\s*[("'`[]|(?<!["'\w)])`/.test(text)) {
    for (const m of text.matchAll(TEXTS)) if (m[2].length > 2 && m[2].length < 5000) deeper(m[2]);
    for (const m of text.matchAll(/(?:(["'])([^"'\n]{1,200})\1\s*,\s*)?\[([^\][]{2,5000})\]/g)) {
      const list = [...m[3].matchAll(TEXTS)].map((x) => x[2]);
      // ['rm', 'x'], or 'rm', ['x']
      if (list.length > 1) run(list);
      if (m[2] && list.length) run([m[2], ...list]);
    }
  }
  for (const [re, why] of SQL.slice(0, 4)) if (re.test(text)) found('data', why);
}

// What is in our folder. A name like that behind ".terminalmcp" is ours wherever
// the line has got to by then; the folder of that name in a project has others.
const OURS = /(^|[/\s"'=:])\.terminalmcp\/(?:auth|auth-state|approvals|joined|service|config|run|undo|hub|blocked|last-block)(?:[./\s"']|$)/i;
const NOT_FOR_ALL = /(^|\/)\.terminalmcp(\/(?!(?:shots|downloads)(?:\/|$))|$)/i;
const PATH_IN = /(?:[a-zA-Z]:)?[^\s:;,=<>|&()"'`]+/g;

/** Whether it goes for the settings, the keys or the approvals of this program. */
function aboutUs(words, { found, isOwn, place }) {
  // `tar -C dir x` is about dir/x.
  const dirs = [...place.dirs, ...words.flatMap((w, k) => (/^(-C|--directory)$/.test(w.text) && words[k + 1] ? place.dirs.map((d) => posix.join(d, words[k + 1].text)) : []))];
  const names = (text) => {
    if (/^TERMINALMCP_HOME=/.test(text)) return true;
    const at = text.replace(/\\/g, '/');
    if (OURS.test(at)) return true;
    // By where it is: every path that can be made out in it.
    return (at.match(PATH_IN) ?? []).some((p) => {
      if (p.length > 4096) return false;
      const inHome = HOME_NAME.test(p);
      if ((inHome || place.lost) && NOT_FOR_ALL.test(p)) return true;
      const path = p.replace(HOME_NAME, homedir().replace(/\\/g, '/'));
      if (/^([a-zA-Z]:)?\//.test(path)) return isOwn(path);
      return dirs.some((d) => (d !== '.' || /[./]/.test(path)) && isOwn(posix.join(d, path)));
    });
  };
  for (const [k, w] of words.entries()) {
    if (!w.isLine && !w.op && names(w.text)) { found('self', 'goes for the settings and keys of TerminalMCP'); break; }
    if (/^terminalmcp$/.test(nameOf(w).replace(/\.js$/, '')) && words.slice(k + 1).some((a) => /^(setup|key|panel|unblock|service|hub|join|leave|agent|approvals)$/.test(a.text) || a.text === 'clear')) { found('self', 'goes for the settings and keys of TerminalMCP'); break; }
  }
  if (words[0] && /^(cd|chdir|pushd|popd|set-location|sl)$/.test(nameOf(words[0]))) goTo(words, place);
}

/** Follow a `cd`. Where it has been stays in the list: a bracket may end, and with it the going there. */
function goTo([first, ...args], place) {
  const target = args.find((a) => isPlain(a) && !/^\/d$/i.test(a.text));
  const text = (target?.text ?? '~').replace(/\\/g, '/').replace(HOME_NAME, homedir().replace(/\\/g, '/'));
  if (nameOf(first) === 'popd' || text === '-' || /[$%\uFFFC]/.test(text)) { place.lost = true; return; }
  const isWhole = /^([a-zA-Z]:)?\//.test(text);
  // Nobody goes that far. Then it is not known any more.
  if (place.dirs.length >= 20) { place.lost = true; return; }
  if (isWhole) place.lost = false;
  for (const dir of isWhole ? [text] : place.dirs.map((d) => posix.join(d, text))) if (!place.dirs.includes(dir)) place.dirs.push(dir);
}

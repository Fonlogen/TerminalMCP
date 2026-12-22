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

import { tmpdir } from 'node:os';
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

  const letter = (c, hidden = false) => { word ??= { text: '', hidden: false, subs: [], quoted: false }; word.text += c; if (hidden) word.hidden = true; };
  const endWord = () => { if (word) words.push(word); word = null; };
  const endCommand = (pipe = false) => {
    endWord();
    const command = words.length || input !== null ? { words, from: piped, input } : null;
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
    if (c === '&' || c === ';') { endCommand(); i++; continue; }
    // A group is its own command; `f() {` is not one.
    if (c === '(' || c === ')') { endCommand(); i++; continue; }
    if (/\s/.test(c)) { endWord(); i++; continue; }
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
const INTERPRETERS = { python: '-c', python2: '-c', python3: '-c', py: '-c', node: '-e --eval -p --print', nodejs: '-e --eval', bun: '-e --eval', deno: 'eval', perl: '-e -E', ruby: '-e', php: '-r', osascript: '-e', lua: '-e' };
const isInterpreter = (name) => Object.hasOwn(INTERPRETERS, name) || /^python\d/.test(name);
const DOWNLOADERS = set('curl wget fetch aria2c http https iwr irm invoke-webrequest invoke-restmethod');
/** Variables that hold a program by custom: "$PYTHON" x.py. */
const USUAL = /^\$\{?(PYTHON|NODE|NPM|CC|CXX|MAKE|GO|JAVA|RUBY|PIP|PHP|EDITOR|PAGER|BROWSER)\d?(:-[\w/.-]+)?\}?$/;
const KEYWORDS = set('if then else elif do while until ! { } time coproc');
/** Programs that run another one, and which of their options take a value. */
const WRAPPERS = {
  busybox: '', toybox: '', env: '-u --unset -C --chdir -S', nohup: '', nice: '-n --adjustment', ionice: '-c -n -p', setsid: '', stdbuf: '-i -o -e', time: '-f -o', command: '', builtin: '', exec: '-a',
  xargs: '-a -d -E -I -i -L -l -n -P -s --max-args --max-procs --max-lines --replace --delimiter --arg-file', parallel: '-j --jobs', watch: '-n --interval', caffeinate: '-t -w', unbuffer: '', strace: '-e -o -p -s', ltrace: '-e -o', proxychains: '-f', proxychains4: '-f',
  sudo: '-u -g -h -p -C -T -r -t -U -D -R --user --group --host --prompt --chdir', doas: '-u -C', pkexec: '--user', gsudo: '-u', chroot: '--userspec --groups', npx: '-p --package -c --call', bunx: '', pnpx: '', start: '', wsl: '-d -u --distribution --user --cd',
};
const ADMIN = set('sudo doas pkexec gsudo su runas');

const nameOf = (word) => word.text.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '').replace(/^([a-z]+)-\d[\d.]*$/, '$1');
const has = (args, ...flags) => args.some((a) => flags.includes(a.text));
/** Whether a one-letter option is there, alone or among others: -r, -fr. */
const short = (args, letters) => args.some((a) => /^-[a-zA-Z]+$/.test(a.text) && [...letters].some((l) => a.text.slice(1).includes(l)));
const plain = (args) => args.filter((a) => !a.text.startsWith('-') || a.quoted);

// What a build makes again, and what nobody keeps.
const MADE_AGAIN = set('node_modules dist build target __pycache__ .pytest_cache .mypy_cache .ruff_cache .next .nuxt .svelte-kit .turbo .parcel-cache coverage .nyc_output .gradle .tox htmlcov');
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
function unwrap(words, found) {
  let w = words;
  for (let guard = 0; guard < 30 && w.length; guard++) {
    if (!w[0].quoted && (KEYWORDS.has(w[0].text) || /^[A-Za-z_]\w*\+?=/.test(w[0].text))) { w = w.slice(1); continue; }
    const name = nameOf(w[0]);
    if (ADMIN.has(name)) found('admin', `runs as another user: ${name}`);
    if (!Object.hasOwn(WRAPPERS, name) || w[0].hidden) break;
    const valued = new Set(WRAPPERS[name].split(' '));
    let k = 1;
    while (k < w.length) {
      const t = w[k].text;
      if (t === '--') { k++; break; }
      if (/^-/.test(t)) { k += valued.has(t) ? 2 : 1; continue; }
      if ((name === 'env' || name === 'sudo') && /^\w+=/.test(t)) { k++; continue; }
      break;
    }
    if (k >= w.length) return { name, rest: [] };
    w = w.slice(k);
    if (name === 'chroot') w = w.slice(1);
  }
  // `timeout 5 rm x`: a time comes first.
  if (w.length > 1 && nameOf(w[0]) === 'timeout') {
    let k = 1;
    while (k < w.length && w[k].text.startsWith('-')) k += /^(-k|-s|--signal|--kill-after)$/.test(w[k].text) ? 2 : 1;
    return unwrap(w.slice(k + 1), found);
  }
  return { rest: w };
}

const RULES = {
  // ------------------------------------------------------------- deleting
  rm(args, found) {
    const targets = plain(args);
    if (targets.length && targets.every(isScratch)) return;
    found('delete', short(args, 'rR') || has(args, '--recursive') ? 'deletes folders and everything in them' : 'deletes files');
  },
  shred: (_, found) => found('delete', 'overwrites files so that they cannot be recovered'),
  dd(args, found) { if (args.some((a) => /^of=\/dev\/(?!null|zero|stdout|stderr|tty|fd)/.test(a.text))) found('system', 'writes straight to a disk'); },
  rsync(args, found) { if (args.some((a) => /^--(delete|remove-source)/.test(a.text))) found('delete', 'deletes what the other side does not have'); },
  robocopy(args, found) { if (args.some((a) => /^\/(mir|purge|move)$/i.test(a.text))) found('delete', 'deletes what the other side does not have'); },
  rclone(args, found) { if (/^(sync|purge|delete|deletefile|rmdirs?|cleanup)$/.test(plain(args)[0]?.text)) found('delete', 'deletes files, possibly remote ones'); },
  find(args, found, look) {
    const names = args.flatMap((a, k) => (/^-i?name$/.test(a.text) && args[k + 1] ? [args[k + 1]] : []));
    const scratch = names.length > 0 && names.every(isScratch);
    if (has(args, '-delete') && !scratch) found('delete', 'deletes everything it finds');
    args.forEach((a, k) => {
      if (!/^-(exec|execdir|ok|okdir)$/.test(a.text)) return;
      const end = args.findIndex((b, j) => j > k && (b.text === ';' || b.text === '+'));
      const inner = args.slice(k + 1, end === -1 ? undefined : end);
      // "{}" is whatever it found.
      if (scratch && inner[0] && nameOf(inner[0]) === 'rm') return;
      look(inner);
    });
  },
  // ------------------------------------------------------------------ git
  git(args, found) {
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
        if (force || has(rest, '--discard-changes', '.') || (verb === 'checkout' && has(rest, '--') && words.length)) found('git', 'throws away what is not committed');
        break;
      case 'restore': if (!(has(rest, '--staged') || short(rest, 'S')) || has(rest, '--worktree') || short(rest, 'W')) found('git', 'throws away what is not committed'); break;
      case 'branch': if (short(rest, 'D') || (force && (has(rest, '--delete') || short(rest, 'd')))) found('git', 'deletes a branch that may not be merged'); break;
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
  sc(args, found) { if (/^(stop|delete|config)$/i.test(plain(args)[0]?.text)) found('system', 'stops or changes a service'); },
  init(args, found) { if (/^[06]$/.test(args[0]?.text)) found('system', 'shuts the machine down'); },
  kill(args, found) { if (args.some((a, k) => k > 0 && a.text === '-1') || has(args, '--', '-1') && args.at(-1).text === '-1') found('system', 'ends every program there is'); },
  chmod(args, found) {
    if (!short(args, 'R') && !has(args, '--recursive')) return;
    const [mode, ...paths] = plain(args);
    if (/^0?[0-7]?[0-7][0-7][2367]$|^(?:[ugo]*[ao][ugo]*)?\+[rxX]*w/.test(mode?.text ?? '') || paths.some((p) => /^(\/|~|[a-zA-Z]:)/.test(p.text) && !isScratch(p))) found('system', 'changes who may use a whole folder');
  },
  chown(args, found) { if (short(args, 'R') || has(args, '--recursive')) found('system', 'changes who owns a whole folder'); },
  crontab(args, found) { if (short(args, 'r') || plain(args).length) found('system', 'replaces or deletes what runs on a schedule'); },
  diskutil(args, found) { if (/^(erase|partition|reformat|zero|secureerase|apfs)/i.test(plain(args)[0]?.text)) found('system', 'erases a disk'); },
  reg(args, found) { if (/^(delete|import|restore)$/i.test(plain(args)[0]?.text)) found('system', 'changes the registry'); },
  vssadmin(args, found) { if (/^delete$/i.test(plain(args)[0]?.text)) found('system', 'deletes backups'); },
  wmic(args, found) { if (args.some((a) => /^(delete|terminate)$/i.test(a.text))) found('system', 'deletes or ends something'); },
  // ----------------------------------------------------- data and outwards
  docker(args, found, look) {
    const w = plain(args).map((a) => a.text);
    const t = w.join(' ');
    if (/^volume (rm|prune)|^system prune/.test(t)) found('data', 'deletes volumes or whatever is not in use');
    else if (/^(compose )?.*\bdown\b/.test(t) && (short(args, 'v') || has(args, '--volumes'))) found('data', 'deletes the volumes as well');
    else if (w[0] === 'push') found('outward', 'publishes an image');
    if (w[0] === 'exec' || (w[0] === 'compose' && w[1] === 'exec')) inContainer(args, look);
  },
  kubectl(args, found, look) {
    const w = plain(args).map((a) => a.text);
    if (/^(delete|drain|replace)$/.test(w[0])) found('outward', 'deletes something in the cluster');
    if (w[0] === 'scale' && args.some((a, k) => /^--replicas=0$/.test(a.text) || (a.text === '--replicas' && args[k + 1]?.text === '0'))) found('outward', 'switches something in the cluster off');
    if (w[0] === 'exec') { const k = args.findIndex((a) => a.text === '--'); if (k !== -1) look(args.slice(k + 1)); }
  },
  helm(args, found) { if (/^(uninstall|delete|rollback)$/.test(plain(args)[0]?.text)) found('outward', 'removes something from the cluster'); },
  terraform(args, found) { if (/^(apply|destroy|import|taint)$/.test(plain(args)[0]?.text) || plain(args).slice(0, 2).map((a) => a.text).join(' ') === 'state rm') found('outward', 'changes real infrastructure'); },
  pulumi(args, found) { if (/^(up|update|destroy)$/.test(plain(args)[0]?.text)) found('outward', 'changes real infrastructure'); },
  gh(args, found) {
    const [a, b] = plain(args).map((x) => x.text);
    if (/^(delete|archive|rename)$/.test(b) || (a === 'pr' && b === 'merge') || (a === 'release' && /^(create|edit|upload)$/.test(b)) || (a === 'repo' && b === 'edit')) found('outward', `${a} ${b} on GitHub`);
    if (a === 'api' && args.some((x, k) => /^(-X|--method)$/.test(x.text) && /^(DELETE|PUT|PATCH)$/i.test(args[k + 1]?.text) || /^(-X|--method=)(DELETE|PUT|PATCH)$/i.test(x.text))) found('outward', 'changes or deletes something on GitHub');
  },
  redis(args, found) { if (args.some((a) => /^flush(all|db)$/i.test(a.text))) found('data', 'empties a database'); },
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
alias('podman nerdctl docker-compose', 'docker');
alias('tofu terragrunt', 'terraform');
alias('oc', 'kubectl');
alias('redis-cli valkey-cli', 'redis');
const RELEASES = /^(deploy|publish|release|ship)([:._-]|$)/;
alias('make just task rake', (args, found) => { if (plain(args).some((a) => RELEASES.test(a.text))) found('outward', 'by its name, publishes or deploys something'); });
alias('npm pnpm yarn bun', (args, found) => { const w = plain(args).map((a) => a.text); if (RELEASES.test(/^run(-script)?$/.test(w[0]) ? w[1] : '') || (args.name === 'yarn' && /^deploy/.test(w[0]))) found('outward', 'by its name, publishes or deploys something'); if (/^(publish|unpublish|deprecate|owner|access)$/.test(w[0]) || (w[0] === 'npm' && w[1] === 'publish')) found('outward', 'publishes or changes a package'); });
alias('cargo', (args, found) => { if (/^(publish|yank|owner)$/.test(plain(args)[0]?.text)) found('outward', 'publishes a package'); });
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

function inContainer(args, look) {
  // `exec [options] <container> <command…>`
  const k = args.findIndex((a) => a.text === 'exec');
  let j = k + 1;
  while (j < args.length && args[j].text.startsWith('-')) j += /^(-e|-u|-w|--env|--user|--workdir|--index)$/.test(args[j].text) ? 2 : 1;
  look(args.slice(j + 1));
}

const SQL = [
  [/\bdrop\s+(table|database|schema|view|index|user|role|collection|keyspace)\b/i, 'drops a table or a database'],
  [/\btruncate\s+(table\s+)?["`\w]/i, 'empties a table'],
  [/\bdelete\s+from\s+[\w."`]+\s*(;|$)/i, 'deletes every row of a table'],
  [/\.(dropDatabase|drop|deleteMany\(\s*\{\s*\})\s*\(?/, 'drops or empties a collection'],
];
const SQL_CLIENTS = set('psql mysql mariadb sqlite3 sqlcmd mongosh mongo cqlsh clickhouse-client duckdb usql');
const FRAMEWORKS = /\b(db:(drop|reset|wipe|purge|schema:load)|migrate:(fresh|reset|refresh)|migrate\s+reset|schema:drop|database:drop)\b|--force-reset\b|--accept-data-loss\b/;
const CODE_DELETES = /\b(rmtree|removedirs|rmdirSync|rmSync|unlinkSync|rimraf|FileUtils\.rm\w*|unlink(?=\s*[("' $])|fs(?:\.promises|p)?\.(?:rm|unlink|rmdir))\b|\bos\.(remove|unlink|rmdir)\b|\.unlink\(|\bshutil\.rmtree\b/;

const wordOf = (text) => ({ text: String(text), hidden: false, subs: [], quoted: false });

/**
 * What a command is worth asking about: [{ kind, why }], each kind once.
 *
 * `command` is a line for a shell, or a list: a program and its arguments,
 * which no shell gets to see. `shell` is the one the line goes to, as
 * [program, ...flags]; `stdin` is what is typed into it, `typed` says that the
 * line itself is, into who knows what. `isOwn` says of a path whether it leads
 * to one of our own files.
 */
export function dangersOf(command, { shell = null, stdin = null, typed = false, isOwn = () => false, windows = process.platform === 'win32' } = {}) {
  const out = new Map();
  const found = (kind, why) => { if (!out.has(kind)) out.set(kind, why); };
  // What was downloaded in this very line, to see it being run.
  const ctx = { found, windows, depth: 0, isOwn, fetched: new Set(), place: { isHome: false } };
  const input = stdin === null || stdin === undefined ? null : String(stdin);
  const length = (Array.isArray(command) ? command.join(' ') : String(command)).length + (input?.length ?? 0);
  if (length > MAX_LENGTH) found('remote', 'is too long to be looked through');
  else if (Array.isArray(command)) lookAt([{ words: command.map(wordOf), from: null, input }], ctx);
  else if (shell) {
    const name = nameOf(wordOf(shell[0]));
    // The line itself is taken apart below, so as a word it says nothing.
    lookAt([{ words: [...shell.map(wordOf), { ...wordOf(command), isLine: !isInterpreter(name) }], from: null, input }], ctx);
    // And as what it is, for a shell that nobody has heard of, or one that gets
    // it as a file. Twice the same finding is one.
    if (isInterpreter(name)) inCode(String(command), found, (text) => lookAt(takeApart(text, { windows: false }), { ...ctx, depth: 1 }));
    else {
      const commands = takeApart(String(command), { windows: name === 'cmd' || POWERSHELLS.has(name) });
      if (input !== null) for (const c of commands) if (!c.from) c.input ??= input;
      lookAt(commands, ctx);
    }
  }
  else {
    const commands = takeApart(String(command), { windows });
    // The first one to read gets it, and which that is does not show.
    if (input !== null) for (const c of commands) if (!c.from) c.input ??= input;
    lookAt(commands, ctx);
    if (typed) inCode(String(command), found, (text) => lookAt(takeApart(text, { windows }), { ...ctx, depth: 1 }));
  }
  return [...out].map(([kind, why]) => ({ kind, why }));
}

function lookAt(commands, ctx) {
  const { found, windows, depth, isOwn, place } = ctx;
  if (depth > MAX_DEPTH) { found('remote', 'is nested too deep to be looked through'); return; }
  // Another shell has other rules, and what is typed into the outer one goes there.
  const deeper = (text, { win = windows, input = null } = {}) => {
    const inner = takeApart(text, { windows: win });
    if (input !== null) for (const c of inner) if (!c.from) c.input ??= input;
    lookAt(inner, { ...ctx, windows: win, depth: depth + 1 });
  };

  for (const command of commands) {
    const { words, from, input } = command;
    for (const w of words) for (const sub of w.subs) deeper(sub);

    // Where its output goes is not an argument.
    const args = [];
    let given = input;
    let reads = from;
    const into = [];
    const files = [];
    for (let k = 0; k < words.length; k++) {
      if (!words[k].op) { args.push(words[k]); continue; }
      const target = words[++k];
      if (target && words[k - 1].text !== '<<<') files.push(target);
      if (words[k - 1].text === '<<<' && target) given = (given ?? '') + target.text;
      // `bash < <(curl …)` is `curl … | bash`.
      else if (words[k - 1].text === '<' && target?.fromCommand) reads = takeApart(target.subs[0], { windows }).at(-1) ?? null;
      else if (target && /^>/.test(words[k - 1].text)) into.push(target.text);
      if (target && /^>/.test(words[k - 1].text) && /^\/dev\/(sd|hd|nvme|vd|xvd|disk|mmcblk|mapper)/.test(target.text)) found('system', 'writes straight to a disk');
    }
    // What is only printed is not gone for; where it is printed to is.
    aboutUs([...(args.length && /^(echo|printf|write-output|write-host)$/.test(nameOf(args[0])) ? args.slice(0, 1) : args), ...files], found, isOwn, place);
    // Inside a substitution, the names are the same.
    const simple = (list) => {
      const { name: wrapper, rest } = unwrap(list, found);
      if (!rest.length) {
        if (from && (wrapper === 'sudo' || wrapper === 'env')) return;
        return;
      }
      if (DOWNLOADERS.has(nameOf(rest[0]))) for (const file of [...into, ...savedBy(rest)]) ctx.fetched.add(posix.normalize(file));
      one(rest, { ...ctx, from: reads, given, deeper, simple });
    };
    simple(args);
  }
}

/** One program with its arguments. */
function one(rest, { found, from, given, deeper, simple, fetched }) {
  const [first, ...args] = rest;
  const name = nameOf(first);
  args.name = name;

  const isFetched = (w) => Boolean(w) && fetched.has(posix.normalize(w.text));
  if (isFetched(first) || ((SHELLS.has(name) || isInterpreter(name) || name === 'source' || name === '.') && isFetched(args.find((a) => !a.text.startsWith('-'))))) {
    found('remote', 'runs what it has just downloaded');
    return;
  }
  // `source <(tool completion bash)` is how tools are set up; from the internet it is something else.
  if ((name === 'source' || name === '.') && args[0]?.fromCommand) { fromElsewhere(args.slice(0, 1), found, true); return; }

  // `$CMD x`: what that is shows when it runs. `$HOME/bin/x` is a place.
  if ((first.hidden || first.text.includes(SOMETHING)) && !first.text.includes('/') && !USUAL.test(first.text)) { found('remote', 'what it runs is only known once it runs'); return; }

  const source = from ? sourceOf(from) : null;
  if (SHELLS.has(name) || POWERSHELLS.has(name) || name === 'cmd' || name === 'su') {
    const isPower = POWERSHELLS.has(name);
    if (isPower && args.some((a) => /^-e(nc(odedcommand)?|c)?$/i.test(a.text))) { found('remote', 'its command is encoded'); return; }
    const flag = args.findIndex((a) => (name === 'cmd' ? /^\/[ck]$/i.test(a.text) : isPower ? /^-c(ommand)?$/i.test(a.text) : /^-[a-zA-Z]*c$/.test(a.text) || a.text === '--command'));
    if (flag !== -1) {
      const code = isPower || name === 'cmd' ? args.slice(flag + 1) : args.slice(flag + 1, flag + 2);
      if (code.length && code.every(isAllHidden)) fromElsewhere(code, found);
      else deeper(code.map((c) => c.text).join(' '), { win: isPower || name === 'cmd', input: given });
      return;
    }
    if (name === 'su') return;
    const script = args.find((a) => !a.text.startsWith('-') || a.text === '-');
    if (script?.fromCommand) { fromElsewhere([script], found, true); return; }
    if (!script || script.text === '-' || args.some((a) => a.text === '-s')) {
      if (given) deeper(given, { win: isPower || name === 'cmd' });
      else if (source) found('remote', `runs whatever comes out of ${source}`);
    }
    return;
  }

  if (name === 'eval' || name === 'invoke-expression' || name === 'iex') {
    if (source && !args.length) { found('remote', `runs whatever comes out of ${source}`); return; }
    if (args.length && args.every(isAllHidden)) fromElsewhere(args, found);
    else deeper(args.map((a) => a.text).join(' '));
    return;
  }

  if (name === 'nix-shell' || name === 'nix') {
    const k = args.findIndex((a) => /^(--run|--command|-c)$/.test(a.text));
    if (k !== -1) deeper(args.slice(k + 1).map((a) => a.text).join(' '));
    return;
  }

  if (isInterpreter(name)) {
    const flags = (INTERPRETERS[name] ?? '-c').split(' ');
    const k = args.findIndex((a) => flags.includes(a.text));
    const code = k !== -1 ? args[k + 1]?.text : !args.some((a) => !a.text.startsWith('-')) ? given : null;
    if (code) inCode(code, found, deeper);
    else if (k === -1 && source && !args.some((a) => !a.text.startsWith('-'))) found('remote', `runs whatever comes out of ${source}`);
    if (FRAMEWORKS.test(args.map((a) => a.text).join(' ')) || (/manage\.py$/.test(args[0]?.text) && args[1]?.text === 'flush')) found('data', 'drops or empties a database');
    return;
  }

  if (name === 'ssh') {
    let k = 0;
    while (k < args.length && args[k].text.startsWith('-')) k += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k].text) ? 2 : 1;
    if (args.length > k + 1) deeper(args.slice(k + 1).map((a) => a.text).join(' '));
    else if (given) deeper(given);
    return;
  }
  if (name === 'start-process' && args.some((a) => /^runas$/i.test(a.text))) found('admin', 'runs with administrator rights');
  if (/^mkfs(\.|$)/.test(name) || /^newfs/.test(name)) found('system', 'erases a disk');

  const all = args.map((a) => a.text).join(' ');
  if (SQL_CLIENTS.has(name)) {
    const read = [all, given ?? '', from?.words.map((w) => w.text).join(' ') ?? ''];
    for (const [re, why] of SQL) if (read.some((t) => re.test(t))) found('data', why);
  }
  if (FRAMEWORKS.test(all) && all.length < 2000) found('data', 'drops or empties a database');

  const rule = Object.hasOwn(RULES, name) ? RULES[name] : null;
  rule?.(args, found, simple);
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
  const downloads = words.some((w) => w.subs.some((s) => takeApart(s).some((c) => c.words.length && DOWNLOADERS.has(nameOf(c.words[0])))));
  if (downloads) found('remote', 'runs what it downloads');
  // `eval "$(ssh-agent)"` names what it runs, `eval "$x"` does not.
  else if (always ? false : words.every((w) => !w.subs.length)) found('remote', 'what it runs is only known once it runs');
  else if (words.some((w) => w.subs.some((s) => /\b(base64|xxd|openssl)\b/.test(s)))) found('remote', 'what it runs is encoded');
}

/** A program in another language, given on the command line. */
function inCode(code, found, deeper) {
  if (CODE_DELETES.test(code)) found('delete', 'its code deletes files');
  // What it may hand to a shell.
  if (/\b(system|exec|execSync|spawn|spawnSync|popen|Popen|subprocess|run|check_call|check_output|shell_exec|passthru|do shell script)\b|`/.test(code)) {
    for (const m of code.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/gs)) if (m[2].length > 2 && m[2].length < 5000) deeper(m[2]);
  }
  for (const [re, why] of SQL.slice(0, 3)) if (re.test(code)) found('data', why);
}

// What is in our folder. A name like that behind ".terminalmcp" is ours wherever
// the line has got to by then; the folder of that name in a project has others.
const OURS = '(?:auth|auth-state|approvals|joined|service|config|run|undo|hub|blocked|last-block)';
const AT_HOME = /^(~|\$\{?HOME\}?|%USERPROFILE%|\$env:USERPROFILE|\$\{?USERPROFILE\}?)?$/i;
const PATH_IN = /(?:[a-zA-Z]:)?[^\s:;,=<>|&()"'`]*/g;

/** Whether it goes for the settings, the keys or the approvals of this program. */
function aboutUs(words, found, isOwn, place) {
  const why = 'goes for the settings and keys of TerminalMCP';
  const names = (text) => {
    const at = text.replace(/\\/g, '/');
    if (/^TERMINALMCP_HOME=/.test(text)) return true;
    // In the home folder, by whatever name that goes.
    const m = /(^|[^\w.-])(~|\$\{?HOME\}?|%USERPROFILE%|\$env:USERPROFILE|\$\{?USERPROFILE\}?)\/\.terminalmcp(\/(?!(?:shots|downloads)(?:\/|$))|$|[\s"':;,)])/i;
    if (m.test(at) || new RegExp(`(^|[/\\s"'=:])\\.terminalmcp/${OURS}(?:[./\\s"']|$)`, 'i').test(at)) return true;
    if (place.isHome && /^(\.\/)?\.terminalmcp(\/(?!(shots|downloads)(\/|$))|$)/i.test(at)) return true;
    // Or by where it is: every path that can be made out in it.
    return (text.match(PATH_IN) ?? []).some((p) => p.length > 1 && p.length < 4096 && /[\\/.]/.test(p) && isOwn(p));
  };
  for (const [k, w] of words.entries()) {
    if (!w.isLine && names(w.text)) { found('self', why); return; }
    if (/^terminalmcp$/.test(nameOf(w).replace(/\.js$/, '')) && words.slice(k + 1).some((a) => /^(setup|key|panel|unblock|service|hub|join|leave|agent|approvals)$/.test(a.text) || a.text === 'clear')) { found('self', why); return; }
  }
  if (words[0] && /^(cd|pushd|set-location)$/.test(nameOf(words[0]))) place.isHome = AT_HOME.test(words[1]?.text ?? '');
}

// What a shell session consists of, for each kind of shell.
//
// A session is not a shell that is kept running. Every command is a process of
// its own, as it always is — with its own time limit, its own stdin, and
// nothing left behind when it is stopped. What goes from one to the next is the
// state: the folder, the variables, functions, aliases and options. A wrapper
// around the command puts it in place before, and says at the end what has
// become of it.
//
// It goes in through the environment, which only this account can read, and
// comes out through a pipe. There are secrets among the variables, and they are
// not written to the disk for this. (Windows has no such pipe. There it comes
// out as a file in a private folder, deleted as soon as it has been read.)

/** One word for a shell of the Unix kind, whatever is in it. */
export const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

/** Shell code, where `@{` stands for what would otherwise end the quotes here. */
const sh = (strings, ...values) => String.raw(strings, ...values).replaceAll('@{', '${');

// Of the shell that happens to run and not of the session, or handed over some
// other way. By their full names: what somebody calls EPOCHS or USER_ID is theirs.
const PASSING = [
  'PWD', 'OLDPWD', 'SHLVL', '_', 'PPID', 'RANDOM', 'SRANDOM', 'SECONDS', 'EPOCHREALTIME', 'EPOCHSECONDS', 'LINENO', 'UID', 'EUID', 'DIRSTACK', 'FUNCNAME', 'GROUPS',
  'HISTCMD', 'PIPESTATUS', 'SHELLOPTS', 'COPROC', 'ERRNO', 'KSH_VERSION', 'COMP_CWORD', 'COMP_KEY', 'COMP_LINE', 'COMP_POINT', 'COMP_TYPE', 'COMP_WORDS',
  'BASH', 'BASHOPTS', 'BASHPID', '_AST_FEATURES',
  ...['ALIASES', 'ARGC', 'ARGV', 'ARGV0', 'CMDS', 'COMMAND', 'EXECUTION_STRING', 'LINENO', 'LOADABLES_PATH', 'MONOSECONDS', 'REMATCH', 'SOURCE', 'SUBSHELL', 'TRAPSIG', 'VERSINFO', 'VERSION'].map((n) => `BASH_${n}`),
];
const SKIP = `__tmcp*|__TMCP*|${PASSING.join('|')}`;

// What comes back is a list of [what, text], each ended by a NUL, which nothing
// in it can contain:
//   p folder   P folder before   v NAME=value   e NAME (exported)
//   d declarations: of the variable named before, or of its own
//   f name, then its definition   x exported functions
//   a aliases   s, o options   l what could not be put back at the start
// The last one is "end": without it, it is not all there. The first command of a
// session says it twice, and ahead of it all how things are in a shell that has
// just started ("end", "base"): what the files of the user have put there is
// nothing that somebody has done in the session.

/** For each: run in the shell itself, writing to >&$__tmcp_out. Quoted, since only one of the shells has to make sense of it. */
const SAVE = {
  bash: sh`
    __tmcp_s=$(builtin shopt -p); builtin shopt -u nocasematch extdebug
    builtin printf 'k\0bash\0'
    if [[ $__tmcp_j ]]; then builtin printf 'v\0IFS=%s\0d\0' "$__tmcp_i"; builtin declare -p IFS; else builtin printf 'd\0unset IFS'; fi 2>/dev/null; builtin printf '\0'
    IFS='
'
    for __tmcp_n in $(builtin compgen -e); do builtin printf 'e\0%s\0' "$__tmcp_n"; done
    for __tmcp_n in $(builtin compgen -v); do
      case $__tmcp_n in ${SKIP}|IFS) continue;; esac
      builtin printf 'v\0%s=%s\0d\0' "$__tmcp_n" "@{!__tmcp_n}"; builtin declare -p "$__tmcp_n" 2>/dev/null; builtin printf '\0'
    done
    for __tmcp_n in $(builtin compgen -A function); do case $__tmcp_n in __tmcp*) ;; *) builtin printf 'f\0%s\0' "$__tmcp_n"; builtin declare -f "$__tmcp_n"; builtin printf '\0';; esac; done
    builtin printf 'x\0'; builtin declare -F; builtin printf '\0a\0'; builtin alias -p; builtin printf '\0s\0'; builtin printf '%s\n' "$__tmcp_s"; builtin umask -p; builtin printf '\0s\0'
    __tmcp_n=@{#DIRSTACK[@]}
    while [[ $__tmcp_n -gt 1 ]]; do __tmcp_n=$((__tmcp_n-1)); builtin printf 'builtin pushd -n -- %q >/dev/null\n' "@{DIRSTACK[$__tmcp_n]}"; done
    builtin printf '\0'`,
  zsh: sh`
    builtin zmodload zsh/parameter
    builtin printf 'k\0zsh\0'
    [[ $__tmcp_j ]] || builtin printf 's\0unset IFS\0'
    for __tmcp_n in @{(k)parameters}; do
      case $__tmcp_n in (${SKIP}|argv|status|signals|TTY|HISTCMD|TRY_BLOCK*|EGID|GID|USERNAME|ZSH_(ARGZERO|EVAL_CONTEXT|EXECUTION_STRING|NAME|PATCHLEVEL|SCRIPT|SUBSHELL|VERSION)) continue;; esac
      case @{parameters[$__tmcp_n]} in (*export*) builtin printf 'e\0%s\0' "$__tmcp_n";; esac
      case @{parameters[$__tmcp_n]} in
        (*special*) case $__tmcp_n in (IFS|fpath|cdpath|WORDCHARS|LINES|COLUMNS|PS1|HISTSIZE|SAVEHIST) ;; (*) [[ @{parameters[$__tmcp_n]} == *export* ]] && builtin printf 'v\0%s=%s\0' "$__tmcp_n" "@{@{(P)__tmcp_n}//$'\0'/}"; continue;; esac;;
        (*local*) continue;;
      esac
      builtin printf 'v\0%s=%s\0d\0' "$__tmcp_n" "@{@{(P)__tmcp_n}//$'\0'/}"; builtin typeset -p -- "$__tmcp_n" 2>/dev/null; builtin printf '\0'
    done
    for __tmcp_n in @{(k)functions}; do case $__tmcp_n in (__tmcp*) ;; (*) builtin printf 'f\0%s\0' "$__tmcp_n"; builtin typeset -f -- "$__tmcp_n"; builtin printf '\0';; esac; done
    builtin printf 'a\0'; builtin alias -L; builtin alias -sL; builtin printf '\0s\0umask %s\0' "$(builtin umask)"`,
  // dash, busybox, ksh, mksh: what POSIX has, and functions where there is a way to print them.
  sh: sh`
    IFS=' 	
'
    if [ "@{KSH_VERSION-}" ]; then command printf 'k\0ksh\0'; else command printf 'k\0sh\0'; fi
    command export -p | while IFS= read -r __tmcp_l; do
      __tmcp_l=@{__tmcp_l#export }; __tmcp_l=@{__tmcp_l#typeset -x }; __tmcp_l=@{__tmcp_l#declare -x }; __tmcp_n=@{__tmcp_l%%=*}
      case $__tmcp_n in ''|[0-9]*|*[!A-Za-z0-9_]*) ;; *) command printf 'e\0%s\0' "$__tmcp_n";; esac
    done
    __tmcp_p=
    command set | while IFS= read -r __tmcp_l; do
      case $__tmcp_l in [A-Za-z_]*=*) ;; *) continue;; esac
      __tmcp_n=@{__tmcp_l%%=*}
      # mksh has a line for each element of a list.
      [ "@{KSH_VERSION-}" ] && __tmcp_n=@{__tmcp_n%%\[*}
      [ "$__tmcp_n" = "$__tmcp_p" ] && continue
      __tmcp_p=$__tmcp_n
      case $__tmcp_n in *[!A-Za-z0-9_]*|${SKIP}|IFS) continue;; esac
      case "@{KSH_VERSION-}:$__tmcp_n" in *MIRBSD*:KSH?ID|*MIRBSD*:KSHEGID|*MIRBSD*:KSH_MATCH|*MIRBSD*:PGRP|*MIRBSD*:USER_ID) continue;; esac
      if [ "@{KSH_VERSION-}" ]; then
        eval "command printf 'v\\0%s=%s\\0d\\0' \"\$__tmcp_n\" \"\@{$__tmcp_n-}\""; command typeset -p "$__tmcp_n" 2>/dev/null; command printf '\0'
      else
        eval "[ \"\@{$__tmcp_n+x}\" ] && command printf 'v\\0%s=%s\\0' \"\$__tmcp_n\" \"\@{$__tmcp_n}\""
      fi
    done
    if [ "$__tmcp_j" ]; then command printf 'v\0IFS=%s\0' "$__tmcp_i"; else command printf 's\0unset IFS\0'; fi
    if [ "@{KSH_VERSION-}" ]; then
      # One by one: ksh does not always put a line break between two.
      for __tmcp_n in $(command typeset +f); do
        __tmcp_n=@{__tmcp_n%%\(*}
        case $__tmcp_n in __tmcp*) continue;; esac
        command printf 'f\0%s\0' "$__tmcp_n"; command typeset -f "$__tmcp_n"; command printf '\0'
      done
    fi
    command printf 'a\0'; alias; command printf '\0s\0umask %s\0' "$(umask)"`,
};

// All of it is read before the state is in place, so that no alias of the
// user's finds its way into it. (Hence the braces around the second half.)
//
// The pipe is moved out of the way of the command. Not to a number between 3
// and 20: these are the ones that people use, and the shells do as well to put
// something aside. What the command starts could write to it, but does not
// know of it; whoever reads it does not wait for the end of it. Only dash and
// its like cannot name a number above 9; they close it for as long as the
// command runs. mksh has 9 for it.
const wrapper = (chunks) => sh`
__tmcp_b=command; [ "@{ZSH_VERSION-}" ] && __tmcp_b=builtin
__tmcp_out=3
__tmcp_done=
__tmcp_lost=
__tmcp_ok=
__tmcp_first=
__tmcp_save() {
  __tmcp_f=$-; __tmcp_i=@{IFS-}; __tmcp_j=@{IFS+x}
  if [ "@{ZSH_VERSION-}" ]; then __tmcp_o=$(builtin setopt); builtin emulate -L zsh; else __tmcp_o=$($__tmcp_b set +o 2>/dev/null); fi
  $__tmcp_b set +euxvf
  # These two have a number of ours that the command can have used all the same.
  case $__tmcp_out@{__tmcp_file-} in 9|187)
    [ -S /dev/fd/$__tmcp_out ] || return 0
    [ /dev/fd/$__tmcp_out -ef /dev/fd/1 ] && return 0
    [ /dev/fd/$__tmcp_out -ef /dev/fd/2 ] && return 0
  esac
  {
    $__tmcp_b printf 'p\0%s\0P\0%s\0l\0%s\0' "$PWD" "@{OLDPWD-}" "$__tmcp_lost"
    if [ "@{BASH_VERSION-}" ]; then eval "$__tmcp_bash"; elif [ "@{ZSH_VERSION-}" ]; then eval "$__tmcp_zsh"; else eval "$__tmcp_sh"; fi
    $__tmcp_b printf 'o\0%s\0-\0%s\0end\0' "$__tmcp_o" "$__tmcp_f"
  } >&$__tmcp_out
}
__tmcp_end() { __tmcp_r=$1; [ "$__tmcp_done" ] || { __tmcp_done=1; __tmcp_save; }; exit "$__tmcp_r"; }
__tmcp_bash=${quote(SAVE.bash)}
__tmcp_zsh=${quote(SAVE.zsh)}
__tmcp_sh=${quote(SAVE.sh)}
if [ "@{BASH_VERSION-}" ]; then
  eval '{ exec 187>&3; } 2>/dev/null && { __tmcp_out=187; exec 3>&-; }'
elif [ "@{ZSH_VERSION-}" ]; then
  eval 'exec {__tmcp_out}>&3 3>&-'
elif [ "@{KSH_VERSION-}" ]; then
  case $KSH_VERSION in *MIRBSD*|*PD*) exec 9>&3 3>&-; __tmcp_out=9;; *) eval 'exec {__tmcp_out}>&3 3>&-';; esac
fi
trap '{ __tmcp_end "$?"; } 2>/dev/null' EXIT
{
eval "${chunks.map((c) => `$${c}`).join('')}"
$__tmcp_b unset ${chunks.join(' ')}
if [ ! "$__tmcp_ok" ]; then
  $__tmcp_b printf '%s\n' 'TerminalMCP could not put this session back together, so the command was not run. Start a new one.' >&2
  __tmcp_done=1; exit 125
fi
[ "$__tmcp_first" ] && ( __tmcp_save; $__tmcp_b printf 'base\0' >&$__tmcp_out ) 2>/dev/null
if [ "$__tmcp_out" = 3 ]; then :; \eval "$__tmcp_c" 3>&-; else :; \eval "$__tmcp_c"; fi
{ __tmcp_end "$?"; } 2>/dev/null
}
`;

/** Options that would show, or end it early, if they were on before the command itself. */
const LOUD = /errexit|nounset|xtrace|verbose|noexec|noglob|^set -[a-z-]*[euxvf]/;

const bare = () => Object.create(null);

const unix = {
  /**
   * The text that puts the state in place, and says what the command is. `env`
   * is what the call adds to it: it comes last, and stays.
   */
  before(state, command, env = {}, { name = '' } = {}) {
    // At the end of what there is, most take it for itself, and `eval` for more to come.
    const text = name !== 'zsh' && /(?<!\\)(?:\\\\)*\\$/.test(command) ? `${command}\\` : command;
    if (!state) return `__tmcp_c=${quote(text)}\n__tmcp_first=1\n__tmcp_ok=1`;
    const { kind, declared = [], functions = {}, exportedFunctions = [], aliasText = '', settings = [], options = [] } = state;
    const [isBash, isZsh] = [kind === 'bash', kind === 'zsh'];
    const quiet = options.filter((o) => !LOUD.test(o)).map((o) => `${o} 2>/dev/null`);
    // Off is how they are anyway.
    const loud = options.filter((o) => LOUD.test(o) && !/noexec|^set \+o/.test(o));
    return [
      // Where `cd -` leads: zsh does not take that from the environment.
      ...(isZsh && state.before && state.cwd ? [`builtin cd -q -- ${quote(state.before)} 2>/dev/null; builtin cd -q -- ${quote(state.cwd)}`] : []),
      ...(isZsh ? ['builtin setopt noaliases'] : quiet),
      ...(isBash ? [settings.join('\n'), 'builtin shopt -u expand_aliases'] : settings),
      ...declared,
      ...Object.entries(env).filter(([n]) => NAME.test(n)).map(([n, v]) => `$__tmcp_b export ${n}=${quote(v)} 2>/dev/null`),
      // They were written while this was on, or it makes no difference to them.
      ...(isBash ? ['builtin shopt -s extglob'] : []),
      // Each by itself: one that cannot be read must not take the others with it.
      ...Object.entries(functions).map(([n, body]) => `$__tmcp_b eval ${quote(body)} || __tmcp_lost="$__tmcp_lost "${quote(n)}`),
      ...exportedFunctions.map((n) => `builtin export -f ${quote(n)}`),
      // Now, or they would find their way into the functions.
      ...(isBash ? [...settings.flatMap((l) => l.split('\n')).filter((l) => /\bextglob$/.test(l)), 'builtin shopt -s expand_aliases'] : []),
      ...(isZsh ? ['builtin setopt aliases', ...quiet] : []),
      aliasText,
      `__tmcp_c=${quote(loud.length ? `${loud.join('; ')}\n${text}` : text)}`,
      '__tmcp_ok=1',
    ].filter(Boolean).join('\n');
  },

  quote,

  wrap: (chunks) => wrapper(chunks),

  read(parts) {
    let state = nothing();
    let base = null;
    let flags = '';
    let last = null;
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [what, text] = [parts[i], parts[i + 1]];
      // It is said before the command runs. Whoever says it once more is not us.
      if (what === 'end' && base) return null;
      if (what === 'end') { base = madeOf(state, flags); state = nothing(); continue; }
      if (what === 'k') state.kind = text;
      else if (what === 'p') state.cwd = text;
      else if (what === 'P') state.before = text;
      else if (what === 'l') state.lost = text.split(' ').filter(Boolean);
      else if (what === 'e') { if (!PASSING.includes(text)) state.exported.push(text); } else if (what === 'v') { last = text.slice(0, text.indexOf('=')); state.variables[last] = text.slice(last.length + 1); continue; } else if (what === 'd') {
        if (text.trim()) state.declared.push(text.trimEnd());
        if (last && text.trim()) state.declarations[last] = text.trimEnd();
      } else if (what === 'f') { state.functions[text] = parts[i + 2]; i++; } else if (what === 'x') state.exportedFunctions = [...text.matchAll(/^declare -\w*x\w* (\S+)$/gm)].map((m) => m[1]).filter((n) => !n.startsWith('__tmcp'));
      else if (what === 'a') state.aliasText = text;
      else if (what === 's') { if (text.trim()) state.settings.push(...text.trim().split('\n').filter((l) => !/expand_aliases|-u compat\d/.test(l)).map((l) => l.replace(/^(?=(shopt|umask) )/, state.kind === 'bash' ? 'builtin ' : ''))); } else if (what === 'o') state.options = text.trim().split('\n').filter(Boolean);
      else if (what === '-') flags = text;
      last = null;
    }
    // Something has kept it from saying the rest.
    return state.kind ? Object.assign(madeOf(state, flags), base && { base }) : null;
  },
};

const nothing = () => ({
  kind: null, cwd: null, variables: bare(), exported: [], declared: [], declarations: bare(), functions: bare(), exportedFunctions: [],
  aliasText: '', aliases: bare(), endings: bare(), settings: [], options: [], lost: [],
});

/** What follows from what has been said. */
function madeOf(state, flags) {
  // What has not said how it is declared: all of them in the simple shells, PATH and its like in zsh.
  for (const [n, v] of Object.entries(state.variables)) {
    if (state.declarations[n]) continue;
    if (state.kind === 'sh' || state.kind === 'ksh') state.declared.push(`${n}=${quote(v)}`);
    else if (state.kind === 'zsh' && state.exported.includes(n)) state.declared.push(`export ${n}=${quote(v)}`);
  }
  if (state.kind === 'sh' || state.kind === 'ksh') state.aliasText = state.aliasText.replace(/^(?=[\w.,:@%+-]+=)/gm, 'alias ');
  // By name, for whoever wants to know what one of them stands for.
  for (const [, how, name, value] of state.aliasText.matchAll(/^alias ((?:-\w+ )*)(?:-- )?((?:'[^']*'|\\.|[^\s='\\])+)=((?:\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|\\[\s\S]|[^\s'\\])*)/gm)) (/s/.test(how) ? state.endings : state.aliases)[unquoted(name)] = unquoted(value);
  if (state.kind === 'zsh') state.options = state.options.filter((o) => !/^(no)?(monitor|interactive|zle|shinstdin|login|privileged|singlecommand|rcs|globalrcs|aliases)$/.test(o)).map((o) => `builtin setopt ${o}`);
  // Some clear this one where they are asked for the others.
  if (state.kind !== 'zsh' && flags.includes('e') && !state.options.some((o) => /errexit/.test(o) && !o.startsWith('set +'))) state.options.push('set -o errexit');
  return state;
}

const NAME = /^[A-Za-z_]\w*$/;

/** What a shell would make of a word it has printed itself. */
const unquoted = (word) => word.replace(/\$'((?:\\[\s\S]|[^'\\])*)'|'([^']*)'|\\([\s\S])/g, (_, c, plain, one) => (
  c !== undefined ? c.replace(/\\([\s\S])/g, (__, x) => ({ n: '\n', t: '\t', r: '\r', e: '\x1b' })[x] ?? x) : plain ?? one
));

/** Whether what came back is whole, as a list. Null when it is not. */
export function partsOf(text) {
  const parts = text.split('\0');
  return parts.at(-1) === '' && parts.at(-2) === 'end' ? parts.slice(0, -2) : null;
}

/** The pieces of a text that fit into a variable of the environment each. */
export function chunksOf(text) {
  const out = {};
  // Characters of up to three bytes; Linux takes 128 KB in one.
  for (let i = 0, n = 0; i < text.length || n === 0; n++) {
    let end = Math.min(text.length, i + 40000);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    out[`__TMCP_${n}`] = text.slice(i, end);
    i = end;
  }
  return out;
}

// -------------------------------------------------------------------- fish

const fishQuote = (text) => `'${String(text).replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

const fish = {
  before(state, command, env = {}) {
    const run = [`set -g __tmcp_c ${fishQuote(command)}`, 'set -g __tmcp_ok 1'];
    if (!state) return ['set -g __tmcp_first 1', ...run].join('\n');
    return [
      // For `cd -`, which looks at this.
      'set -g __fish_cd_direction prev',
      // PATH last: where fish_user_paths is set, fish puts that in front of it.
      ...state.settings, ...state.declared.filter((l) => !/^set -gx? PATH /.test(l)), ...state.declared.filter((l) => /^set -gx? PATH /.test(l)),
      ...Object.entries(env).filter(([n]) => NAME.test(n)).map(([n, v]) => `set -gx ${n} ${fishQuote(v)}`),
      // Each by itself: one that cannot be read must not take the others with it.
      ...Object.entries(state.functions).map(([n, body]) => `printf '%s\\n' ${fishQuote(body)} | source; or set -ga __tmcp_lost ${fishQuote(n)}`),
      ...run,
    ].join('\n');
  },

  wrap: (chunks) => `
echo "${chunks.map((c) => `$${c}`).join('')}" | source
set -e ${chunks.join(' ')}
if not set -q __tmcp_ok
  echo 'TerminalMCP could not put this session back together, so the command was not run. Start a new one.' >&2
  exit 125
end
function __tmcp_save
  begin
    printf 'k\\0fish\\0p\\0%s\\0P\\0%s\\0l\\0%s\\0' $PWD "$dirprev[-1]" "$__tmcp_lost"
    for __tmcp_n in (set --names --export | string match -r '^\\w+$'); printf 'e\\0%s\\0' $__tmcp_n; end
    for __tmcp_n in (set --names --global)
      string match -qr '^(__tmcp.*|__fish.*|fish_(kill_signal|killring|pid|bind_mode|key_bindings)|FISH_VERSION|PWD|OLDPWD|SHLVL|_|argv|status|status_generation|pipestatus|history|hostname|version|umask|CMD_DURATION|EUID|euid|.*\\W.*)$' -- $__tmcp_n; and continue
      printf 'v\\0%s=%s\\0d\\0' $__tmcp_n "$$__tmcp_n"
      if contains -- $__tmcp_n (set --names --export); printf 'set -gx %s' $__tmcp_n; else; printf 'set -g %s' $__tmcp_n; end
      for __tmcp_i in $$__tmcp_n; printf ' %s' (string escape -- $__tmcp_i); end; printf '\\0'
    end
    # Asking for the names that are hidden is fine; the ones of fish are not looked
    # at, since that would load them.
    for __tmcp_n in (functions --names) (functions --names --all | string match -r '^_(?!_fish|_tmcp).*')
      # Those from a file are found again by themselves.
      string match -qr '^(/|n/a|embedded)' -- (functions --details $__tmcp_n); and continue
      printf 'f\\0%s\\0' $__tmcp_n; functions --no-details $__tmcp_n; printf '\\0'
    end
    printf 's\\0umask %s\\0end\\0' (umask)
  end >&3
end
set -q __tmcp_first; and __tmcp_save; and printf 'base\\0' >&3
function __tmcp_end --on-event fish_exit; __tmcp_save; end
true
begin; eval $__tmcp_c; end 3>&-
`,

  read: (parts) => unix.read(parts),
};

export const KINDS_OF_STATE = { unix, fish };

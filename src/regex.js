// Patterns that come from a caller.
//
// JavaScript's engine backtracks, so a short pattern can take longer than the
// age of the universe on an ordinary line: /^(a+)+$/ is enough. While it does,
// this whole process stands still — other people's calls, the panel, and the
// owner's stop button with them. Somebody who may only read files must not be
// able to do that, so such work gets a limited time.

import vm from 'node:vm';

const sandbox = vm.createContext({ work: null });
const script = new vm.Script('work()');

const tooLong = () => new Error('The pattern takes too long on this text and was given up on. Make it simpler: nested or repeated "*" and "+" are what does it.');

/**
 * Run `work`, which must be synchronous, and interrupt it after `ms`. This is
 * the one way Node has of interrupting an expression in the middle of a match.
 * It costs about a tenth of a millisecond, so put a loop inside, not outside.
 */
export function within(ms, work) {
  const before = sandbox.work;
  sandbox.work = work;
  try {
    return script.runInContext(sandbox, { timeout: ms });
  } catch (err) {
    if (err?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw err;
    throw tooLong();
  } finally {
    sandbox.work = before;
  }
}

/** How long a pattern may work on one text. The owner's own clients may have reasons. */
export const patienceOf = (cfg) => (cfg?.restricted ? 1000 : 10000);

/**
 * Whether `re` is done quickly with a text of that length, whatever the text.
 *
 * Counted is in how many ways it could be tried. Every quantifier has as many
 * as the text is long, and so has the place where a match begins; every "?" and
 * every "|" doubles them. That is an upper limit as long as no group is
 * repeated: then there is none. For a file name and a glob, or a plain word
 * and a file, it comes to next to nothing.
 */
export function isQuick(re, length) {
  const { source } = re;
  if (/\)[*+{]/.test(source)) return false;
  const count = (what) => (source.match(what) ?? []).length;
  const anchored = source.startsWith('^') && !source.includes('|');
  // Going back to an earlier group costs its length, once per try.
  const power = count(/[*+{]/g) + (anchored ? 0 : 1) + (/\\[1-9k]/.test(source) ? 1 : 0);
  return Math.max(length, 2) ** power * 2 ** count(/[?|]/g) < 1e7;
}

/**
 * A way to run work with `re` on many texts: as it is where that is quick, and
 * otherwise with `ms` for each and three times that for all of them. Without
 * the second, one that takes just under the limit takes it for every file.
 */
export function limiter(re, ms) {
  let left = ms * 3;
  return (length, work) => {
    if (isQuick(re, length)) return work();
    if (left < 1) throw tooLong();
    const from = performance.now();
    try {
      return within(Math.min(ms, Math.floor(left)), work);
    } finally {
      left -= performance.now() - from;
    }
  };
}

/** `re.test`, with a limit when it can matter: it is asked once per file and rule. */
export function tester(re, ms = 1000) {
  const test = (text) => { re.lastIndex = 0; return re.test(text); };
  const limited = limiter(re, ms);
  // The length up to which it is quick, found once.
  let safe = 0;
  for (let n = 65536; n >= 16; n /= 2) if (isQuick(re, n)) { safe = n; break; }
  return (text) => (text.length <= safe ? test(text) : limited(text.length, () => test(text)));
}

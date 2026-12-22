// The owner's stop button.
//
// While it is pressed no tool runs, for anybody, over any transport. It is a
// file in ~/.terminalmcp rather than a flag in memory, so that it reaches every
// TerminalMCP on the machine — the ones a desktop client started over stdio
// too — and so that a restart does not quietly release it.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { authHome } from './home.js';

// A hub has a block of its own, released by a command of its own.
let command = 'terminalmcp';
export const setBlockCommand = (prefix) => { command = prefix; };
export const blockCommand = () => command;

export const blockedMessage = () =>
  'The owner of this machine has blocked TerminalMCP, so nothing runs until they release it ' +
  `("${command} unblock", or the panel). Do not look for a way around it: tell them, and wait.`;

const file = () => join(authHome(), 'blocked');
// Stays behind when the block is released, so that a process that looks a
// moment later still learns that there was one.
const lastFile = (home = authHome()) => join(home, 'last-block');

/** When it was pressed, or null. */
export function blockedSince() {
  try {
    return statSync(file()).mtimeMs;
  } catch (err) {
    // Not there is the normal case. Anything else means we cannot tell, and
    // then it counts as pressed.
    return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? null : Date.now();
  }
}

export function setBlocked(on) {
  if (on) {
    mkdirSync(authHome(), { recursive: true, mode: 0o700 });
    writeFileSync(file(), `${new Date().toISOString()}\n`, { mode: 0o600 });
    writeFileSync(lastFile(), `${Date.now()} ${randomBytes(8).toString('hex')}`, { mode: 0o600 });
    return;
  }
  try {
    unlinkSync(file());
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
  }
}

const lookLast = (home) => {
  try {
    return readFileSync(lastFile(home), 'utf8');
  } catch {
    return null;
  }
};

/** When it was last pressed, released since or not. Null when it never was. */
export const lastBlock = (home) => Number(lookLast(home)?.split(' ')[0]) || null;

/**
 * Call back when it is pressed, wherever that happened, with the time it was.
 * By now it may have been released again, and what has started since is not
 * what was meant.
 */
export function onBlocked(callback, everyMs = 500) {
  let was = lookLast();
  const timer = setInterval(() => {
    const is = lookLast();
    if (is !== null && is !== was) callback(Number(is.split(' ')[0]) || Date.now());
    was = is;
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

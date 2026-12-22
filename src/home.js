// Where this program keeps what belongs to the owner rather than to a project.

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

export function authHome(env = process.env) {
  const dir = env.TERMINALMCP_HOME;
  return dir ? resolve(dir) : join(homedir(), '.terminalmcp');
}

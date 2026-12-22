// Group: undo — take back what the file tools did.

import { relative } from 'node:path';
import { resolveSafePath } from '../guards.js';
import { truncateMiddle } from '../format.js';

export const TOOLS = [
  {
    name: 'undo',
    description:
      'Take back changes to files made with these tools: file_write, file_edit, fs_op (copy, move, delete…), json_tool, ' +
      'archive, diff apply, search_text replace. NOT what a command did: shell, git and package managers are not covered. ' +
      'list: recent changes, one per call. diff: what one did. revert: undo the last one, the one in "id", or with "since" ' +
      'that one and all after it. It stops when a file was changed again in the meantime. An undo can itself be undone, by its id.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'diff', 'revert'], description: 'Default list.' },
        id: { type: 'string', description: 'diff/revert: which change, from list. Default: the last one.' },
        since: { type: 'string', description: 'revert: this change and everything after it, newest first.' },
        force: { type: 'boolean', description: 'revert: also where a file was changed again, replacing what is there now.' },
        limit: { type: 'integer', description: 'list: how many. Default 20.' },
        max_bytes: { type: 'integer', description: 'Byte cap on returned text.' },
      },
    },
  },
];

const ago = (t) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

export function createHandlers({ cfg, server }) {
  const name = (p) => p.split(' -> ').map((x) => { const rel = relative(cfg.cwd, x); return rel && !rel.startsWith('..') ? rel : x; }).join(' -> ');
  const line = (c) => `${c.id}  ${ago(c.at)}  ${c.reverts.length ? `undo of ${c.reverts.join(', ')}` : `${c.tool} ${c.did}`}  ` +
    `${c.paths.slice(0, 3).map(name).join(', ')}${c.files > 3 ? ` (+${c.files - 3} more)` : ''}` +
    `${c.undone ? `  [undone by ${c.undone}]` : ''}${c.complete ? '' : '  [interrupted]'}`;

  return {
    async undo(p) {
      const { history } = server;
      if (!history) throw new Error('Undo is switched off on this server, so no copies are kept.');
      const mine = (c) => server.sees(c);
      const last = () => history.list(mine).find((c) => !c.undone && !c.reverts.length)?.id;
      const find = (id) => {
        const change = id === undefined ? null : history.get(id);
        // Whether it is somebody else's or none at all is the same to them.
        if (id !== undefined && !(change && mine(change))) throw new Error(`There is no change ${JSON.stringify(String(id).slice(0, 20))} of yours. See action="list".`);
        return change;
      };

      switch (p.action ?? 'list') {
        case 'list': {
          const all = history.list(mine);
          if (!all.length) return `No changes. What the file tools do is kept for ${history.days} day(s); what commands do is not.`;
          const n = p.limit ?? 20;
          return `${all.slice(0, n).map(line).join('\n')}${all.length > n ? `\n… and ${all.length - n} older` : ''}`;
        }

        case 'diff': {
          const id = p.id ?? last();
          if (id === undefined) return 'No changes to show.';
          const change = find(id);
          const shown = await history.describe(change, { cwd: cfg.cwd, guard: (path) => resolveSafePath(cfg, path) });
          return `${line({ ...change, did: '', files: 0, paths: [] }).replace(/ +$/, '')}\n${truncateMiddle(shown, p.max_bytes ?? cfg.maxOutputBytes).text}`;
        }

        case 'revert': {
          if (p.id !== undefined && p.since !== undefined) throw new Error('Either "id" or "since", not both.');
          let ids;
          if (p.since !== undefined) {
            find(p.since);
            ids = history.since(p.since, mine).map((c) => c.id);
          } else {
            const id = p.id ?? last();
            if (id !== undefined) find(id);
            ids = id === undefined ? [] : [id];
          }
          if (!ids.length) return 'There is nothing to undo.';
          const list = new Map(history.list(mine).map((c) => [c.id, c]));
          let out;
          try {
            out = await history.revert(ids, {
              force: p.force === true,
              guard: (path) => resolveSafePath(cfg, path, { forWrite: true }),
              meta: {},
            });
          } catch (err) {
            const done = err.done?.length ? `\nUndone before that: ${err.done.join(', ')} (as ${err.by}).` : '';
            const hint = err.problems?.some((x) => !x.hopeless) || (err.problems && !err.problems.every((x) => x.hopeless))
              ? '\nNothing of it was touched. Look at it with action="diff"; force=true replaces what is there now.'
              : err.problems ? '\nNothing of it was touched. force=true undoes the rest of it.' : '';
            err.message += `${hint}${done}`;
            throw err;
          }
          return [
            `undone (as ${out.id}):`,
            ...out.undone.map((id) => `  ${line({ ...list.get(id), undone: null })}`),
            ...(out.left.length ? [`left as they are: ${out.left.map(name).join(', ')}`] : []),
          ].join('\n');
        }

        default:
          throw new Error(`Unknown undo action "${p.action}": list | diff | revert`);
      }
    },
  };
}

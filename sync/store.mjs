/**
 * One pass for one store: repair Aside overwrites, stage, scan, commit, fetch,
 * merge, push. A conflict, a secret or anything unexpected stops this store
 * only, with the reason on disk and one notification. A network failure does
 * not stop it: the next pass retries.
 */
import { join } from 'node:path';
import { storeGit, GitError } from './git.mjs';
import { findSecrets, scanText } from './secrets.mjs';
import {
  readNewRuns, findLostUpdates, mergeLostUpdate, writesFromMerge, pruneWrites, sha256,
} from './aside-guard.mjs';

// git's empty tree: the base for "everything in this history".
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Token-shaped text in anything a push would send: diffs, merge resolutions, messages. */
function outgoingSecrets(ok, upstream) {
  const q = ['-c', 'core.quotepath=false'];
  const range = upstream ? `${upstream}..HEAD` : 'HEAD';
  return [
    ...findSecrets(ok([...q, 'log', '-p', '--text', '-U0', '--no-color', '--format=', range])),
    // `log -p` shows no diff for merge commits, so a token typed while
    // resolving a merge by hand is caught by the net diff instead.
    ...findSecrets(ok([...q, 'diff', '--text', '-U0', '--no-color', upstream ?? EMPTY_TREE, 'HEAD'])),
    ...scanText(ok(['log', '--format=%B', range])).map((pattern) => ({ file: 'a commit message', pattern })),
  ];
}

const listHits = (hits) => [...new Set(hits.map((h) => `${h.file} (${h.pattern})`))].join(', ');

const firstLine = (s) => String(s).trim().split('\n')[0].slice(0, 200);
const RESUME = (name) => `then run: node sync/sync.mjs --resume ${name}`;

export function syncStore(store, ctx) {
  const { state, machine } = ctx;
  const now = ctx.now ?? Date.now;
  const g = storeGit(store);
  const ok = (args, opts) => {
    const r = g(args, opts);
    if (r.code !== 0) throw new GitError(args, r);
    return r.stdout;
  };
  const as = ['-c', 'user.name=agent-sync', '-c', `user.email=agent-sync@${machine}`];

  const already = state.stopped(store.name);
  if (already) return { status: 'stopped', detail: already };
  const markSynced = () => {
    const m = state.store(store.name);
    if (!m.synced) state.saveStore(store.name, { ...m, synced: true });
  };
  const stop = (reason) => {
    state.stop(store.name, reason);
    ctx.notify?.(`Memory sync stopped: ${store.name}`, reason);
    return { status: 'stopped', detail: reason, newlyStopped: true };
  };

  try {
    const mem = state.store(store.name);
    mem.writes = pruneWrites(mem.writes, now());

    if (store.aside && store.mode === 'readwrite') {
      const oldest = mem.writes.length ? Math.min(...mem.writes.map((w) => w.writtenAt)) : Infinity;
      const { runs, offset } = readNewRuns(join(store.workTree, '.history.jsonl'), mem.offset, { since: oldest });
      mem.offset = offset;
      for (const lost of findLostUpdates(runs, mem.writes)) {
        const theirs = ok(['cat-file', 'blob', lost.postBlob]);
        const merged = mergeLostUpdate({ workTree: store.workTree, path: lost.path, base: lost.base, theirs });
        if (!merged.clean) {
          state.saveStore(store.name, mem);
          return stop(`Aside and the sync both changed ${lost.path}; merge it by hand, ${RESUME(store.name)}`);
        }
        // The repair is a write into Aside's folder too: an Aside run that read
        // the note before it and saves after must be caught on the next pass.
        const blob = ok(['hash-object', '-w', '--stdin'], { input: merged.after }).trim();
        mem.writes.push({ path: lost.path, preSha: sha256(merged.before), postBlob: blob, writtenAt: now() });
      }
      state.saveStore(store.name, mem);
    }

    if (store.mode !== 'pull') {
      ok(['add', '-A']);
      const diff = ok(['-c', 'core.quotepath=false', 'diff', '--cached', '--text', '-U0', '--no-color']);
      const hits = findSecrets(diff);
      if (hits.length) {
        g(['reset', '-q']);
        const list = hits.map((h) => `${h.file} (${h.pattern})`).join(', ');
        return stop(`possible secret in ${list}; remove it, ${RESUME(store.name)}`);
      }
      if (diff.trim()) ok([...as, 'commit', '-q', '--no-verify', '-m', `sync from ${machine}`]);
    }

    const upstream = `origin/${store.branch}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const fetched = g(['fetch', '-q', 'origin', store.branch]);
      if (fetched.code !== 0) {
        // The first push never happened (setup stopped after init): make it now.
        if (store.mode !== 'pull' && /couldn't find remote ref/i.test(fetched.stderr)) {
          const hits = outgoingSecrets(ok, null);
          if (hits.length) return stop(`possible secret in an unpushed commit: ${listHits(hits)}; rewrite those commits locally, ${RESUME(store.name)}`);
          const first = g(['push', '-q', '-u', 'origin', `HEAD:${store.branch}`]);
          if (first.code !== 0) return { status: 'offline', detail: firstLine(first.stderr) };
          markSynced();
          return { status: 'ok' };
        }
        return { status: 'offline', detail: firstLine(fetched.stderr) };
      }

      if (attempt === 0) ctx.beforeMerge?.();
      const before = ok(['rev-parse', 'HEAD']).trim();
      // No common ancestor means the first merge never happened (setup stopped
      // after init); allow it once, the way setup would have.
      const unrelated = g(['merge-base', 'HEAD', upstream]).code !== 0 ? ['--allow-unrelated-histories'] : [];
      // After a first good sync, no common history means the remote was
      // replaced or the URL is wrong: never merge a stranger's files in.
      if (unrelated.length && state.store(store.name).synced) {
        return stop(`the remote has no history in common with this copy; check the remote URL, ${RESUME(store.name)}`);
      }
      // A mirror takes nothing in: the folder is the source and GitHub a copy.
      const merged = store.mode === 'mirror' ? { code: 0, stderr: '' }
        : store.mode === 'pull'
          ? g(['merge', '--ff-only', '-q', upstream])
          : g([...as, 'merge', '--no-edit', '-q', ...unrelated, upstream]);
      if (merged.code !== 0 && /would be overwritten by merge|untracked working tree files would be/.test(merged.stderr)) {
        // An agent wrote a note after this pass committed: nothing started, nothing lost.
        return { status: 'retry', detail: 'a note changed during the pass; next pass picks it up' };
      }
      if (merged.code !== 0) {
        const conflicted = g(['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'])
          .stdout.split('\n').filter(Boolean);
        g(['merge', '--abort']);
        return stop(conflicted.length
          ? `merge conflict in ${conflicted.join(', ')}; resolve it in the repo, ${RESUME(store.name)}`
          : `merge failed: ${firstLine(merged.stderr)}; ${RESUME(store.name)}`);
      }
      const after = ok(['rev-parse', 'HEAD']).trim();
      markSynced();
      if (store.aside && after !== before) {
        const mem = state.store(store.name);
        mem.writes = [...pruneWrites(mem.writes, now()), ...writesFromMerge(g, before, after, now())];
        state.saveStore(store.name, mem);
      }

      if (store.mode === 'pull') return { status: 'ok' };
      // Anything pushed to a mirror's remote by someone else is replaced by the folder's copy.
      const diverged = store.mode === 'mirror' && ok(['rev-list', '--count', `HEAD..${upstream}`]).trim() !== '0';
      if (!diverged && ok(['rev-list', '--count', `${upstream}..HEAD`]).trim() === '0') return { status: 'ok' };
      // Every commit about to leave, including ones an agent made by itself
      // without the sync: a token removed in a later commit is still in history.
      const leaving = outgoingSecrets(ok, upstream);
      if (leaving.length) {
        return stop(`possible secret in an unpushed commit: ${listHits(leaving)}; rewrite those commits locally, ${RESUME(store.name)}`);
      }
      if (attempt === 0) ctx.beforePush?.();
      const pushed = g(['push', '-q', ...(store.mode === 'mirror' ? ['--force-with-lease'] : []), 'origin', `HEAD:${store.branch}`]);
      if (pushed.code === 0) return { status: 'ok' };
      if (!/rejected|fetch first|non-fast-forward/.test(pushed.stderr)) {
        return { status: 'offline', detail: firstLine(pushed.stderr) };
      }
    }
    return { status: 'retry', detail: 'another machine pushed again during this pass' };
  } catch (err) {
    return stop(`unexpected: ${firstLine(err.message)}; ${RESUME(store.name)}`);
  }
}

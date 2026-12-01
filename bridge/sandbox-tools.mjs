/**
 * Build and test an agent's work tree in a throwaway Linux VM (apple/container).
 *
 * The agent has no shell. This gives it a fixed menu instead: for each repo in
 * sandbox.json, a set of named tasks (build, test, lint...). It cannot pass a
 * command of its own.
 *
 * One run:
 *   1. Copy the work tree's tracked and untracked-but-not-ignored files to a temp
 *      folder. A copy, so a build cannot write into the agent's tree, and never
 *      `.env*` files or `.git`.
 *   2. install: `container run` WITH network, so the package manager can fetch,
 *      but with lifecycle scripts off in the configured command, so no code from
 *      the repo runs while the VM can reach the LAN.
 *   3. task: `container run --network none`. The repo's own code only ever runs
 *      offline.
 *   4. Return the exit codes and the tail of each log, then delete the temp copy.
 *
 * Each `container run` is its own lightweight VM: no host folders but the copy
 * and the package cache, no host env, no tokens.
 */
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

const expand = (p) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);
const NAME_RE = /^[A-Za-z0-9._-]+$/;

/** Cache folders inside the VM, set through env. One host folder backs them all. */
export const CACHE_ENV = {
  npm_config_cache: '/cache/npm',
  BUN_INSTALL_CACHE_DIR: '/cache/bun',
  GOMODCACHE: '/cache/gomod',
  GOCACHE: '/cache/gobuild',
  COMPOSER_CACHE_DIR: '/cache/composer',
  CI: '1',
};

export function loadSandboxConfig(text) {
  const c = JSON.parse(text);
  if (!c.workRoot || !c.cacheRoot) throw new Error('sandbox.json: workRoot and cacheRoot are required');
  if (!c.repos || typeof c.repos !== 'object') throw new Error('sandbox.json: repos is required');
  for (const [name, r] of Object.entries(c.repos)) {
    if (!NAME_RE.test(name)) throw new Error(`sandbox.json: bad repo name ${name}`);
    if (!r.image || !r.tasks || !Object.keys(r.tasks).length) throw new Error(`sandbox.json: ${name} needs image and tasks`);
    for (const t of Object.keys(r.tasks)) if (!NAME_RE.test(t)) throw new Error(`sandbox.json: bad task name ${t}`);
  }
  const limits = { cpus: 4, memory: '6G', installTimeoutSec: 600, taskTimeoutSec: 900, logTailBytes: 6000, ...(c.limits || {}) };
  return { workRoot: expand(c.workRoot), cacheRoot: expand(c.cacheRoot), gitRoot: c.gitRoot ? expand(c.gitRoot) : null, containerBin: c.containerBin || '/usr/local/bin/container', limits, repos: c.repos };
}

export function toolsFor(config) {
  const menu = Object.entries(config.repos).map(([n, r]) => `${n}: ${Object.keys(r.tasks).join(', ')}`).join('; ');
  return [{
    name: 'run',
    description:
      'Build or test your work tree for a repo in a throwaway Linux VM, and get the exit code and the end of the log. ' +
      'It uses the files in your work tree as they are now, committed or not, so run it before you push. ' +
      'Dependencies install with network; the task itself runs with no network. ' +
      `Repos and their tasks: ${menu}.`,
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', enum: Object.keys(config.repos) },
        task: { type: 'string', description: 'One of the task names listed for that repo.' },
      },
      required: ['repo', 'task'],
      additionalProperties: false,
    },
  }];
}

/** Drop the progress lines `container` prints, keep the end. */
export function tail(text, max) {
  const clean = String(text).split('\n').filter((l) => !/^\[\d+\/\d+\]/.test(l)).join('\n').trim();
  return clean.length > max ? `...(${clean.length - max} earlier characters cut)\n${clean.slice(-max)}` : clean;
}

/**
 * Files to copy: tracked plus untracked-not-ignored, never .env* or anything under .git.
 * Committed templates (.env.example, .env.example.dev) are let through: they hold no
 * secrets, and some test setups copy them to .env.
 */
export function keepFile(rel) {
  if (!rel || isAbsolute(rel) || rel.split('/').includes('..')) return false;
  const parts = rel.split('/');
  if (parts[0] === '.git') return false;
  return !parts.some((p) => /^\.env/i.test(p) && !/^\.env\.example(\.[\w-]+)?$/i.test(p));
}

/**
 * `git ls-files` for the work tree. The repos tool keeps each repo's git dir outside the
 * work tree (gitRoot/<repo>.git), so name it; otherwise git would walk up into whatever
 * repo encloses the work root and list nothing. Hooks and fsmonitor off, as in repos-tools.
 */
export function lsFilesArgs(dir, gitDir) {
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
  const where = gitDir ? ['--git-dir', gitDir, '--work-tree', dir] : ['-C', dir];
  return [...where, ...safe, 'ls-files', '-z', '-co', '--exclude-standard'];
}

function listFiles(dir, gitDir) {
  return new Promise((resolve, reject) => {
    execFile('git', lsFilesArgs(dir, gitDir), { cwd: dir, maxBuffer: 64 * 1024 * 1024 }, (err, out) => {
      if (err) reject(new Error(`git ls-files failed in the work tree: ${err.message.split('\n')[0]}`));
      else resolve(out.split('\0').filter(Boolean));
    });
  });
}

/** Run one process with a timeout. Resolves { code, out, timedOut, ms }. */
export function runProc(bin, args, { timeoutSec, onTimeout, spawn = nodeSpawn } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = '';
    let timedOut = false;
    const p = spawn(bin, args, { env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: homedir() } });
    const take = (b) => { out += b; if (out.length > 2_000_000) out = out.slice(-1_000_000); };
    p.stdout?.on('data', take);
    p.stderr?.on('data', take);
    const t = setTimeout(() => { timedOut = true; onTimeout?.(); }, timeoutSec * 1000);
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: `${out}\n${e.message}`, timedOut, ms: Date.now() - started }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? -1, out, timedOut, ms: Date.now() - started }); });
  });
}

export function containerArgs({ name, image, workDir, cacheDir, cpus, memory, offline, command }) {
  // Offline, Go must not try the module proxy: everything it needs is in the cache from install.
  const env = { ...CACHE_ENV, ...(offline ? { GOPROXY: 'off' } : {}) };
  const args = ['run', '--rm', '--name', name, '--cpus', String(cpus), '--memory', String(memory),
    '-v', `${workDir}:/work`, '-v', `${cacheDir}:/cache`, '-w', '/work'];
  if (offline) args.push('--network', 'none');
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  args.push(image, 'sh', '-c', command);
  return args;
}

export async function callTool(name, args, ctx) {
  const text = (t) => ({ content: [{ type: 'text', text: t }] });
  const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
  if (name !== 'run') return fail(`unknown tool ${name}`);
  const { config, run = runProc } = ctx;
  const repo = config.repos[args.repo];
  if (!repo) return fail(`No sandbox for ${args.repo}. Repos: ${Object.keys(config.repos).join(', ')}.`);
  const command = repo.tasks[args.task];
  if (!command) return fail(`No task ${args.task} for ${args.repo}. Tasks: ${Object.keys(repo.tasks).join(', ')}.`);

  const src = join(config.workRoot, args.repo);
  let srcReal;
  try {
    srcReal = await realpath(src);
    const rootReal = await realpath(config.workRoot);
    const rel = relative(rootReal, srcReal);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) return fail('That work tree is outside the work root.');
    if (!(await stat(srcReal)).isDirectory()) throw new Error('not a folder');
  } catch {
    return fail(`No work tree for ${args.repo} yet. Start a branch with the repos tools first.`);
  }

  const id = `sbx-${args.repo.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 30)}-${randomBytes(3).toString('hex')}`;
  const tmp = await mkdtemp('/private/tmp/agent-sandbox-');
  const workDir = join(tmp, 'work');
  const cacheDir = config.cacheRoot;
  const { cpus, memory, installTimeoutSec, taskTimeoutSec, logTailBytes } = config.limits;
  const kill = (n) => () => { execFile(config.containerBin, ['kill', n], () => execFile(config.containerBin, ['rm', n], () => {})); };
  const lines = [];
  try {
    await mkdir(workDir, { recursive: true });
    await mkdir(cacheDir, { recursive: true });
    let gitDir = null;
    if (config.gitRoot) {
      const g = join(config.gitRoot, `${args.repo}.git`);
      if (await stat(g).then((s) => s.isDirectory(), () => false)) gitDir = g;
    }
    const files = (await listFiles(srcReal, gitDir)).filter(keepFile);
    if (!files.length) return fail(`Found no files to copy in your ${args.repo} work tree, so nothing ran. Start the branch again with the repos tools.`);
    for (const f of files) {
      try { await cp(join(srcReal, f), join(workDir, f), { recursive: false, force: true, verbatimSymlinks: true }); } catch { /* a deleted file still listed: skip */ }
    }
    lines.push(`Copied ${files.length} files from your ${args.repo} work tree (no .env files, no .git).`);

    if (repo.install) {
      const n = `${id}-install`;
      const r = await run(config.containerBin, containerArgs({ name: n, image: repo.image, workDir, cacheDir, cpus, memory, offline: false, command: repo.install }), { timeoutSec: installTimeoutSec, onTimeout: kill(n) });
      lines.push(`install (network on, scripts off): exit ${r.code}${r.timedOut ? ', TIMED OUT' : ''}, ${Math.round(r.ms / 1000)} s`);
      if (r.code !== 0 || r.timedOut) {
        lines.push('', tail(r.out, logTailBytes), '', `Result: install failed, so ${args.task} did not run.`);
        return text(lines.join('\n'));
      }
    }
    const n = `${id}-${args.task}`;
    const r = await run(config.containerBin, containerArgs({ name: n, image: repo.image, workDir, cacheDir, cpus, memory, offline: true, command }), { timeoutSec: taskTimeoutSec, onTimeout: kill(n) });
    lines.push(`${args.task} (no network): exit ${r.code}${r.timedOut ? `, TIMED OUT after ${taskTimeoutSec} s` : ''}, ${Math.round(r.ms / 1000)} s`);
    lines.push('', tail(r.out, logTailBytes), '', `Result: ${args.task} ${r.code === 0 && !r.timedOut ? 'PASSED' : 'FAILED'}.`);
    return text(lines.join('\n'));
  } catch (e) {
    return fail(`Sandbox error: ${e.message}`);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

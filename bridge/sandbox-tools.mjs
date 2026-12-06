/**
 * Build, test, fix and preview an agent's work tree in throwaway Linux VMs (apple/container).
 *
 * The agent has no shell. This gives it a fixed menu instead: for each repo in
 * sandbox.json, a set of named tasks (build, test, format, add...). It cannot pass a
 * command of its own; at most one checked argument, such as a package name.
 *
 * One run:
 *   1. Copy the work tree's tracked and untracked-but-not-ignored files to a temp
 *      folder. A copy, so a build cannot write into the agent's tree, and never
 *      `.env*` files (committed `.env.example` templates are kept) or `.git`.
 *   2. install: `container run` WITH network, so the package manager can fetch,
 *      with lifecycle scripts off in the configured command, so no code from the
 *      repo runs while the VM can reach the LAN.
 *   3. services (optional, per task): Postgres, Redis and the like, each in its own
 *      VM on a fresh `--internal` network: they and the task can reach each other,
 *      nothing reaches the internet.
 *   4. task: by default `--network none`; on the services' internal network when it
 *      has services; with network only when the task says so (adding a package).
 *   5. write-back (only tasks marked so, and only when they pass): files the task
 *      changed or created are copied back into the work tree. Never ignored files,
 *      .env, .git, workflow, key or credential files, links, or files over 10 MB.
 *   6. Return exit codes and the tail of each log, then delete the copy, the service
 *      VMs and the network.
 *
 * preview builds the same way, then serves the build output from this process on
 * 127.0.0.1 only, for the agent's own browser to open and screenshot. It stops after
 * PREVIEW_MINUTES or when the run ends.
 *
 * Each `container run` is its own lightweight VM: no host folders but the copy and the
 * package cache, no host env, no tokens, except a value a task names in hostEnv.
 *
 * shell (only when sandbox.json sets "shell": true) runs the agent's OWN command, for
 * debugging and trying things the fixed tasks do not cover. It gets the same copy and
 * the repo's install, then `sh -c <command>` with no network. Stricter than a task:
 * no setup step and no hostEnv (so no secrets reach it), no services, nothing written
 * back, and its own APFS clone of the package cache, deleted after the run, so a
 * command cannot plant anything in the shared cache that a later networked install
 * would run.
 */
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, relative, isAbsolute, normalize, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { forbiddenHit } from './repos-tools.mjs';

const expand = (p) => (p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p);
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const ENV_RE = /^[A-Z_][A-Z0-9_]*$/;
/** One argument, for things like a package name or a version spec. Never a path out, a flag or shell. */
export const ARG_RE = /^[A-Za-z0-9@][A-Za-z0-9@/._~^:=<>*+-]{0,150}$/;
const MAX_WRITEBACK_FILES = 500;
const ARCHES = ['amd64', 'arm64'];
const MAX_FILE = 10 * 1024 * 1024;
const PREVIEW_MINUTES = 20;
const MAX_COMMAND = 4000;

/** Cache folders inside the VM, set through env. One host folder backs them all. */
export const CACHE_ENV = {
  npm_config_cache: '/cache/npm',
  BUN_INSTALL_CACHE_DIR: '/cache/bun',
  GOMODCACHE: '/cache/gomod',
  GOCACHE: '/cache/gobuild',
  COMPOSER_CACHE_DIR: '/cache/composer',
  GRADLE_USER_HOME: '/cache/gradle',
  ANDROID_HOME: '/cache/android-sdk',
  ANDROID_USER_HOME: '/cache/android-user',
  CI: '1',
};

/** A task in sandbox.json is a command string, or an object with these fields. */
export function normalizeTask(t) {
  const o = typeof t === 'string' ? { cmd: t } : { ...t };
  return {
    cmd: String(o.cmd ?? ''),
    network: !!o.network,
    writeback: !!o.writeback,
    arg: o.arg ? String(o.arg) : null,
    services: Array.isArray(o.services) ? o.services.map(String) : [],
    env: o.env && typeof o.env === 'object' ? o.env : {},
    hostEnv: o.hostEnv && typeof o.hostEnv === 'object' ? o.hostEnv : {},
    note: o.note ? String(o.note) : '',
  };
}

export function loadSandboxConfig(text) {
  const c = JSON.parse(text);
  if (!c.workRoot || !c.cacheRoot) throw new Error('sandbox.json: workRoot and cacheRoot are required');
  if (!c.repos || typeof c.repos !== 'object') throw new Error('sandbox.json: repos is required');
  const services = c.services && typeof c.services === 'object' ? c.services : {};
  for (const [n, s] of Object.entries(services)) {
    if (!NAME_RE.test(n) || !s.image) throw new Error(`sandbox.json: service ${n} needs a plain name and an image`);
  }
  const repos = {};
  for (const [name, r] of Object.entries(c.repos)) {
    if (!NAME_RE.test(name)) throw new Error(`sandbox.json: bad repo name ${name}`);
    if (!r.image || !r.tasks || !Object.keys(r.tasks).length) throw new Error(`sandbox.json: ${name} needs image and tasks`);
    const tasks = {};
    for (const [t, raw] of Object.entries(r.tasks)) {
      if (!NAME_RE.test(t)) throw new Error(`sandbox.json: bad task name ${t}`);
      const task = normalizeTask(raw);
      if (!task.cmd) throw new Error(`sandbox.json: ${name}.${t} has no cmd`);
      for (const s of task.services) if (!services[s]) throw new Error(`sandbox.json: ${name}.${t} uses unknown service ${s}`);
      for (const k of [...Object.keys(task.env), ...Object.keys(task.hostEnv)]) if (!ENV_RE.test(k)) throw new Error(`sandbox.json: bad env name ${k}`);
      if (task.services.length && task.network) throw new Error(`sandbox.json: ${name}.${t} cannot have both services and network`);
      tasks[t] = task;
    }
    if (r.preview && (!tasks[r.preview.task] || !r.preview.dir || r.preview.dir.includes('..'))) throw new Error(`sandbox.json: ${name}.preview needs a task of this repo and a dir`);
    let setup = null;
    if (r.setup) {
      setup = normalizeTask(r.setup);
      if (!setup.cmd) throw new Error(`sandbox.json: ${name}.setup has no cmd`);
      for (const k of Object.keys(setup.hostEnv)) if (!ENV_RE.test(k)) throw new Error(`sandbox.json: bad env name ${k}`);
    }
    if (r.arch && !ARCHES.includes(r.arch)) throw new Error(`sandbox.json: ${name}.arch must be one of ${ARCHES.join(', ')}`);
    const repoLimits = {};
    for (const k of ['installTimeoutSec', 'taskTimeoutSec', 'memory', 'cpus']) if (r.limits?.[k] != null) repoLimits[k] = r.limits[k];
    repos[name] = {
      image: r.image, arch: r.arch || null, install: r.install || '', installRunsCode: !!r.installRunsCode,
      setup, tasks, preview: r.preview || null, limits: repoLimits,
    };
  }
  const limits = { cpus: 4, memory: '6G', installTimeoutSec: 600, taskTimeoutSec: 900, logTailBytes: 6000, serviceReadySec: 90, ...(c.limits || {}) };
  if (c.shell != null && typeof c.shell !== 'boolean') throw new Error('sandbox.json: shell must be true or false');
  return {
    workRoot: expand(c.workRoot), cacheRoot: expand(c.cacheRoot), gitRoot: c.gitRoot ? expand(c.gitRoot) : null,
    containerBin: c.containerBin || '/usr/local/bin/container', limits, services, repos, shell: c.shell === true,
  };
}

function describeTask(name, t) {
  const bits = [];
  if (t.arg) bits.push(`needs arg: ${t.arg}`);
  if (t.writeback) bits.push('writes changes back');
  if (t.services.length) bits.push(`with ${t.services.join(' and ')}`);
  if (t.network) bits.push('uses network');
  return bits.length ? `${name} (${bits.join(', ')})` : name;
}

export function toolsFor(config) {
  const menu = Object.entries(config.repos).map(([n, r]) => `${n}: ${Object.entries(r.tasks).map(([t, d]) => describeTask(t, d)).join(', ')}`).join('; ');
  const previewable = Object.entries(config.repos).filter(([, r]) => r.preview).map(([n]) => n);
  const tools = [{
    name: 'run',
    description:
      'Build, test or fix your work tree for a repo in a throwaway Linux VM, and get the exit code and the end of the log. ' +
      'It uses the files in your work tree as they are now, committed or not, so run it before you push. ' +
      'Dependencies install with network; the task runs with no network unless it says so. Tasks that "write changes back" copy the files they changed into your work tree when they pass (formatting, lint fixes, lockfiles, a package you added); look at status afterwards. ' +
      'Tasks "with" a service get a fresh database or cache that lives only for that run. ' +
      `Repos and their tasks: ${menu}.`,
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', enum: Object.keys(config.repos) },
        task: { type: 'string', description: 'One of the task names listed for that repo.' },
        arg: { type: 'string', description: 'Only for a task that needs one: for example a package name such as zod or zod@3.23.8, or a Go module path. Letters, digits and @/._~^:=<>*+- only.' },
      },
      required: ['repo', 'task'],
      additionalProperties: false,
    },
  }];
  if (config.shell) {
    tools.push({
      name: 'shell',
      description:
        'Run your own shell command (sh -c) on a copy of your work tree for a repo, in a throwaway Linux VM, and get the exit code and the end of the output. ' +
        'Use it to debug and try things the run tasks do not cover: run one test file, print a version, grep build output, run a script. ' +
        'The repo\'s dependencies are installed first, then your command runs with NO network and no secrets. ' +
        'Nothing comes back: files it changes stay in the VM and are deleted, so edit your work tree with your file tools and check with run. ' +
        `Repos: ${Object.keys(config.repos).join(', ')}.`,
      inputSchema: {
        type: 'object',
        properties: {
          repo: { type: 'string', enum: Object.keys(config.repos) },
          command: { type: 'string', description: `The command for sh -c, run in /work (the copy of your work tree). At most ${MAX_COMMAND} characters.` },
        },
        required: ['repo', 'command'],
        additionalProperties: false,
      },
    });
  }
  if (previewable.length) {
    tools.push({
      name: 'preview',
      description:
        `Build a repo's frontend from your work tree in the sandbox, then serve the result on this Mac at a 127.0.0.1 URL for ${PREVIEW_MINUTES} minutes, so you can open it in your browser (repl openTab) and take screenshots before you push. ` +
        `Available for: ${previewable.join(', ')}. It is a static build: pages that need a live API or a login may show errors or empty data; say so rather than calling it broken.`,
      inputSchema: {
        type: 'object',
        properties: { repo: { type: 'string', enum: previewable } },
        required: ['repo'],
        additionalProperties: false,
      },
    });
  }
  return tools;
}

/** Drop the progress lines `container` prints, keep the end. */
export function tail(text, max) {
  const clean = String(text).split('\n').filter((l) => !/^\[\d+\/\d+\]/.test(l)).join('\n').trim();
  return clean.length > max ? `...(${clean.length - max} earlier characters cut)\n${clean.slice(-max)}` : clean;
}

/**
 * Files to copy in: tracked plus untracked-not-ignored, never .env* or anything under .git.
 * Committed templates (.env.example, .env.example.dev) are let through: they hold no
 * secrets, and some test setups copy them to .env.
 */
export function keepFile(rel) {
  if (!rel || isAbsolute(rel) || rel.split('/').includes('..')) return false;
  const parts = rel.split('/');
  if (parts[0] === '.git') return false;
  return !parts.some((p) => /^\.env/i.test(p) && !/^\.env\.example(\.[\w-]+)?$/i.test(p));
}

/** What may be copied back out: what may be copied in, minus anything the repos tool would refuse to push. */
export function writableBack(rel) {
  return keepFile(rel) && !forbiddenHit(rel);
}

/**
 * `git ls-files` for a tree. The repos tool keeps each repo's git dir outside the work
 * tree (gitRoot/<repo>.git), so name it; otherwise git would walk up into whatever repo
 * encloses the work root and list nothing. Hooks and fsmonitor off, as in repos-tools.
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

/** `network`: 'default' (internet), 'none', or the name of an internal network. */
/** `arch` 'amd64' runs an x86 image under Rosetta, for toolchains that ship no arm64 Linux build (Android's aapt2). */
export function containerArgs({ name, image, workDir, cacheDir, cpus, memory, network = 'none', env = {}, command, arch = null }) {
  const args = ['run', '--rm', '--name', name, '--cpus', String(cpus), '--memory', String(memory),
    '-v', `${workDir}:/work`, '-v', `${cacheDir}:/cache`, '-w', '/work'];
  // --platform, not --arch: images such as eclipse-temurin also list Windows builds for amd64.
  if (arch) args.push('--platform', `linux/${arch}`, ...(arch === 'amd64' ? ['--rosetta'] : []));
  if (network !== 'default') args.push('--network', network);
  const all = { ...CACHE_ENV, ...(network === 'default' ? {} : { GOPROXY: 'off' }), ...env };
  for (const [k, v] of Object.entries(all)) args.push('-e', `${k}=${v}`);
  args.push(image, 'sh', '-c', command);
  return args;
}

/** A value from a KEY=value file on this Mac, for a task's hostEnv. */
async function readEnvFileValue(file, key) {
  const line = (await readFile(expand(file), 'utf8')).split('\n').find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '') : '';
}

/** Copy back what the task changed. Returns { written, skipped, removed, error }. */
export async function writeBack({ workDir, srcReal, gitDir, copiedIn }) {
  if (!gitDir) return { error: 'Write-back needs the repo started with the repos tools. Nothing was written back.' };
  const after = await listFiles(workDir, gitDir);
  const afterSet = new Set(after);
  const changed = [];
  const skipped = [];
  for (const f of after) {
    const from = join(workDir, f);
    const st = await lstat(from).catch(() => null);
    if (!st) continue;
    const dest = join(srcReal, f);
    const dst = await lstat(dest).catch(() => null);
    // Unchanged files are not news, whatever their kind: compare first, judge after.
    const same = st.isFile() && dst?.isFile() && dst.size === st.size && (await readFile(dest)).equals(await readFile(from));
    if (same) continue;
    if (!writableBack(f)) { skipped.push(`${f} (refused kind of file)`); continue; }
    if (!st.isFile()) { skipped.push(`${f} (not a plain file)`); continue; }
    if (st.size > MAX_FILE) { skipped.push(`${f} (over 10 MB)`); continue; }
    if (dst && !dst.isFile()) { skipped.push(`${f} (exists in your tree and is not a plain file)`); continue; }
    changed.push(f);
  }
  if (changed.length > MAX_WRITEBACK_FILES) return { error: `The task changed ${changed.length} files, over ${MAX_WRITEBACK_FILES}. Nothing was written back.` };
  const written = [];
  for (const f of changed) {
    const dest = join(srcReal, f);
    await mkdir(dirname(dest), { recursive: true });
    const dirReal = await realpath(dirname(dest));
    if (dirReal !== srcReal && !dirReal.startsWith(srcReal + sep)) { skipped.push(`${f} (resolves outside your tree)`); continue; }
    await rm(dest, { force: true });
    await copyFile(join(workDir, f), dest);
    written.push(f);
  }
  const removed = copiedIn.filter((f) => !afterSet.has(f));
  return { written, skipped, removed };
}

/** Start each service VM on the network, wait until ready, and return the env the task gets. */
async function startServices({ config, names, net, id, exec }) {
  const env = {};
  const started = [];
  for (const sname of names) {
    const s = config.services[sname];
    const cname = `${id}-svc-${sname}`.slice(0, 60);
    const args = ['run', '-d', '--rm', '--name', cname, '--network', net, '--cpus', String(s.cpus ?? 2), '--memory', String(s.memory ?? '2G')];
    for (const [k, v] of Object.entries(s.env ?? {})) args.push('-e', `${k}=${v}`);
    args.push(s.image, ...(Array.isArray(s.args) ? s.args.map(String) : []));
    const r = await exec(config.containerBin, args, 180);
    started.push(cname);
    if (r.code !== 0) throw Object.assign(new Error(`service ${sname} did not start: ${tail(r.out, 600)}`), { started });
    const deadline = Date.now() + config.limits.serviceReadySec * 1000;
    let ready = !s.ready;
    while (!ready && Date.now() < deadline) {
      ready = (await exec(config.containerBin, ['exec', cname, 'sh', '-c', s.ready], 20)).code === 0;
      if (!ready) await new Promise((res) => setTimeout(res, 1000));
    }
    if (!ready) throw Object.assign(new Error(`service ${sname} was not ready within ${config.limits.serviceReadySec} s`), { started });
    const insp = await exec(config.containerBin, ['inspect', cname], 20);
    const ip = (String(insp.out).match(/"ipv4Address"\s*:\s*"(\d+\.\d+\.\d+\.\d+)/) || [])[1];
    if (!ip) throw Object.assign(new Error(`could not find the address of service ${sname}`), { started });
    for (const [k, v] of Object.entries(s.expose ?? {})) env[k] = String(v).replaceAll('{ip}', ip);
  }
  return { env, started };
}

const execP = (bin, args, timeoutSec) => runProc(bin, args, { timeoutSec });

/**
 * One sandbox run. Returns { lines, ok, workDir, cleanup } where cleanup deletes the copy;
 * `keep` leaves the copy for the caller (preview) to read before it cleans up.
 */
async function sandboxRun({ config, repoName, taskName, arg, run, exec = execP, command = null }) {
  const repo = config.repos[repoName];
  // An own command (shell): no setup, no hostEnv, no services, no write-back, own cache.
  const own = command != null;
  const task = own ? normalizeTask({ cmd: command }) : repo.tasks[taskName];
  const lines = [];
  const src = join(config.workRoot, repoName);
  let srcReal;
  try {
    srcReal = await realpath(src);
    const rootReal = await realpath(config.workRoot);
    const rel = relative(rootReal, srcReal);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) throw new Error('outside');
    if (!(await stat(srcReal)).isDirectory()) throw new Error('not a folder');
  } catch {
    return { error: `No work tree for ${repoName} yet. Start a branch with the repos tools first.` };
  }
  if (own) {
    if (!String(command).trim() || command.length > MAX_COMMAND || command.includes('\0')) return { error: `command must be 1 to ${MAX_COMMAND} characters.` };
  } else if (task.arg) {
    if (!arg || !ARG_RE.test(arg) || arg.includes('..')) return { error: `${taskName} needs arg (${task.arg}): letters, digits and @/._~^:=<>*+- only, no "..".` };
  } else if (arg) return { error: `${taskName} takes no arg.` };

  const id = `sbx-${repoName.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 24)}-${randomBytes(3).toString('hex')}`;
  const tmp = await mkdtemp('/private/tmp/agent-sandbox-');
  const workDir = join(tmp, 'work');
  let cacheDir = config.cacheRoot;
  const { cpus, memory, installTimeoutSec, taskTimeoutSec, logTailBytes } = { ...config.limits, ...(repo.limits || {}) };
  const kill = (n) => () => { execFile(config.containerBin, ['kill', n], () => execFile(config.containerBin, ['rm', n], () => {})); };
  const secrets = [];
  const scrubbed = (s) => secrets.reduce((acc, v) => (v ? acc.split(v).join('***') : acc), String(s));
  let net = null;
  let services = [];
  const cleanup = async () => {
    for (const s of services) await exec(config.containerBin, ['rm', '-f', s], 30).catch(() => {});
    if (net) await exec(config.containerBin, ['network', 'delete', net], 30).catch(() => {});
    // Go marks its module cache read-only, so a cloned cache needs write access back first.
    if (own) await exec('chmod', ['-R', 'u+w', tmp], 300).catch(() => {});
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await mkdir(workDir, { recursive: true });
    await mkdir(config.cacheRoot, { recursive: true });
    if (own) {
      // APFS clone: about 30 s for 6 GB and almost no disk, since unchanged blocks are shared.
      cacheDir = join(tmp, 'cache');
      const c = await exec('cp', ['-cR', config.cacheRoot, cacheDir], 600);
      if (c.code !== 0) throw new Error(`could not copy the package cache: ${tail(c.out, 300)}`);
    }
    let gitDir = null;
    if (config.gitRoot) {
      const g = join(config.gitRoot, `${repoName}.git`);
      if (await stat(g).then((s) => s.isDirectory(), () => false)) gitDir = g;
    }
    const copiedIn = (await listFiles(srcReal, gitDir)).filter(keepFile);
    if (!copiedIn.length) { await cleanup(); return { error: `Found no files to copy in your ${repoName} work tree, so nothing ran. Start the branch again with the repos tools.` }; }
    for (const f of copiedIn) {
      try { await cp(join(srcReal, f), join(workDir, f), { recursive: false, force: true, verbatimSymlinks: true }); } catch { /* a deleted file still listed: skip */ }
    }
    lines.push(`Copied ${copiedIn.length} files from your ${repoName} work tree (no .env files, no .git).`);

    if (repo.install) {
      const n = `${id}-install`;
      const r = await run(config.containerBin, containerArgs({ name: n, image: repo.image, arch: repo.arch, workDir, cacheDir, cpus, memory, network: 'default', command: repo.install }), { timeoutSec: installTimeoutSec, onTimeout: kill(n) });
      lines.push(`install (network on, ${repo.installRunsCode ? "runs the build's own scripts" : 'scripts off'}): exit ${r.code}${r.timedOut ? ', TIMED OUT' : ''}, ${Math.round(r.ms / 1000)} s`);
      if (r.code !== 0 || r.timedOut) {
        lines.push('', tail(r.out, logTailBytes), '', `Result: install failed, so ${taskName} did not run.`);
        return { lines, ok: false, workDir, cleanup };
      }
    }

    const hostValues = async (refs, what) => {
      const out = {};
      for (const [k, ref] of Object.entries(refs)) {
        const v = await readEnvFileValue(ref.file, ref.key ?? k).catch(() => '');
        if (!v) { lines.push(`Result: ${what} needs ${k} from this Mac, and it is not set. Ask Rafli.`); return null; }
        out[k] = v;
        secrets.push(v);
      }
      return out;
    };

    if (repo.setup && !own) {
      // One named step after install, such as a licensed package's own download script.
      // Network on, its host values in, never the agent's task.
      const senv = await hostValues(repo.setup.hostEnv, 'setup');
      if (!senv) return { lines, ok: false, workDir, cleanup };
      const n = `${id}-setup`;
      const r = await run(config.containerBin, containerArgs({ name: n, image: repo.image, arch: repo.arch, workDir, cacheDir, cpus, memory, network: 'default', env: { ...repo.setup.env, ...senv }, command: repo.setup.cmd }), { timeoutSec: installTimeoutSec, onTimeout: kill(n) });
      lines.push(`setup (network on): exit ${r.code}${r.timedOut ? ', TIMED OUT' : ''}, ${Math.round(r.ms / 1000)} s`);
      if (r.code !== 0 || r.timedOut) {
        lines.push('', scrubbed(tail(r.out, logTailBytes)), '', `Result: setup failed, so ${taskName} did not run.`);
        return { lines, ok: false, workDir, cleanup };
      }
    }

    const tenv = await hostValues(task.hostEnv, taskName);
    if (!tenv) return { lines, ok: false, workDir, cleanup };
    const env = { ...task.env, ...tenv };
    if (task.arg) env.ARG = arg;
    let network = task.network ? 'default' : 'none';
    if (task.services.length) {
      net = `${id}-net`.slice(0, 60);
      const nr = await exec(config.containerBin, ['network', 'create', '--internal', net], 60);
      if (nr.code !== 0) { net = null; lines.push(`Result: could not create the services network: ${tail(nr.out, 400)}`); return { lines, ok: false, workDir, cleanup }; }
      try {
        const s = await startServices({ config, names: task.services, net, id, exec });
        services = s.started;
        Object.assign(env, s.env);
      } catch (e) {
        services = e.started ?? [];
        lines.push(`Result: ${e.message}. ${taskName} did not run.`);
        return { lines, ok: false, workDir, cleanup };
      }
      lines.push(`services on a private network, no internet: ${task.services.join(', ')}`);
      network = net;
    }

    const n = `${id}-${taskName}`.slice(0, 60);
    const r = await run(config.containerBin, containerArgs({ name: n, image: repo.image, arch: repo.arch, workDir, cacheDir, cpus, memory, network, env, command: task.cmd }), { timeoutSec: taskTimeoutSec, onTimeout: kill(n) });
    if (own) {
      const okOwn = r.code === 0 && !r.timedOut;
      lines.push(`shell (no network): exit ${r.code}${r.timedOut ? `, TIMED OUT after ${taskTimeoutSec} s` : ''}, ${Math.round(r.ms / 1000)} s`, '', tail(r.out, logTailBytes), '', 'Nothing was written back: the copy is deleted now.');
      return { lines, ok: okOwn, workDir, cleanup };
    }
    const where = network === 'default' ? 'network on' : network === 'none' ? 'no network' : 'services network, no internet';
    lines.push(`${taskName} (${where}): exit ${r.code}${r.timedOut ? `, TIMED OUT after ${taskTimeoutSec} s` : ''}, ${Math.round(r.ms / 1000)} s`);
    const ok = r.code === 0 && !r.timedOut;
    lines.push('', scrubbed(tail(r.out, logTailBytes)), '', `Result: ${taskName} ${ok ? 'PASSED' : 'FAILED'}.`);

    if (task.writeback) {
      if (!ok) lines.push('Nothing was written back, because the task failed.');
      else {
        const wb = await writeBack({ workDir, srcReal, gitDir, copiedIn });
        if (wb.error) lines.push(wb.error);
        else {
          lines.push(wb.written.length ? `Wrote back ${wb.written.length} file(s) into your work tree:\n${wb.written.slice(0, 40).map((f) => `  ${f}`).join('\n')}${wb.written.length > 40 ? `\n  ...and ${wb.written.length - 40} more` : ''}` : 'The task changed no files.');
          if (wb.skipped.length) lines.push(`Not written back:\n${wb.skipped.slice(0, 20).map((f) => `  ${f}`).join('\n')}`);
          if (wb.removed.length) lines.push(`Removed in the sandbox but NOT removed from your tree (delete them yourself if that was meant):\n${wb.removed.slice(0, 20).map((f) => `  ${f}`).join('\n')}`);
        }
      }
    }
    return { lines, ok, workDir, cleanup };
  } catch (e) {
    await cleanup();
    return { error: `Sandbox error: ${scrubbed(e.message)}` };
  }
}

// --- preview: a static file server on 127.0.0.1, one port per preview ---
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json', '.mp4': 'video/mp4', '.pdf': 'application/pdf' };
const previews = new Set();

export function servePreview(dir, { minutes = PREVIEW_MINUTES } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
        let file = normalize(join(dir, urlPath));
        if (file !== dir && !file.startsWith(dir + sep)) { res.writeHead(403).end(); return; }
        let st = await stat(file).catch(() => null);
        if (st?.isDirectory()) { file = join(file, 'index.html'); st = await stat(file).catch(() => null); }
        if (!st && !extname(urlPath)) {
          // Astro-style /about -> /about.html, then a single-page app's index.html.
          const html = `${file}.html`;
          st = await stat(html).catch(() => null);
          if (st) file = html;
          else { file = join(dir, 'index.html'); st = await stat(file).catch(() => null); }
        }
        if (!st?.isFile()) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
        const l = await lstat(file);
        if (l.isSymbolicLink()) { res.writeHead(403).end(); return; }
        res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
        res.end(await readFile(file));
      } catch {
        res.writeHead(500).end();
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const t = setTimeout(() => server.close(), minutes * 60_000);
      t.unref();
      server.unref();
      previews.add(server);
      server.on('close', () => previews.delete(server));
      resolve({ port: server.address().port, server });
    });
  });
}

/** A run can end before its preview's timer: drop preview copies older than an hour. */
async function sweepPreviews(root = '/private/tmp') {
  const { readdir } = await import('node:fs/promises');
  for (const n of await readdir(root).catch(() => [])) {
    if (!n.startsWith('agent-preview-')) continue;
    const p = join(root, n);
    const st = await lstat(p).catch(() => null);
    if (st?.isDirectory() && Date.now() - st.mtimeMs > 3600_000) await rm(p, { recursive: true, force: true }).catch(() => {});
  }
}

export async function callTool(name, args, ctx) {
  const text = (t) => ({ content: [{ type: 'text', text: t }] });
  const fail = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
  const { config, run = runProc, exec } = ctx;

  if (name === 'run') {
    const repo = config.repos[args.repo];
    if (!repo) return fail(`No sandbox for ${args.repo}. Repos: ${Object.keys(config.repos).join(', ')}.`);
    if (!repo.tasks[args.task]) return fail(`No task ${args.task} for ${args.repo}. Tasks: ${Object.keys(repo.tasks).join(', ')}.`);
    const r = await sandboxRun({ config, repoName: args.repo, taskName: args.task, arg: args.arg, run, exec });
    if (r.error) return fail(r.error);
    await r.cleanup();
    return text(r.lines.join('\n'));
  }

  if (name === 'shell') {
    if (!config.shell) return fail('shell is not enabled.');
    if (!config.repos[args.repo]) return fail(`No sandbox for ${args.repo}. Repos: ${Object.keys(config.repos).join(', ')}.`);
    if (typeof args.command !== 'string') return fail('command must be a string.');
    const r = await sandboxRun({ config, repoName: args.repo, taskName: 'shell', run, exec, command: args.command });
    if (r.error) return fail(r.error);
    await r.cleanup();
    return text(r.lines.join('\n'));
  }

  if (name === 'preview') {
    const repo = config.repos[args.repo];
    if (!repo?.preview) return fail(`No preview for ${args.repo}.`);
    const r = await sandboxRun({ config, repoName: args.repo, taskName: repo.preview.task, run, exec });
    if (r.error) return fail(r.error);
    try {
      if (!r.ok) return fail([...r.lines, '', 'The build failed, so there is nothing to preview.'].join('\n'));
      const built = join(r.workDir, repo.preview.dir);
      if (!(await stat(built).then((s) => s.isDirectory(), () => false))) return fail(`The build passed but made no ${repo.preview.dir} folder.`);
      await sweepPreviews();
      const keepDir = await mkdtemp('/private/tmp/agent-preview-');
      await cp(built, keepDir, { recursive: true, verbatimSymlinks: true });
      const { port } = await (ctx.serve ?? servePreview)(await realpath(keepDir));
      return text([...r.lines, '', `Preview of ${args.repo} at http://127.0.0.1:${port}/ for ${PREVIEW_MINUTES} minutes (this Mac only). Open it with repl openTab, take screenshots, then say what you saw.`].join('\n'));
    } finally {
      await r.cleanup();
    }
  }

  return fail(`unknown tool ${name}`);
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  loadSandboxConfig, toolsFor, keepFile, writableBack, lsFilesArgs, tail, containerArgs, callTool, ARG_RE, servePreview,
} from './sandbox-tools.mjs';

const BASE = {
  workRoot: '/x/repos', cacheRoot: '/x/cache',
  services: { pg: { image: 'postgres:16', env: { POSTGRES_PASSWORD: 'x' }, ready: 'pg_isready', expose: { DB_HOST: '{ip}', DB_URL: 'postgres://u:x@{ip}:5432/db' } } },
  repos: {
    site: {
      image: 'node:22', install: 'npm ci --ignore-scripts',
      tasks: {
        build: 'npm run build',
        test: 'npm test',
        format: { cmd: 'npx prettier --write .', writeback: true },
        add: { cmd: 'npm install --ignore-scripts "$ARG"', network: true, writeback: true, arg: 'package' },
        itest: { cmd: 'npm run itest', services: ['pg'] },
      },
      preview: { task: 'build', dir: 'dist' },
    },
  },
};
const CFG = JSON.stringify(BASE);

/** A git work tree under <root>/repos/site with its git dir in <root>/git/site.git, as the repos tool makes it. */
async function makeTree(files = { 'src/a.js': '1' }) {
  const root = await mkdtemp(join(tmpdir(), 'sbx-test-'));
  const tree = join(root, 'repos', 'site');
  const gitDir = join(root, 'git', 'site.git');
  await mkdir(tree, { recursive: true });
  await mkdir(join(root, 'git'), { recursive: true });
  execFileSync('git', ['init', '-q', '--separate-git-dir', gitDir, tree]);
  await rm(join(tree, '.git'), { force: true });
  for (const [f, c] of Object.entries(files)) {
    await mkdir(join(tree, f, '..'), { recursive: true });
    await writeFile(join(tree, f), c);
  }
  const config = loadSandboxConfig(JSON.stringify({ ...BASE, workRoot: join(root, 'repos'), cacheRoot: join(root, 'cache'), gitRoot: join(root, 'git') }));
  return { root, tree, config };
}

/** A fake `container run` that applies `edit` to the mounted work dir and returns `code`. */
function fakeRun({ code = 0, edit } = {}) {
  const calls = [];
  const run = async (bin, args) => {
    const work = args[args.indexOf('-v') + 1].split(':')[0];
    calls.push({ args, files: (await readdir(work, { recursive: true })).sort() });
    const install = args.some((a) => a.endsWith('-install'));
    if (edit && !install) await edit(work);
    return { code: install ? 0 : code, out: '[1/6] x\nok', ms: 1000 };
  };
  return { run, calls };
}

test('config: needs roots, image and tasks; services must exist; tasks become objects', () => {
  assert.throws(() => loadSandboxConfig('{"repos":{}}'), /workRoot/);
  assert.throws(() => loadSandboxConfig('{"workRoot":"/a","cacheRoot":"/b","repos":{"x":{"image":"i","tasks":{}}}}'), /image and tasks/);
  assert.throws(() => loadSandboxConfig('{"workRoot":"/a","cacheRoot":"/b","repos":{"../x":{"image":"i","tasks":{"b":"c"}}}}'), /bad repo name/);
  assert.throws(() => loadSandboxConfig(JSON.stringify({ ...BASE, services: {} })), /unknown service pg/);
  assert.throws(() => loadSandboxConfig(JSON.stringify({ ...BASE, repos: { s: { image: 'i', tasks: { t: { cmd: 'x', services: ['pg'], network: true } } } } })), /both services and network/);
  const c = loadSandboxConfig(CFG);
  assert.equal(c.limits.cpus, 4);
  assert.deepEqual(c.repos.site.tasks.build, { cmd: 'npm run build', network: false, writeback: false, arg: null, services: [], env: {}, hostEnv: {}, note: '' });
  assert.equal(c.repos.site.tasks.add.arg, 'package');
});

test('tools: run takes repo, task and one arg, never a command; preview only for repos that have one', () => {
  const tools = toolsFor(loadSandboxConfig(CFG));
  const run = tools.find((t) => t.name === 'run');
  assert.deepEqual(run.inputSchema.properties.repo.enum, ['site']);
  assert.match(run.description, /format \(writes changes back\)/);
  assert.match(run.description, /add \(needs arg: package, writes changes back, uses network\)/);
  assert.match(run.description, /itest \(with pg\)/);
  assert.equal(run.inputSchema.additionalProperties, false);
  assert.ok(!('command' in run.inputSchema.properties));
  assert.deepEqual(tools.find((t) => t.name === 'preview').inputSchema.properties.repo.enum, ['site']);
});

test('copy filter drops .env files at any depth, .git and escapes; write-back also drops what the repos tool refuses', () => {
  assert.equal(keepFile('src/index.ts'), true);
  assert.equal(keepFile('.env'), false);
  assert.equal(keepFile('apps/web/.env.local'), false);
  assert.equal(keepFile('.git/config'), false);
  assert.equal(keepFile('../outside'), false);
  assert.equal(keepFile('/etc/passwd'), false);
  assert.equal(keepFile('.env.example'), true);
  assert.equal(keepFile('.env.local.example'), false);
  assert.equal(writableBack('package-lock.json'), true);
  assert.equal(writableBack('.github/workflows/ci.yml'), false);
  assert.equal(writableBack('certs/server.key'), false);
  assert.equal(writableBack('node_modules/x/index.js'), false);
});

test('arg: package specs pass, flags, shell and paths do not', () => {
  for (const ok of ['zod', 'zod@3.23.8', '@tanstack/react-query@^5', 'github.com/redis/go-redis/v9@v9.7.0', 'laravel/sanctum:^4.0']) assert.ok(ARG_RE.test(ok), ok);
  for (const bad of ['--global', '-g', 'a b', 'x;rm -rf /', '$(id)', '`id`', 'a|b', '"q"', '', 'a'.repeat(200)]) assert.ok(!ARG_RE.test(bad), bad);
});

test('container args: no network by default, a named internal network for services, env passed, no host env', () => {
  const base = { name: 'n', image: 'node:22', workDir: '/w', cacheDir: '/c', cpus: 2, memory: '1G', command: 'x' };
  const off = containerArgs(base);
  assert.deepEqual(off.slice(off.indexOf('--network'), off.indexOf('--network') + 2), ['--network', 'none']);
  assert.ok(off.includes('GOPROXY=off'));
  const on = containerArgs({ ...base, network: 'default' });
  assert.ok(!on.includes('--network'));
  const svc = containerArgs({ ...base, network: 'sbx-net', env: { DB_HOST: '10.0.0.2' } });
  assert.deepEqual(svc.slice(svc.indexOf('--network'), svc.indexOf('--network') + 2), ['--network', 'sbx-net']);
  assert.ok(svc.includes('DB_HOST=10.0.0.2'));
  assert.deepEqual(on.filter((a, i) => on[i - 1] === '-v'), ['/w:/work', '/c:/cache']);
  assert.ok(!on.some((a) => /TOKEN|SLACK|GITHUB/.test(a)));
});

test('log tail drops progress lines and keeps the end', () => {
  assert.equal(tail('[1/6] Fetching\nline a\n[2/6] x\nline b', 100), 'line a\nline b');
  assert.match(tail('a'.repeat(50), 10), /40 earlier characters cut/);
});

test('ls-files names an outside git dir when there is one, with hooks off', () => {
  const a = lsFilesArgs('/w/repo', '/g/repo.git');
  assert.deepEqual(a.slice(0, 4), ['--git-dir', '/g/repo.git', '--work-tree', '/w/repo']);
  assert.ok(a.includes('core.hooksPath=/dev/null'));
  assert.deepEqual(lsFilesArgs('/w/repo', null).slice(0, 2), ['-C', '/w/repo']);
});

test('refused before anything runs: unknown repo or task, missing work tree, bad or missing arg, arg where none is taken', async () => {
  const config = loadSandboxConfig(CFG);
  let ran = 0;
  const run = async () => { ran++; return { code: 0, out: '', ms: 1 }; };
  assert.ok((await callTool('run', { repo: 'nope', task: 'build' }, { config, run })).isError);
  assert.ok((await callTool('run', { repo: 'site', task: 'rm -rf /' }, { config, run })).isError);
  assert.ok((await callTool('run', { repo: 'site', task: 'build' }, { config, run })).isError);
  const { root, config: c2 } = await makeTree();
  assert.match((await callTool('run', { repo: 'site', task: 'add' }, { config: c2, run })).content[0].text, /needs arg/);
  assert.match((await callTool('run', { repo: 'site', task: 'add', arg: '--global' }, { config: c2, run })).content[0].text, /needs arg/);
  assert.match((await callTool('run', { repo: 'site', task: 'add', arg: '../evil' }, { config: c2, run })).content[0].text, /needs arg/);
  assert.match((await callTool('run', { repo: 'site', task: 'build', arg: 'zod' }, { config: c2, run })).content[0].text, /takes no arg/);
  assert.equal(ran, 0);
  await rm(root, { recursive: true, force: true });
});

test('a plain run copies without .env, installs online, runs offline, writes nothing back, and cleans up', async () => {
  const { root, tree, config } = await makeTree({ 'src/a.js': '1', '.env': 'SECRET=1', '.gitignore': 'dist/\n', 'dist/old.js': 'x' });
  const { run, calls } = fakeRun({ edit: async (w) => writeFile(join(w, 'src', 'a.js'), 'changed') });
  const r = await callTool('run', { repo: 'site', task: 'build' }, { config, run });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].args.includes('--network'), 'install is online');
  assert.ok(calls[1].args.includes('none'), 'task is offline');
  assert.deepEqual(calls[0].files, ['.gitignore', 'src', 'src/a.js']);
  assert.equal(await readFile(join(tree, 'src', 'a.js'), 'utf8'), '1', 'a plain task never writes back');
  await assert.rejects(readdir(calls[0].args[calls[0].args.indexOf('-v') + 1].split(':')[0]));
  await rm(root, { recursive: true, force: true });
});

test('write-back: changed and new files come back, refused kinds and links do not, removals are only reported', async () => {
  const { root, tree, config } = await makeTree({ 'src/a.js': 'ugly', 'src/b.js': 'keep', 'src/gone.js': 'x', '.gitignore': 'node_modules/\n' });
  const { run } = fakeRun({
    edit: async (w) => {
      await writeFile(join(w, 'src', 'a.js'), 'pretty');
      await writeFile(join(w, 'src', 'new.js'), 'new');
      await mkdir(join(w, '.github', 'workflows'), { recursive: true });
      await writeFile(join(w, '.github', 'workflows', 'x.yml'), 'evil');
      await writeFile(join(w, '.env'), 'SECRET=1');
      await mkdir(join(w, 'node_modules', 'p'), { recursive: true });
      await writeFile(join(w, 'node_modules', 'p', 'i.js'), 'dep');
      await symlink('/etc/hosts', join(w, 'src', 'link.js'));
      await rm(join(w, 'src', 'gone.js'));
    },
  });
  const r = await callTool('run', { repo: 'site', task: 'format' }, { config, run });
  const t = r.content[0].text;
  assert.ok(!r.isError, t);
  assert.equal(await readFile(join(tree, 'src', 'a.js'), 'utf8'), 'pretty');
  assert.equal(await readFile(join(tree, 'src', 'new.js'), 'utf8'), 'new');
  assert.equal(await readFile(join(tree, 'src', 'b.js'), 'utf8'), 'keep');
  assert.equal(await readFile(join(tree, 'src', 'gone.js'), 'utf8'), 'x', 'deletions are not applied');
  await assert.rejects(readFile(join(tree, '.github', 'workflows', 'x.yml')));
  await assert.rejects(readFile(join(tree, '.env')));
  await assert.rejects(readFile(join(tree, 'node_modules', 'p', 'i.js')));
  await assert.rejects(readFile(join(tree, 'src', 'link.js')));
  assert.match(t, /Wrote back 2 file\(s\)/);
  assert.match(t, /\.github\/workflows\/x\.yml \(refused kind of file\)/);
  assert.match(t, /NOT removed from your tree[^\n]*\n {2}src\/gone\.js/);
  await rm(root, { recursive: true, force: true });
});

test('write-back: a failed task writes nothing back; an arg task gets ARG and network', async () => {
  const { root, tree, config } = await makeTree({ 'src/a.js': 'ugly' });
  const failed = fakeRun({ code: 1, edit: async (w) => writeFile(join(w, 'src', 'a.js'), 'half') });
  const r = await callTool('run', { repo: 'site', task: 'format' }, { config, run: failed.run });
  assert.match(r.content[0].text, /Nothing was written back, because the task failed/);
  assert.equal(await readFile(join(tree, 'src', 'a.js'), 'utf8'), 'ugly');
  const add = fakeRun({ edit: async (w) => writeFile(join(w, 'package-lock.json'), '{"lock":1}') });
  const r2 = await callTool('run', { repo: 'site', task: 'add', arg: 'zod@3.23.8' }, { config, run: add.run });
  const taskCall = add.calls[1].args;
  assert.ok(!taskCall.includes('--network'), 'add runs with network');
  assert.ok(taskCall.includes('ARG=zod@3.23.8'));
  assert.equal(taskCall.at(-1), 'npm install --ignore-scripts "$ARG"');
  assert.match(r2.content[0].text, /package-lock\.json/);
  assert.equal(await readFile(join(tree, 'package-lock.json'), 'utf8'), '{"lock":1}');
  await rm(root, { recursive: true, force: true });
});

test('services: an internal network, the service started and ready, its address in the task env, then all removed', async () => {
  const { root, config } = await makeTree();
  const execs = [];
  const exec = async (bin, args) => {
    execs.push(args);
    if (args[0] === 'inspect') return { code: 0, out: '{"status":{"networks":[{"ipv4Address":"192.168.130.2/24"}]}}' };
    return { code: 0, out: '' };
  };
  const { run, calls } = fakeRun();
  const r = await callTool('run', { repo: 'site', task: 'itest' }, { config, run, exec });
  assert.ok(!r.isError, r.content[0].text);
  const net = execs.find((a) => a[0] === 'network' && a[1] === 'create');
  assert.ok(net.includes('--internal'));
  const svc = execs.find((a) => a[0] === 'run' && a.includes('-d'));
  assert.ok(svc.includes('postgres:16') && svc.includes('POSTGRES_PASSWORD=x') && svc.includes(net[3]));
  assert.ok(execs.some((a) => a[0] === 'exec' && a.at(-1) === 'pg_isready'));
  const task = calls[1].args;
  assert.deepEqual(task.slice(task.indexOf('--network'), task.indexOf('--network') + 2), ['--network', net[3]]);
  assert.ok(task.includes('DB_HOST=192.168.130.2') && task.includes('DB_URL=postgres://u:x@192.168.130.2:5432/db'));
  assert.ok(execs.some((a) => a[0] === 'rm' && a[1] === '-f'), 'service removed');
  assert.ok(execs.some((a) => a[0] === 'network' && a[1] === 'delete' && a[2] === net[3]), 'network removed');
  await rm(root, { recursive: true, force: true });
});

test('services: a service that never gets ready stops the run, and is still removed', async () => {
  const { root, config: c } = await makeTree();
  const config = { ...c, limits: { ...c.limits, serviceReadySec: 1 } };
  const execs = [];
  const exec = async (bin, args) => { execs.push(args); return { code: args[0] === 'exec' ? 1 : 0, out: '' }; };
  const { run, calls } = fakeRun();
  const r = await callTool('run', { repo: 'site', task: 'itest' }, { config, run, exec });
  assert.match(r.content[0].text, /was not ready within 1 s/);
  assert.equal(calls.length, 1, 'only install ran');
  assert.ok(execs.some((a) => a[0] === 'rm' && a[1] === '-f'));
  assert.ok(execs.some((a) => a[0] === 'network' && a[1] === 'delete'));
  await rm(root, { recursive: true, force: true });
});

test('hostEnv: a value from a file on this Mac reaches the task and is scrubbed from the log', async () => {
  const { root, config: c } = await makeTree();
  await writeFile(join(root, 'host.env'), 'TOKEN_X=s3cr3t-value\n');
  const config = structuredClone(c);
  config.repos.site.tasks.build.hostEnv = { TOKEN_X: { file: join(root, 'host.env') } };
  const run = async (bin, args) => ({ code: 0, out: args.includes('TOKEN_X=s3cr3t-value') ? 'echo s3cr3t-value' : '', ms: 1 });
  const r = await callTool('run', { repo: 'site', task: 'build' }, { config, run });
  assert.doesNotMatch(r.content[0].text, /s3cr3t-value/);
  assert.match(r.content[0].text, /echo \*\*\*/);
  await rm(root, { recursive: true, force: true });
});

test('preview: builds, serves the output on 127.0.0.1, falls back to index.html, refuses paths out', async () => {
  const { root, config } = await makeTree();
  const { run } = fakeRun({ edit: async (w) => { await mkdir(join(w, 'dist', 'about'), { recursive: true }); await writeFile(join(w, 'dist', 'index.html'), '<h1>home</h1>'); await writeFile(join(w, 'dist', 'about', 'index.html'), 'about'); } });
  let served;
  const serve = async (dir) => { served = await servePreview(dir, { minutes: 1 }); return served; };
  const r = await callTool('preview', { repo: 'site' }, { config, run, serve });
  assert.ok(!r.isError, r.content[0].text);
  const base = `http://127.0.0.1:${served.port}`;
  assert.match(r.content[0].text, new RegExp(base.replace(/[.:/]/g, '\\$&')));
  assert.equal(await (await fetch(`${base}/`)).text(), '<h1>home</h1>');
  assert.equal(await (await fetch(`${base}/about`)).text(), 'about');
  assert.equal(await (await fetch(`${base}/some/app/route`)).text(), '<h1>home</h1>');
  assert.notEqual((await fetch(`${base}/..%2f..%2fetc/hosts`)).status, 200);
  served.server.close();
  await rm(root, { recursive: true, force: true });
});

test('write-back stays quiet about refused files the task did not change', async () => {
  const { root, config } = await makeTree({ 'src/a.js': 'ugly', '.github/workflows/ci.yml': 'on: push', '.env.example.dev': 'A=1' });
  const { run } = fakeRun({ edit: async (w) => writeFile(join(w, 'src', 'a.js'), 'pretty') });
  const t = (await callTool('run', { repo: 'site', task: 'format' }, { config, run })).content[0].text;
  assert.match(t, /Wrote back 1 file\(s\)/);
  assert.doesNotMatch(t, /Not written back/);
  await rm(root, { recursive: true, force: true });
});

test('setup: runs after install with network and its host value, scrubbed; a missing value stops the run', async () => {
  const { root, config: c } = await makeTree();
  await writeFile(join(root, 'lic.env'), 'LICENSE_TOKEN=lic-123456\n');
  const config = structuredClone(c);
  config.repos.site.setup = { cmd: 'node node_modules/pro/postinstall.js', network: true, writeback: false, arg: null, services: [], env: {}, hostEnv: { LICENSE_TOKEN: { file: join(root, 'lic.env') } }, note: '' };
  const seen = [];
  const run = async (bin, args) => { seen.push(args); return { code: 0, out: args.includes('LICENSE_TOKEN=lic-123456') ? 'token lic-123456 ok' : 'ok', ms: 1 }; };
  const r = await callTool('run', { repo: 'site', task: 'build' }, { config, run });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(seen.length, 3, 'install, setup, task');
  const setup = seen[1];
  assert.ok(!setup.includes('--network'), 'setup has network');
  assert.equal(setup.at(-1), 'node node_modules/pro/postinstall.js');
  assert.ok(!seen[2].includes('LICENSE_TOKEN=lic-123456'), 'the task itself never gets the setup secret');
  assert.match(r.content[0].text, /setup \(network on\): exit 0/);
  await writeFile(join(root, 'lic.env'), 'OTHER=1\n');
  const r2 = await callTool('run', { repo: 'site', task: 'build' }, { config, run });
  assert.match(r2.content[0].text, /setup needs LICENSE_TOKEN from this Mac, and it is not set\. Ask Rafli\./);
  await rm(root, { recursive: true, force: true });
});

test('arch: an amd64 repo runs every step under Rosetta, a bad arch is refused, repo limits override', async () => {
  assert.throws(() => loadSandboxConfig(JSON.stringify({ ...BASE, repos: { s: { image: 'i', arch: 'mips', tasks: { t: 'x' } } } })), /arch must be one of/);
  const c = loadSandboxConfig(JSON.stringify({ ...BASE, repos: { s: { image: 'i', arch: 'amd64', installRunsCode: true, limits: { taskTimeoutSec: 2400, logTailBytes: 1 }, tasks: { t: 'x' } } } }));
  assert.equal(c.repos.s.arch, 'amd64');
  assert.deepEqual(c.repos.s.limits, { taskTimeoutSec: 2400 }, 'only timeouts, memory and cpus can be set per repo');
  const plain = containerArgs({ name: 'n', image: 'i', workDir: '/w', cacheDir: '/c', cpus: 2, memory: '1G', command: 'x' });
  assert.ok(!plain.includes('--platform') && !plain.includes('--rosetta'));
  assert.ok(plain.includes('GRADLE_USER_HOME=/cache/gradle') && plain.includes('ANDROID_HOME=/cache/android-sdk'));

  const { root, config } = await makeTree();
  Object.assign(config.repos.site, { arch: 'amd64', installRunsCode: true, limits: { taskTimeoutSec: 1234 } });
  const seen = [];
  const { run, calls } = fakeRun();
  const r = await callTool('run', { repo: 'site', task: 'build' }, { config, run: async (bin, args, opts) => { seen.push(opts.timeoutSec); return run(bin, args, opts); } });
  assert.ok(!r.isError, r.content[0].text);
  for (const call of calls) {
    const i = call.args.indexOf('--platform');
    assert.deepEqual(call.args.slice(i, i + 3), ['--platform', 'linux/amd64', '--rosetta']);
  }
  assert.match(r.content[0].text, /runs the build's own scripts/);
  assert.equal(seen[1], 1234, 'the repo task timeout is used');
  await rm(root, { recursive: true, force: true });
});

test('shell: off unless enabled; runs the own command with no network, own cache copy, no setup, no secrets, nothing back', async () => {
  assert.throws(() => loadSandboxConfig(JSON.stringify({ ...BASE, shell: 'yes' })), /shell must be true or false/);
  const { root, tree, config: c } = await makeTree({ 'src/a.js': 'original' });
  assert.equal(c.shell, false);
  assert.ok(!toolsFor(c).some((t) => t.name === 'shell'), 'not offered by default');
  assert.match((await callTool('shell', { repo: 'site', command: 'ls' }, { config: c, run: fakeRun().run })).content[0].text, /not enabled/);

  const config = { ...structuredClone(c), shell: true };
  await writeFile(join(root, 'lic.env'), 'LICENSE_TOKEN=lic-123456\n');
  config.repos.site.setup = { cmd: 'node setup.js', network: true, writeback: false, arg: null, services: [], env: {}, hostEnv: { LICENSE_TOKEN: { file: join(root, 'lic.env') } }, note: '' };
  const tool = toolsFor(config).find((t) => t.name === 'shell');
  assert.ok(tool && tool.inputSchema.required.includes('command'));

  const execs = [];
  const exec = async (bin, args) => {
    execs.push([bin, ...args]);
    if (bin === 'cp') await mkdir(args.at(-1), { recursive: true });
    return { code: 0, out: '' };
  };
  const { run, calls } = fakeRun({ edit: async (work) => writeFile(join(work, 'src/a.js'), 'changed in vm') });
  const r = await callTool('shell', { repo: 'site', command: 'node -e "console.log(1)" && echo done' }, { config, run, exec });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(calls.length, 2, 'install then the command: no setup step');
  const [install, own] = calls.map((x) => x.args);
  assert.ok(!install.includes('--network'), 'install keeps its network');
  assert.deepEqual(own.slice(own.indexOf('--network'), own.indexOf('--network') + 2), ['--network', 'none']);
  assert.equal(own.at(-1), 'node -e "console.log(1)" && echo done');
  assert.ok(!own.some((a) => a.includes('lic-123456')), 'no secret reaches it');
  const cacheMount = (args) => args[args.indexOf('-v', args.indexOf('-v') + 1) + 1].split(':')[0];
  assert.notEqual(cacheMount(own), config.cacheRoot, 'never the shared cache');
  assert.equal(cacheMount(install), cacheMount(own), 'install fills the same private copy');
  const cp = execs.find((e) => e[0] === 'cp');
  assert.deepEqual(cp.slice(0, 3), ['cp', '-cR', config.cacheRoot]);
  assert.ok(execs.some((e) => e[0] === 'chmod'), 'the copy is made writable so it can be deleted');
  assert.equal(await readFile(join(tree, 'src/a.js'), 'utf8'), 'original', 'nothing written back');
  assert.match(r.content[0].text, /shell \(no network\): exit 0[\s\S]*Nothing was written back/);

  for (const command of ['', '   ', 'x'.repeat(4001)]) {
    assert.equal((await callTool('shell', { repo: 'site', command }, { config, run, exec })).isError, true);
  }
  assert.equal((await callTool('shell', { repo: 'nope', command: 'ls' }, { config, run, exec })).isError, true);
  await rm(root, { recursive: true, force: true });
});

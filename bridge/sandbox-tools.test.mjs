import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadSandboxConfig, toolsFor, keepFile, lsFilesArgs, tail, containerArgs, callTool } from './sandbox-tools.mjs';

const CFG = JSON.stringify({
  workRoot: '/x/repos', cacheRoot: '/x/cache',
  repos: { site: { image: 'node:22', install: 'npm ci --ignore-scripts', tasks: { build: 'npm run build', test: 'npm test' } } },
});

test('config needs work root, cache root, an image and tasks per repo', () => {
  assert.throws(() => loadSandboxConfig('{"repos":{}}'), /workRoot/);
  assert.throws(() => loadSandboxConfig('{"workRoot":"/a","cacheRoot":"/b","repos":{"x":{"image":"i","tasks":{}}}}'), /image and tasks/);
  assert.throws(() => loadSandboxConfig('{"workRoot":"/a","cacheRoot":"/b","repos":{"../x":{"image":"i","tasks":{"b":"c"}}}}'), /bad repo name/);
  const c = loadSandboxConfig(CFG);
  assert.equal(c.limits.cpus, 4);
  assert.equal(c.limits.memory, '6G');
});

test('the tool offers repos as an enum and lists their tasks, never a free command', () => {
  const [tool] = toolsFor(loadSandboxConfig(CFG));
  assert.deepEqual(tool.inputSchema.properties.repo.enum, ['site']);
  assert.match(tool.description, /site: build, test/);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.ok(!('command' in tool.inputSchema.properties));
});

test('copy filter drops .env files at any depth, .git and escapes', () => {
  assert.equal(keepFile('src/index.ts'), true);
  assert.equal(keepFile('.env'), false);
  assert.equal(keepFile('apps/web/.env.local'), false);
  assert.equal(keepFile('.ENV.bak.1'), false);
  assert.equal(keepFile('.git/config'), false);
  assert.equal(keepFile('../outside'), false);
  assert.equal(keepFile('/etc/passwd'), false);
  assert.equal(keepFile('docs/environment.md'), true);
  assert.equal(keepFile('.env.example'), true);
  assert.equal(keepFile('.env.example.dev'), true);
  assert.equal(keepFile('.env.examples-real'), false);
  assert.equal(keepFile('.env.local.example'), false);
});

test('ls-files names an outside git dir when there is one, with hooks off', () => {
  const a = lsFilesArgs('/w/repo', '/g/repo.git');
  assert.deepEqual(a.slice(0, 4), ['--git-dir', '/g/repo.git', '--work-tree', '/w/repo']);
  assert.ok(a.includes('core.hooksPath=/dev/null'));
  assert.deepEqual(lsFilesArgs('/w/repo', null).slice(0, 2), ['-C', '/w/repo']);
});

test('an empty copy is refused instead of building nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbx-test-'));
  await mkdir(join(root, 'repos', 'site'), { recursive: true });
  execFileSync('git', ['init', '-q', join(root, 'repos', 'site')]);
  const config = loadSandboxConfig(JSON.stringify({ ...JSON.parse(CFG), workRoot: join(root, 'repos'), cacheRoot: join(root, 'cache') }));
  let n = 0;
  const r = await callTool('run', { repo: 'site', task: 'build' }, { config, run: async () => { n++; return { code: 0, out: '', ms: 1 }; } });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /no files to copy/);
  assert.equal(n, 0);
  await rm(root, { recursive: true, force: true });
});

test('only the task phase is offline, and no host env reaches the VM', () => {
  const base = { name: 'n', image: 'node:22', workDir: '/w', cacheDir: '/c', cpus: 2, memory: '1G', command: 'x' };
  const on = containerArgs({ ...base, offline: false });
  const off = containerArgs({ ...base, offline: true });
  assert.ok(!on.includes('none'));
  assert.deepEqual(off.slice(off.indexOf('--network'), off.indexOf('--network') + 2), ['--network', 'none']);
  assert.ok(off.includes('GOPROXY=off'));
  assert.ok(on.includes('--rm'));
  const mounts = on.filter((a, i) => on[i - 1] === '-v');
  assert.deepEqual(mounts, ['/w:/work', '/c:/cache']);
  assert.ok(!on.some((a) => /TOKEN|SLACK|GITHUB/.test(a)));
});

test('log tail drops progress lines and keeps the end', () => {
  const t = tail('[1/6] Fetching\nline a\n[2/6] x\nline b', 100);
  assert.equal(t, 'line a\nline b');
  assert.match(tail('a'.repeat(50), 10), /40 earlier characters cut/);
});

test('unknown repo, unknown task and missing work tree are refused before anything runs', async () => {
  const config = loadSandboxConfig(CFG);
  let ran = 0;
  const run = async () => { ran++; return { code: 0, out: '', ms: 1 }; };
  assert.ok((await callTool('run', { repo: 'nope', task: 'build' }, { config, run })).isError);
  assert.ok((await callTool('run', { repo: 'site', task: 'rm -rf /' }, { config, run })).isError);
  assert.ok((await callTool('run', { repo: 'site', task: 'build' }, { config, run })).isError);
  assert.equal(ran, 0);
});

test('a run copies the work tree without .env, installs online, runs the task offline, and cleans up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbx-test-'));
  const tree = join(root, 'repos', 'site');
  await mkdir(join(tree, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', tree]);
  await writeFile(join(tree, 'src', 'a.js'), '1');
  await writeFile(join(tree, '.env'), 'SECRET=1');
  await writeFile(join(tree, '.gitignore'), 'dist/\n');
  await mkdir(join(tree, 'dist'));
  await writeFile(join(tree, 'dist', 'old.js'), 'x');
  const config = loadSandboxConfig(JSON.stringify({ ...JSON.parse(CFG), workRoot: join(root, 'repos'), cacheRoot: join(root, 'cache') }));
  const calls = [];
  const run = async (bin, args) => {
    const work = args[args.indexOf('-v') + 1].split(':')[0];
    calls.push({ args, files: (await readdir(work, { recursive: true })).sort() });
    return { code: 0, out: '[1/6] x\nok', ms: 1000 };
  };
  const r = await callTool('run', { repo: 'site', task: 'build' }, { config, run });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].args.includes('none'), 'install is online');
  assert.ok(calls[1].args.includes('none'), 'task is offline');
  assert.equal(calls[1].args.at(-1), 'npm run build');
  assert.deepEqual(calls[0].files, ['.gitignore', 'src', 'src/a.js']);
  assert.match(r.content[0].text, /build PASSED/);
  const tmpLeft = calls[0].args[calls[0].args.indexOf('-v') + 1].split(':')[0];
  await assert.rejects(readdir(tmpLeft));
  await rm(root, { recursive: true, force: true });
});

test('a failed install stops before the task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sbx-test-'));
  const tree = join(root, 'repos', 'site');
  await mkdir(tree, { recursive: true });
  execFileSync('git', ['init', '-q', tree]);
  await writeFile(join(tree, 'package.json'), '{}');
  const config = loadSandboxConfig(JSON.stringify({ ...JSON.parse(CFG), workRoot: join(root, 'repos'), cacheRoot: join(root, 'cache') }));
  let n = 0;
  const r = await callTool('run', { repo: 'site', task: 'test' }, { config, run: async () => { n++; return { code: 1, out: 'npm ERR', ms: 1 }; } });
  assert.equal(n, 1);
  assert.match(r.content[0].text, /install failed, so test did not run/);
  await rm(root, { recursive: true, force: true });
});

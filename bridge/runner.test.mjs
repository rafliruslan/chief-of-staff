import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArgs, runAgent, contextTokensOf, alertAuthFailure, AUTH_FAILURE_TEXT } from './runner.mjs';

const base = { prompt: 'hi', sessionId: 'abc', isNew: true };

test('the run streams, so the supervisor can mirror it', () => {
  const args = buildArgs(base);
  // --verbose is not decoration: the CLI refuses stream-json with --print
  // without it, and every run would die on startup.
  assert.equal(args.join(' ').includes('--output-format stream-json --verbose'), true);
});

test('a new run with an id assigns it', () => {
  assert.deepEqual(buildArgs(base).slice(5, 7), ['--session-id', 'abc']);
});

test('a continuing run resumes it', () => {
  assert.deepEqual(buildArgs({ ...base, isNew: false }).slice(5, 7), ['--resume', 'abc']);
});

test('a new run with no id passes no flag rather than a null argv entry', () => {
  // Routines have no thread to derive an id from. spawn throws on a null
  // argument, which would kill the run before the CLI ever started.
  const args = buildArgs({ ...base, sessionId: null });
  assert.equal(args.includes('--session-id'), false);
  assert.equal(args.every((a) => typeof a === 'string'), true);
});

// --- the mirrored run ------------------------------------------------------

/** A fake `claude` that emits the given stdout chunks, then exits. */
function fakeSpawn(chunks, code = 0) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      for (const c of chunks) child.stdout.emit('data', c);
      child.emit('close', code);
    });
    return child;
  };
}

const line = (o) => `${JSON.stringify(o)}\n`;
const RESULT = { type: 'result', subtype: 'success', result: 'done', session_id: 'abc' };

test('a run writes its own transcript and reports the range it wrote', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'runner-')), 'abc.jsonl');
  const res = await runAgent({
    ...base,
    transcriptPath: path,
    spawnFn: fakeSpawn([
      line({ type: 'system', subtype: 'init', model: 'sonnet' }),
      line({ type: 'system', subtype: 'hook_started' }),
      line({ type: 'assistant', message: { content: 'working' } }),
      line(RESULT),
    ]),
  });

  assert.equal(res.ok, true);
  assert.equal(res.text, 'done');

  const written = await readFile(path, 'utf8');
  assert.equal(written.includes('hook_started'), false, 'hook noise is dropped');
  assert.equal(written.includes('"subtype":"init"'), true);
  assert.equal(written.includes('working'), true);
  assert.equal(res.range.offset, 0);
  assert.equal(res.range.bytes, Buffer.byteLength(written));
});

test('an object split across two chunks still reaches the transcript', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'runner-')), 'abc.jsonl');
  const whole = line({ type: 'assistant', message: { content: 'split' } });
  const res = await runAgent({
    ...base,
    transcriptPath: path,
    spawnFn: fakeSpawn([whole.slice(0, 14), whole.slice(14), line(RESULT)]),
  });

  assert.equal(res.ok, true);
  assert.equal((await readFile(path, 'utf8')).includes('split'), true);
});

test('a run killed before its result keeps what it wrote and reports failure', async () => {
  // What !stop looks like: real output, then a half line and a non-zero exit.
  const path = join(await mkdtemp(join(tmpdir(), 'runner-')), 'abc.jsonl');
  const res = await runAgent({
    ...base,
    transcriptPath: path,
    spawnFn: fakeSpawn([
      line({ type: 'assistant', message: { content: 'partway' } }),
      '{"type":"resu',
    ], 143),
  });

  assert.equal(res.ok, false);
  const written = await readFile(path, 'utf8');
  assert.equal(written.includes('partway'), true);
  assert.equal(written.includes('resu'), false, 'the half line is never written');
  assert.equal(res.range.bytes, Buffer.byteLength(written));
});

test('without a transcript path the run still parses its result', async () => {
  const res = await runAgent({ ...base, spawnFn: fakeSpawn([line(RESULT)]) });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'done');
});

test('the transcript records what was asked, which the stream never echoes', async () => {
  // Its `user` events are tool results, not the prompt. Without this every
  // mirrored session listed as "(no task recorded)" and lost its permalink.
  const path = join(await mkdtemp(join(tmpdir(), 'runner-')), 'abc.jsonl');
  await runAgent({
    ...base,
    prompt: 'check the affiliate queue',
    transcriptPath: path,
    spawnFn: fakeSpawn([line(RESULT)]),
  });
  const first = JSON.parse((await readFile(path, 'utf8')).split('\n')[0]);
  assert.equal(first.type, 'user');
  assert.equal(first.message.content, 'check the affiliate queue');
});

test('a run that dies instantly still records what it was asked', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'runner-')), 'abc.jsonl');
  const res = await runAgent({
    ...base, prompt: 'the ask', transcriptPath: path, spawnFn: fakeSpawn([], 1),
  });
  assert.equal(res.ok, false);
  assert.equal((await readFile(path, 'utf8')).includes('the ask'), true);
});

test('both spellings of the script tool are disallowed on every run', () => {
  // Whatever the caller passes, the module list applies. A machine on the old
  // config name must not be the one that loses the guard.
  const args = buildArgs({ prompt: 'x', sessionId: 'a', isNew: true });
  const denied = args[args.indexOf('--disallowedTools') + 1];
  assert.ok(denied.includes('mcp__brave__browser_run_code_unsafe'));
  assert.ok(denied.includes('mcp__browser__browser_run_code_unsafe'));
  assert.ok(denied.includes('Task'));
});

test('every run carries the fence hook', () => {
  // Page content, documents and other people's messages arrive fenced as
  // data. Applied in buildArgs so no caller can leave it off.
  const args = buildArgs({ prompt: 'x', sessionId: 'a', isNew: true });
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const hook = settings.hooks.PostToolUse[0];
  assert.equal(hook.matcher, 'mcp__.*');
  assert.match(hook.hooks[0].command, /fence-hook\.mjs"$/);
});

const call = (u) => ({ type: 'assistant', message: { usage: u } });

test('contextTokensOf is the size of the last call, not a total across calls', () => {
  const objects = [
    call({ input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 500 }),
    { type: 'user', message: {} },
    call({ input_tokens: 5, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 1_000 }),
    { type: 'result', usage: { input_tokens: 999_999 } },
  ];
  assert.equal(contextTokensOf(objects), 121_005);
});

test('contextTokensOf is null when the stream has no usage', () => {
  assert.equal(contextTokensOf([]), null);
  assert.equal(contextTokensOf(undefined), null);
  assert.equal(contextTokensOf([{ type: 'assistant', message: {} }, { type: 'result' }]), null);
});

test('a sign-in failure gets a plain message and one alert; a failed task that mentions a login does not', async () => {
  const alerts = [];
  const onAuthFailure = (d) => alerts.push(d);
  const auth = await runAgent({
    ...base, onAuthFailure,
    spawnFn: fakeSpawn([line({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: 'abc' })], 1),
  });
  assert.equal(auth.ok, false);
  assert.equal(auth.authFailure, true);
  assert.equal(auth.text, AUTH_FAILURE_TEXT);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(alerts, ['Invalid API key · Please run /login']);

  // The CLI dying before any result line counts too.
  const early = await runAgent({ ...base, onAuthFailure, spawnFn: fakeSpawn(['OAuth token has expired. Please obtain a new token.\n'], 1) });
  assert.equal(early.authFailure, true);

  // A successful run that talks about a website's login is left alone.
  const fine = await runAgent({ ...base, onAuthFailure, spawnFn: fakeSpawn([line({ ...RESULT, result: 'Shopify said: please run /login again' })]) });
  assert.equal(fine.ok, true);
  assert.equal(fine.authFailure, undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(alerts.length, 2);
});

test('the sign-in alert DMs the operator at most once every two hours', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-alert-'));
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(dir, 'env'), 'SLACK_BOT_TOKEN=xoxb-test\nALLOWED_USER=UOP\n');
  const sent = [];
  const fetchFn = async (url, init) => { sent.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization }); return { ok: true }; };
  const opts = { envPath: join(dir, 'env'), stampPath: join(dir, 'state', 'auth-alert.json'), fetchFn };
  assert.equal(await alertAuthFailure('Not logged in', { ...opts, now: 1_000_000 }), true);
  assert.equal(await alertAuthFailure('Not logged in', { ...opts, now: 1_000_000 + 60 * 60 * 1000 }), false, 'an hour later: quiet');
  assert.equal(await alertAuthFailure('Not logged in', { ...opts, now: 1_000_000 + 3 * 60 * 60 * 1000 }), true, 'three hours later: again');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.channel, 'UOP');
  assert.match(sent[0].body.text, /login .*stopped working[\s\S]*Not logged in/);
  assert.equal(sent[0].auth, 'Bearer xoxb-test');
});

test('every run labels its Aside calls, ahead of any extra agent hooks', () => {
  const args = buildArgs({ prompt: 'p', sessionId: 's', isNew: true });
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const pre = settings.hooks.PreToolUse;
  assert.equal(pre[0].matcher, 'mcp__aside__(repl|exec)');
  assert.match(pre[0].hooks[0].command, /aside-label-hook\.mjs"$/);
});

test('runTitle reaches the run as AGENT_RUN_TITLE, and no title leaves the env as it was', async () => {
  const seen = [];
  const spawnFn = (bin, args, opts) => {
    seen.push(opts.env);
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {};
    setImmediate(() => c.emit('close', 0));
    return c;
  };
  await runAgent({ prompt: 'p', sessionId: 's', isNew: true, spawnFn, runTitle: 'Slack DM: hi' });
  await runAgent({ prompt: 'p', sessionId: 's', isNew: true, spawnFn });
  assert.equal(seen[0].AGENT_RUN_TITLE, 'Slack DM: hi');
  assert.equal(seen[1], process.env);
});

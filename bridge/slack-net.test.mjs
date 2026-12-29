import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { slackReachable, waitForSlack } from './slack-net.mjs';
import { createLastUp } from './last-up.mjs';

test('any answer from Slack counts as reachable, no answer does not', async () => {
  assert.equal(await slackReachable({ fetchFn: async () => new Response('busy', { status: 503 }) }), true);
  assert.equal(await slackReachable({ fetchFn: async () => { throw new TypeError('fetch failed'); } }), false);
});

test('a probe that hangs is cut off', async () => {
  const hang = (_, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
  // A live timer, as AbortSignal.timeout does not keep the process alive.
  const alive = setTimeout(() => {}, 2000);
  assert.equal(await slackReachable({ fetchFn: hang, timeoutMs: 10 }), false);
  clearTimeout(alive);
});

test('waitForSlack polls until Slack answers and logs only the two ends', async () => {
  const answers = [false, false, false, true];
  const slept = [];
  const lines = [];
  let t = 0;
  await waitForSlack({ reachable: async () => answers.shift(), sleep: async (ms) => { slept.push(ms); t += ms; }, now: () => t, log: { log: (s) => lines.push(s) } });
  assert.deepEqual(slept, [5000, 5000, 5000]);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /back after 15s/);
});

test('waitForSlack says nothing when the network is fine', async () => {
  const lines = [];
  await waitForSlack({ reachable: async () => true, log: { log: (s) => lines.push(s) } });
  assert.deepEqual(lines, []);
});

test('last-up survives a restart, and a missing or broken file is null', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'last-up-')), 'state', 'last-up.json');
  assert.equal(await createLastUp({ path }).read(), null);
  await createLastUp({ path }).write(1234);
  assert.equal(await createLastUp({ path }).read(), 1234);
  await writeFile(path, '{"at":');
  assert.equal(await createLastUp({ path }).read(), null);
});

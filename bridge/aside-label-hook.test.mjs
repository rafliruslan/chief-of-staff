import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agentLabel, labelled, runTitle } from './aside-label-hook.mjs';

const HOOK = fileURLToPath(new URL('./aside-label-hook.mjs', import.meta.url));

test('the agent name comes from AGENT_LABEL, else the workspace folder', () => {
  assert.equal(agentLabel({ AGENT_LABEL: 'hammock' }), 'Hammock');
  assert.equal(agentLabel({ AGENT_WORKSPACE: '/Users/x/A1C/agent/tara-workspace' }), 'Tara');
  assert.equal(agentLabel({}), 'Agent');
});

test('fills only empty label fields and leaves the rest alone', () => {
  const env = { AGENT_LABEL: 'tara', AGENT_RUN_TITLE: 'Slack thread: check the deploy' };
  const out = labelled({ code: 'x', profile_id: 'p1' }, env);
  assert.deepEqual(out, { code: 'x', profile_id: 'p1', agent: 'other', title: 'Tara: Slack thread: check the deploy', session_title: 'Tara: Slack thread: check the deploy' });
  assert.equal(labelled({ code: 'x', agent: 'a', title: 't', session_title: 's' }, env), null);
  assert.equal(labelled({ code: 'x', title: 'Own title', agent: 'a' }, env).title, 'Own title');
  assert.equal(labelled({ code: 'x' }, { AGENT_LABEL: 'tara' }).title, 'Tara');
});

test('run titles are short and drop Slack markup', () => {
  assert.equal(runTitle('Slack DM', '<@U123> can you   check linx status'), 'Slack DM: can you check linx status');
  assert.equal(runTitle('Routine daily'), 'Routine daily');
  const long = runTitle('Linear', 'word '.repeat(40));
  assert.ok(long.length <= 'Linear: '.length + 50 && long.endsWith('…'));
});

test('the hook process prints updatedInput and makes no permission decision', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_name: 'mcp__aside__repl', tool_input: { code: 'x' } }), encoding: 'utf8', env: { ...process.env, AGENT_LABEL: 'tara', AGENT_RUN_TITLE: 'test' } });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, undefined);
  assert.equal(out.updatedInput.title, 'Tara: test');
  assert.equal(out.updatedInput.code, 'x');
});

test('bad input never blocks a call', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

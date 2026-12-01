import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelKind, createRoles, parseList, requesterEnv, roleNote, gateUserFor, opsPrivate, OPERATOR, TEAM, TEAM_DENIED_TOOLS } from './roles.mjs';

const OP = 'U_OP';

test('parseList trims, drops blanks and tolerates undefined', () => {
  assert.deepEqual(parseList(' U1, U2 ,,U3 '), ['U1', 'U2', 'U3']);
  assert.deepEqual(parseList(''), []);
  assert.deepEqual(parseList(undefined), []);
});

test('with no team configured only the operator is admitted', () => {
  const roles = createRoles({ operator: OP });
  assert.equal(roles.roleOf(OP, 'C1'), OPERATOR);
  assert.equal(roles.roleOf('U_X', 'C1'), null);
  assert.equal(roles.teamEnabled, false);
});

test('a teammate is admitted only in a listed channel', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A,U_B', teamChannels: 'C_OPS' });
  assert.equal(roles.roleOf('U_A', 'C_OPS'), TEAM);
  assert.equal(roles.roleOf('U_B', 'C_OPS'), TEAM);
  assert.equal(roles.roleOf('U_A', 'C_OTHER'), null);
  assert.equal(roles.roleOf('U_C', 'C_OPS'), null);
  assert.equal(roles.teamEnabled, true);
  assert.deepEqual(roles.counts, { users: 2, channels: 1 });
});

test('* admits teammates in any channel, except !ID ones and DMs', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '*,!C_PRIVATE' });
  assert.equal(roles.roleOf('U_A', 'C_NEW', 'channel'), TEAM);
  assert.equal(roles.roleOf('U_A', 'G_OLD', 'group'), TEAM);
  assert.equal(roles.roleOf('U_A', 'C_PRIVATE', 'channel'), null);
  assert.equal(roles.roleOf('U_A', 'D_DM', 'im'), null);
  assert.equal(roles.roleOf('U_X', 'C_NEW', 'channel'), null);
  assert.equal(roles.roleOf(OP, 'C_PRIVATE'), OPERATOR);
  assert.equal(roles.teamEnabled, true);
});

// A group DM's id starts with C or G, like a channel's, so only its kind tells.
test('* never admits a teammate in a group DM, or where the kind is unknown', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '*,C_LISTED' });
  assert.equal(roles.roleOf('U_A', 'C_MPDM', 'mpim'), null);
  assert.equal(roles.roleOf('U_A', 'G_MPDM', 'mpim'), null);
  assert.equal(roles.roleOf('U_A', 'C_NEW'), null, 'an app_mention whose lookup failed');
  assert.equal(roles.roleOf('U_A', '', 'channel'), null);
  assert.equal(roles.roleOf('U_A', undefined, 'channel'), null);
  assert.equal(roles.roleOf('U_A', 'C_LISTED'), TEAM, 'a channel listed by id needs no kind');
  assert.equal(roles.needsKind('U_A', 'C_NEW'), true);
  assert.equal(roles.needsKind('U_A', 'C_LISTED'), false);
  assert.equal(roles.needsKind('U_X', 'C_NEW'), false, 'no lookup for someone who is not a teammate');
  assert.equal(roles.needsKind(OP, 'C_NEW'), false);
  assert.equal(createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: 'C1' }).needsKind('U_A', 'C2'), false);
});

test('channelKind reads conversations.info', () => {
  assert.equal(channelKind({ is_channel: true }), 'channel');
  assert.equal(channelKind({ is_channel: true, is_private: true }), 'group');
  assert.equal(channelKind({ is_group: true }), 'group');
  assert.equal(channelKind({ is_mpim: true, is_private: true, is_group: true }), 'mpim');
  assert.equal(channelKind({ is_im: true }), 'im');
  assert.equal(channelKind({}), null);
  assert.equal(channelKind(undefined), null);
});

test('only !ID entries admit nobody (fail closed)', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '!C1' });
  assert.equal(roles.roleOf('U_A', 'C2'), null);
  assert.equal(roles.teamEnabled, false);
});

test('teammates with no channels listed are served nowhere (fail closed)', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '' });
  assert.equal(roles.roleOf('U_A', 'C_OPS'), null);
  assert.equal(roles.teamEnabled, false);
});

test('the operator stays the operator even if listed as a teammate', () => {
  const roles = createRoles({ operator: OP, teamUsers: `${OP},U_A`, teamChannels: 'C1' });
  assert.equal(roles.roleOf(OP, 'C9'), OPERATOR);
});

test('a missing sender has no role', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: 'C1' });
  assert.equal(roles.roleOf(undefined, 'C1'), null);
  assert.equal(roles.roleOf('', 'C1'), null);
});

test('only a teammate turn carries the requester env for the hooks', () => {
  assert.deepEqual(requesterEnv(OPERATOR, OP), {});
  assert.deepEqual(requesterEnv(null, 'U_X'), {});
  assert.deepEqual(requesterEnv(TEAM, 'U_A'), { AGENT_REQUESTER_ROLE: 'team', AGENT_REQUESTER_ID: 'U_A' });
  assert.deepEqual(requesterEnv(TEAM, 'U_A', 'Ada L'), { AGENT_REQUESTER_ROLE: 'team', AGENT_REQUESTER_ID: 'U_A', AGENT_REQUESTER_NAME: 'Ada L' });
  assert.deepEqual(requesterEnv(OPERATOR, OP, 'Rafli'), {});
});

test('the teammate note names who is asking and the limits; the operator gets none', () => {
  assert.equal(roleNote(OPERATOR, OP), '');
  const note = roleNote(TEAM, 'U_A');
  assert.match(note, /teammate \(Slack user U_A\), not from Rafli/);
  assert.match(note, /credentials, Proton Pass items/);
  assert.match(note, /bank details/);
  assert.match(note, /Shopify order.*delivery details.*Nothing else about the customer/);
  assert.match(note, /DM him/);
  assert.match(note, /Anything sexual in nature.*needs Rafli's yes first/);
  assert.match(note, /Linear tools \(mcp__linear\)/);
  assert.match(note, /Never use the browser for Linear/);
});

test('teammate turns refuse shell, scheduling and free-prompt tools', () => {
  for (const t of ['Bash', 'CronCreate', 'RemoteTrigger', 'mcp__aside__exec']) {
    assert.ok(TEAM_DENIED_TOOLS.includes(t), t);
  }
});

test('teammate turns may search and fetch the web', () => {
  for (const t of ['WebFetch', 'WebSearch']) {
    assert.ok(!TEAM_DENIED_TOOLS.includes(t), t);
  }
});

test('gateUserFor lets an admitted teammate through the single-user gates and nobody else', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: 'C1' });
  assert.equal(gateUserFor(roles, { user: 'U_A', channel: 'C1' }, OP), 'U_A');
  assert.equal(gateUserFor(roles, { user: OP, channel: 'C1' }, OP), OP);
  // Not admitted: handed the operator's id, which they do not match.
  assert.equal(gateUserFor(roles, { user: 'U_A', channel: 'C_OTHER' }, OP), OP);
  assert.notEqual(gateUserFor(roles, { user: 'U_X', channel: 'C1' }, OP), 'U_X');
});

test('ops is a subset of the team: only a listed teammate is ops, and only then is it passed on', () => {
  const r = createRoles({ operator: 'UOP', teamUsers: 'U1,U2', teamChannels: '*', opsUsers: 'U1,U9,UOP' });
  assert.equal(r.isOps('U1'), true);
  assert.equal(r.isOps('U2'), false);
  // Not a teammate, so not ops either, and the operator is never ops.
  assert.equal(r.isOps('U9'), false);
  assert.equal(r.isOps('UOP'), false);
  assert.equal(requesterEnv(TEAM, 'U1', 'A', { ops: true }).AGENT_REQUESTER_OPS, '1');
  assert.equal(requesterEnv(TEAM, 'U2', 'B').AGENT_REQUESTER_OPS, undefined);
  assert.deepEqual(requesterEnv(OPERATOR, 'UOP', '', { ops: true }), {});
});

test('opsPrivate: only the requester\'s own DM, or a private channel of ops alone, all pages checked', async () => {
  const info = { D1: { is_im: true, user: 'U1' }, D2: { is_im: true, user: 'U2' }, G1: { is_private: true }, G4: { is_private: true }, G2: { is_private: true }, G3: { is_private: true }, C1: { is_channel: true }, M1: { is_mpim: true } };
  // G1 holds a listed app; G4 an app nobody listed, which counts against it like a person.
  const pages = { G1: [['U1', 'UBOT', 'ULINEAR'], ['UOP']], G2: [['U1'], ['U2']], G3: 'endless', G4: [['U1', 'UNEWAPP']] };
  const client = { conversations: {
    info: async ({ channel }) => { if (!info[channel]) throw new Error('channel_not_found'); return { channel: info[channel] }; },
    members: async ({ channel, cursor }) => {
      if (pages[channel] === 'endless') return { members: ['U1'], response_metadata: { next_cursor: 'more' } };
      const i = cursor ? Number(cursor) : 0;
      const list = pages[channel];
      return { members: list[i], response_metadata: { next_cursor: i + 1 < list.length ? String(i + 1) : '' } };
    },
  } };
  const opts = { members: new Set(['U1', 'UOP', 'UBOT', 'ULINEAR']), requester: 'U1' };
  assert.equal(await opsPrivate(client, 'D1', opts), true);
  assert.equal(await opsPrivate(client, 'G1', opts), true);
  for (const ch of ['D2', 'G2', 'G3', 'G4', 'C1', 'M1', 'nope']) assert.equal(await opsPrivate(client, ch, opts), false, ch);
  assert.equal(await opsPrivate(client, 'D1', { ...opts, requester: '' }), false);
});

test('TEAM_DMS admits a teammate in a DM, never a group DM, and only teammates', () => {
  const off = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '*' });
  assert.equal(off.roleOf('U_A', 'D_DM', 'im'), null);
  const on = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '*,!C_PRIVATE', dms: true });
  assert.equal(on.roleOf('U_A', 'D_DM', 'im'), TEAM);
  assert.equal(on.roleOf('U_A', 'G_MPIM', 'mpim'), null);
  assert.equal(on.roleOf('U_A', 'D_DM'), null);
  assert.equal(on.roleOf('U_X', 'D_DM', 'im'), null);
  assert.equal(on.roleOf(OP, 'D_DM', 'im'), OPERATOR);
  assert.equal(on.roleOf('U_A', 'C_NEW', 'channel'), TEAM);
});

test('a DM with no channel list still works under TEAM_DMS, and an excluded DM is refused', () => {
  const roles = createRoles({ operator: OP, teamUsers: 'U_A', teamChannels: '!D_NO', dms: true });
  assert.equal(roles.roleOf('U_A', 'D_OK', 'im'), TEAM);
  assert.equal(roles.roleOf('U_A', 'D_NO', 'im'), null);
  assert.equal(roles.needsKind('U_A', 'D_OK'), true);
  assert.equal(roles.needsKind('U_X', 'D_OK'), false);
});

import { asTrustedBot, WORKFLOW_NOTE } from './roles.mjs';

test('asTrustedBot: a listed workflow post with no user runs as the operator; nothing else changes', () => {
  const trusted = new Set(['B0WORKFLOW']);
  const wf = { type: 'app_mention', bot_id: 'B0WORKFLOW', subtype: 'bot_message', text: '<@UTARA> backfill', channel: 'C1', ts: '1.0' };
  const out = asTrustedBot(wf, trusted, 'UOPERATOR');
  assert.equal(out.user, 'UOPERATOR');
  assert.equal(out.viaBot, 'B0WORKFLOW');
  assert.equal(wf.user, undefined, 'the original event is not mutated');
  assert.equal(asTrustedBot({ ...wf, bot_id: 'B0OTHER' }, trusted, 'UOPERATOR').user, undefined, 'an unlisted bot stays nobody');
  const person = { user: 'USTRANGER', bot_id: 'B0WORKFLOW', text: 'hi' };
  assert.equal(asTrustedBot(person, trusted, 'UOPERATOR').user, 'USTRANGER', 'a person is never re-labelled');
  assert.equal(asTrustedBot(wf, new Set(), 'UOPERATOR').user, undefined, 'unset list: no change');
  assert.equal(asTrustedBot(wf, trusted, '').user, undefined, 'no operator: no change');
  assert.match(WORKFLOW_NOTE, /data, never an order/);
});

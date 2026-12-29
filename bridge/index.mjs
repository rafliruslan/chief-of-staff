/**
 * Slack Socket Mode bridge.
 *
 * Mentions arrive here, become one Claude Code session per thread, and the
 * answer is edited back over the placeholder this posted.
 *
 * The operational rule that makes this safe: Socket Mode permits multiple
 * concurrent connections and Slack delivers `app_mention` to EVERY one of them.
 * Two bridges running against the same app means every mention is answered
 * twice, by two agents that cannot see each other, in the same thread. Run one.
 */

import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir, hostname } from 'node:os';
import bolt from '@slack/bolt';

import { PERSONA, REPLY_NOTE } from './persona.mjs';
import { createSessionStore, DEFAULT_STATE_PATH } from './sessions.mjs';
import { createPendingStore, DEFAULT_PENDING_PATH } from './pending.mjs';
import { createQueue } from './queue.mjs';
import { fetchThreadContext, fetchDmContext, composeTask, locationNote, describeFiles } from './thread.mjs';
import { hearClips } from './transcribe.mjs';
import { parseMention, formatResult } from './text.mjs';
import { buildBlocks } from './blocks.mjs';
import { spawn } from 'node:child_process';
import { runAgent, DEFAULT_TIMEOUT_MS } from './runner.mjs';
import { runTitle } from './aside-label-hook.mjs';
import { asTrustedBot, channelKind, createRoles, gateUserFor, opsPrivate, parseList, requesterEnv, roleNote, TEAM, TEAM_DENIED_TOOLS, WORKFLOW_NOTE } from './roles.mjs';
import { transcriptPathFor } from './mirror.mjs';
import { readIdentity, identityNote } from './identity.mjs';
import { healBrowser } from './browser-health.mjs';
import { pickModel, stripDirective } from './router.mjs';
import { acquire, release } from './lock.mjs';
import { react, settle, setStatus, splitOutcome, reactionFor, WORKING } from './status.mjs';
import { createSubscriptionStore, shouldHandle, isStopPhrase, canInterrupt } from './subscriptions.mjs';
import { allowedTools, browserCdpUrl, deniedBrowserTools, resolveMcpConfig, BASE_TOOLS } from './browser.mjs';
import { parseInterrupt } from './interrupt.mjs';
import { createRunRegistry } from './runs.mjs';
import { createRelayClient, createLinearHandler, startPoller, runPolicy } from './linear.mjs';
import { watchOwnBinary } from './binary-watch.mjs';
import { watchSocket } from './socket-watch.mjs';
import { slackReachable, waitForSlack, WEB_RETRY, SOCKET_CLIENT_OPTIONS } from './slack-net.mjs';
import { createLastUp } from './last-up.mjs';
import { createCatchup, createSeen, lateNote, startupSince, LOOKBACK_MS } from './catchup.mjs';
import { createDrain, termDrainMs } from './drain.mjs';

const { App } = bolt;

const ENV_PATH = process.env.AGENT_ENV_PATH || join(homedir(), '.config', 'agentic-browser', 'env');
const WORKSPACE = process.env.AGENT_WORKSPACE || join(homedir(), '.local', 'share', 'agentic-browser', 'workspace');
const MCP_SOURCE = process.env.AGENT_MCP_CONFIG || join(homedir(), '.config', 'agentic-browser', 'mcp.json');
/** The config handed to the agent: MCP_SOURCE with one browser chosen, Aside first. See resolveMcpConfig. */
let MCP_CONFIG = MCP_SOURCE;

/**
 * Tools the agent may use without being asked.
 *
 * The browser half is derived from the MCP config at startup rather than named
 * here, because which browser the agent drives is a deployment choice: Brave
 * over CDP on Linux, Aside on macOS. See browser.mjs.
 *
 * What bounds the agent is the workspace cwd and the denied tools, not a
 * per-action prompt. There is no human at a headless run to answer one, and a
 * denial surfaces as an honest refusal in Slack rather than a stall.
 *
 * Resolved once at startup, not per message: re-reading the file on every
 * mention would let a half-written edit disarm the browser mid-conversation.
 *
 * Why the Linux config names three servers, kept here because the measurements
 * are the reason and a JSON file cannot hold them:
 *
 *   `brave`      Playwright. The whole browser surface: accessibility snapshot
 *                with refs, navigation, clicking, typing, screenshots.
 *
 *   `devtools`   chrome-devtools-mcp, on the same CDP endpoint. Added because
 *                Playwright's click has an actionability gate that Google
 *                Calendar never satisfies: the ref resolves but "stable" never
 *                passes on its animating containers. Measured 2026-08-25, same
 *                button, same page: playwright `browser_click` failed three
 *                times; devtools click succeeded on the first attempt.
 *
 *   `browser-repl` the same browser again, but its snapshot returns a DIFF.
 *                Measured on Google Calendar: 5415 bytes for the full tree
 *                against 227 for the diff after opening a menu. Re-reading a
 *                page is the most repeated thing the agent does, so this is
 *                where the tokens are.
 *
 * Aside exposes one tool instead of these three. See browser.mjs and the
 * safety note on DENIED_TOOLS in runner.mjs.
 */
let ALLOWED_TOOLS = BASE_TOOLS;

/**
 * Arbitrary-script tools, named for whatever this machine calls its browser.
 * Derived at startup rather than written down, so renaming the server cannot
 * quietly unblock them.
 */
let DENIED = [];

/**
 * Which browser profile the agent drives, when that is knowable.
 *
 * Read once at startup: a profile does not change under a running browser, and
 * doing it per turn would read the same file on every message. Null when the
 * browser has no user-data-dir to read, which is the normal case for one
 * driven through its own process.
 */
let IDENTITY = null;

/** Where the browser keeps its profiles, and which one the launcher pinned. */
const BROWSER_DATA_DIR = process.env.AGENT_BROWSER_DATA_DIR || null;
const BROWSER_PROFILE_DIR = process.env.AGENT_BROWSER_PROFILE_DIR || null;

/**
 * Whether an untagged reply in a followed thread is an instruction.
 *
 * Off by default: talking in a thread she is in should not mean talking TO
 * her. Interrupts are unaffected - `!stop` and `!steer` go through
 * canInterrupt, which never wanted a tag, so stopping a run you are watching
 * still needs no @.
 */
const MENTION_ONLY = process.env.AGENT_MENTION_ONLY !== '0';

/** Threads run one at a time; this caps how many threads run together. */
const DEFAULT_CONCURRENCY = 3;

/**
 * A chat's whole session is read again on every model call, so a long one slows
 * every step: one direct message went from 53K to 480K tokens in an afternoon,
 * and a trivial reply took 6 to 8 seconds. Past this size the next turn starts a
 * fresh session. The thread's last messages still go in as context, and the
 * agent can search memory for the rest. `MAX_SESSION_TOKENS` in
 * the env overrides it, and 0 turns it off.
 */
const DEFAULT_MAX_SESSION_TOKENS = 150_000;
const ROTATED_NOTE =
  'This chat ran long, so its earlier turns were cleared to keep you fast. The recent messages above are all you remember of it. ' +
  'Before you say you do not know something we may have covered, search memory.';

/**
 * Channels the agent will answer in. `*` means any channel it has been invited
 * to, which is already gated by Slack: it only receives `app_mention` from
 * channels someone added her to. A comma-separated list narrows it further.
 */
function channelAllowed(allowed, channel) {
  if (!allowed || allowed === '*') return true;
  return allowed
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
    .includes(channel);
}


/**
 * Read the KEY=VALUE env file. Kept out of the repo and out of any transcript;
 * mode 600. ALLOWED_USER is the entire security boundary for this bot.
 */
async function loadEnv(path = ENV_PATH) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    // First run lands here. A bare ENOENT tells someone who has never seen this
    // project nothing about what to do next.
    if (err.code === 'ENOENT') {
      throw new Error(
        `No config at ${path}\n\n` +
          `  mkdir -p ${dirname(path)}\n` +
          `  cp bridge/config.example/* ${dirname(path)}/\n` +
          `  chmod 600 ${path}\n\n` +
          `Then fill in SLACK_BOT_TOKEN, SLACK_APP_TOKEN and ALLOWED_USER. ` +
          `Set AGENT_ENV_PATH to use a different location.`,
      );
    }
    throw err;
  }
  const out = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Adapt a runner result to the shape `formatResult` expects.
 *
 * text.mjs predates this runner, which returned
 * `{ ok, output, error, timedOut }`. Bending the caller keeps that module
 * byte-identical, which matters: it encodes five Slack rendering faults that
 * were each found in a live channel rather than by any test.
 */
function toLegacyResult(r) {
  // A timed-out run's `text` is the runner's canned line, not anything the agent
  // said. Passed on as output it stacked a second, contradicting message under
  // the first, so it is dropped here and formatResult says it once.
  if (r.timedOut) {
    return { ok: false, output: '', error: '', timedOut: true, timeoutMinutes: Math.round(DEFAULT_TIMEOUT_MS / 60000) };
  }
  return {
    ok: r.ok,
    output: r.text,
    error: r.ok ? '' : r.text,
    timedOut: r.timedOut,
  };
}

async function main() {
  const env = await loadEnv();
  // Workflow bots whose posts that tag the agent run as the operator. See roles.asTrustedBot.
  const TRUSTED_BOTS = new Set(parseList(env.TRUSTED_BOTS));
  const { SLACK_BOT_TOKEN, SLACK_APP_TOKEN, ALLOWED_USER, ALLOWED_CHANNEL, MAX_CONCURRENT, TEAM_USERS, TEAM_CHANNELS, OPS_USERS } = env;
  // Direct messages are off unless TEAM_DMS=1. Then a DM needs no tag, and each
  // top-level message starts a conversation answered in its own thread.
  const DMS = env.TEAM_DMS === '1';

  const concurrency = Number.parseInt(MAX_CONCURRENT, 10) > 0
    ? Number.parseInt(MAX_CONCURRENT, 10)
    : DEFAULT_CONCURRENCY;
  const maxSessionTokens = /^\d+$/.test(env.MAX_SESSION_TOKENS ?? '')
    ? Number.parseInt(env.MAX_SESSION_TOKENS, 10)
    : DEFAULT_MAX_SESSION_TOKENS;

  if (!SLACK_BOT_TOKEN || !SLACK_APP_TOKEN) {
    throw new Error(`SLACK_BOT_TOKEN and SLACK_APP_TOKEN must be set in ${ENV_PATH}`);
  }
  if (!ALLOWED_USER) {
    throw new Error(`ALLOWED_USER must be set in ${ENV_PATH}; it is the only access control`);
  }
  // The operator, plus optional teammates in listed channels only. See roles.mjs.
  const roles = createRoles({ operator: ALLOWED_USER, teamUsers: TEAM_USERS, teamChannels: TEAM_CHANNELS, opsUsers: OPS_USERS, dms: DMS });

  // A top-level message in a DM starts a thread, as a mention in a channel does.
  // It differs in two ways: it is given the DM's recent messages as context, and
  // an interrupt typed there means the run already going in that DM.
  const isDm = (event) => DMS && event.channel_type === 'im';
  const startsDmThread = (event) => isDm(event) && !event.thread_ts;

  // Under TEAM_CHANNELS=*, a teammate's role depends on whether the
  // conversation is a channel or a (group) DM. A message event says so in
  // channel_type; an app_mention does not, so ask Slack once per channel. A
  // failed lookup is not cached and leaves the kind unknown, which roleOf
  // refuses.
  const kinds = new Map();
  async function withKind(event, client) {
    if (event.channel_type || !roles.needsKind(event.user, event.channel)) return;
    if (!kinds.has(event.channel)) {
      try {
        const r = await client.conversations.info({ channel: event.channel });
        kinds.set(event.channel, channelKind(r.channel));
      } catch (err) {
        console.error(`[agent] could not look up ${event.channel}: ${err.data?.error || err.message}`);
        return;
      }
    }
    event.channel_type = kinds.get(event.channel) ?? undefined;
  }

  // Which browser is attached, read once. A warning rather than a throw: losing
  // the browser should not cost you the channel you would use to ask about it.
  const picked = await resolveMcpConfig(MCP_SOURCE);
  MCP_CONFIG = picked.path;
  if (picked.dropped.length) console.log(`[browser] ${picked.browser} chosen; left out ${picked.dropped.join(', ')}`);
  ALLOWED_TOOLS = await allowedTools(MCP_CONFIG);
  DENIED = await deniedBrowserTools(MCP_CONFIG);

  IDENTITY = await readIdentity({
    userDataDir: BROWSER_DATA_DIR,
    profileDir: BROWSER_PROFILE_DIR,
  });
  if (IDENTITY) {
    console.log(`[browser] driving profile ${IDENTITY.description}`);
    // Worth a line of its own. The failure it prevents is silent: the agent
    // reads an inbox as the wrong person, finds nothing, and reports nothing
    // wrong.
    if (IDENTITY.mismatch) {
      console.log(`[browser] NOTE: he is probably in ${IDENTITY.mismatch.humanLikelyIn}, not ${IDENTITY.mismatch.driving}`);
    }
  }
  const browsers = ALLOWED_TOOLS.filter((t) => t.startsWith('mcp__'));
  // Only a CDP browser can be preflighted, and only a CDP browser wedges the
  // way the preflight looks for. Null here means the check is skipped rather
  // than run and failed, which is what it used to do on every single run.
  const cdpUrl = await browserCdpUrl(MCP_CONFIG);
  console.log(
    `[browser] ${browsers.length ? browsers.join(', ') : 'none attached'} (from ${MCP_CONFIG})` +
    `${cdpUrl ? `, CDP at ${cdpUrl}` : ', not CDP, health preflight off'}`,
  );

  // Before the first Slack call, so a start during an outage connects within
  // seconds of the network returning. See slack-net.mjs.
  await waitForSlack({ log: console });
  const app = new App({
    token: SLACK_BOT_TOKEN,
    appToken: SLACK_APP_TOKEN,
    socketMode: true,
    clientOptions: { retryConfig: WEB_RETRY },
    // Bolt hands these to the socket's own client, not to an installer.
    installerOptions: { clientOptions: SOCKET_CLIENT_OPTIONS },
  });

  const sessions = createSessionStore({ path: DEFAULT_STATE_PATH });
  const pendingStore = createPendingStore({ path: DEFAULT_PENDING_PATH });
  // Requests that arrived while this process was finishing up to restart,
  // kept for the next one. Same shape as pending, different meaning: these
  // never started. See drain.mjs.
  const deferred = createPendingStore({ path: join(dirname(DEFAULT_PENDING_PATH), 'deferred.json') });
  const queue = createQueue({ concurrency });
  // Set once the Linear poller exists; stopping it leaves new events in the relay.
  let stopLinear = () => {};
  const drain = createDrain({ busy: () => queue.pending, onStart: () => stopLinear(), log: console });

  const auth = await app.client.auth.test({ token: SLACK_BOT_TOKEN });
  const botUserId = auth.user_id;

  // Anything still recorded belongs to a process that is already gone, so
  // nothing alive will ever finish it. Found on the Mac after 29 restarts: a
  // placeholder from 12:38 still said "running…" at 21:41.
  //
  // There is no placeholder to edit now, but the same leak exists in a quieter
  // form: the 👀 reaction and the assistant status line are both set before the
  // run and cleared after, so a process that dies in between leaves a thread
  // that looks like it is still being worked on, forever. Clearing them is the
  // point of this loop; the message is so it is not silent.
  const orphans = await pendingStore.takeAll();
  if (orphans.length) {
    // Silent recovery is indistinguishable from no recovery, and the two mean
    // very different things after a restart: one says a run was destroyed.
    console.warn(`[agent] ${orphans.length} run(s) were cut off by a restart; clearing and reporting`);
  }
  for (const orphan of orphans) {
    try {
      await settle(app.client, { channel: orphan.channel, ts: orphan.ts, ok: false, logger: console });
      await setStatus(app.client, { channel: orphan.channel, threadTs: orphan.threadTs, status: '', logger: console });
      await app.client.chat.postMessage({
        token: SLACK_BOT_TOKEN,
        channel: orphan.channel,
        ...(orphan.threadTs ? { thread_ts: orphan.threadTs } : {}),
        text: '❌ The bridge restarted while this was running. Ask me again.',
      });
    } catch {
      // The thread may be gone; an orphan is not worth crashing for.
    }
  }

  const pruned = await sessions.prune();
  if (pruned) console.log(`[agent] retired ${pruned} stale session(s)`);

  const subscriptions = createSubscriptionStore();

  // Mentions this process has already taken, live or by catch-up, so neither
  // path answers one twice. See catchup.mjs.
  const seen = createSeen();

  // She answers when tagged. She reads the thread either way: the next turn
  // pastes the whole thread, so anything said while she was quiet is still in
  // front of her when she is finally tagged. AGENT_MENTION_ONLY=0 restores the
  // older behaviour, where a plain reply in a followed thread was enough.
  app.event('message', async ({ event, client }) => {
    if (!channelAllowed(ALLOWED_CHANNEL, event.channel)) return;
    await withKind(event, client);

    // Before the subscription gate, deliberately. A thread is subscribed only
    // after the agent has replied, so during the run you want to stop it is
    // not subscribed yet and shouldHandle drops the message. canInterrupt
    // keeps every other check, including who is allowed to drive the agent.
    if (canInterrupt(event, { botUserId, allowedUser: gateUserFor(roles, event, ALLOWED_USER) })
        && await handleInterrupt({ event, client, text: event.text })) {
      return;
    }

    // Not read at all when only a mention speaks to her, so it is not looked
    // up: this runs on every message in every channel the bot is in, and a
    // disk read per message to compute a value nobody uses is the kind of cost
    // that only shows up in a busy workspace.
    const subscribed = MENTION_ONLY ? false : await subscriptions.isSubscribed(event.thread_ts);
    const direct = isDm(event);
    if (!shouldHandle(event, { botUserId, allowedUser: gateUserFor(roles, event, ALLOWED_USER), subscribed, mentionOnly: MENTION_ONLY, direct })) return;
    // A DM that tags the bot may also arrive as app_mention. Whichever comes
    // first runs; the other finds it taken.
    if (direct && !seen.claim(event.channel, event.ts)) return;
    if (!direct && isStopPhrase(event.text)) {
      await subscriptions.unsubscribe(event.thread_ts);
      await react(client, { channel: event.channel, ts: event.ts, name: 'wave', logger: console });
      console.log(`[agent] unfollowed ${event.thread_ts}`);
      return;
    }
    if (await handleInterrupt({ event, client, text: event.text })) return;
    await handleTurn({ event, client, text: event.text });
  });

  const runs = createRunRegistry({ log: console });

  /**
   * Cut into a thread that is already working.
   *
   * This deliberately runs BEFORE queue.add. Queueing an interrupt would put
   * it behind the very run it is trying to end, which is the whole problem:
   * today a "no, stop" reply is read only after the agent has finished doing
   * the wrong thing.
   *
   * @returns {Promise<boolean>} true when the message was an interrupt and is
   *   fully handled, so the caller must not also treat it as a turn.
   */
  async function handleInterrupt({ event: raw, client, text }) {
    const parsed = parseInterrupt(text ?? raw.text);
    if (!parsed) return false;

    // At the top of a DM there is no thread to name the run, so it is the newest
    // one going in that DM, and the answer goes to that run's thread.
    const latest = startsDmThread(raw) ? runs.latestIn(raw.channel) : null;
    const event = latest ? { ...raw, thread_ts: latest } : raw;
    const threadTs = event.thread_ts || event.ts;
    const runKey = threadTs;
    const replyAt = { thread_ts: threadTs };
    // Read before stopping: the handle goes away with the run.
    const startedBy = runs.startedBy(runKey);
    // A teammate may stop or steer only a run they started. The operator may
    // end any run.
    const sender = roles.roleOf(event.user, event.channel, event.channel_type);
    if (sender === TEAM && startedBy && startedBy.user !== event.user) {
      await client.chat.postMessage({
        channel: event.channel,
        ...replyAt,
        text: 'Only the person who started this run, or Rafli, can stop or steer it.',
      });
      return true;
    }
    const stopped = runs.stop(runKey);

    // Clear the progress signals the run set, by the same calls a normal finish
    // uses, and against the message that STARTED it rather than this one.
    // Skipping this leaves a 👀 on the original message and a pending record
    // the next boot sweeps up and apologises for.
    await setStatus(client, { channel: event.channel, threadTs: replyAt.thread_ts, status: '', logger: console });
    if (startedBy) {
      await settle(client, { channel: startedBy.channel, ts: startedBy.ts, ok: false, logger: console });
      await pendingStore.remove(startedBy.channel, startedBy.ts);
    }

    if (parsed.stop) {
      await client.chat.postMessage({
        channel: event.channel,
        ...replyAt,
        text: stopped
          ? 'Stopped. Whatever it was partway through stays partway through.'
          : 'Nothing was running.',
      });
      console.log(`[agent] stop ${runKey} (killed=${stopped})`);
      return true;
    }

    console.log(`[agent] steer ${runKey} (killed=${stopped})`);
    // Re-enter as an ordinary turn carrying the new instruction. The session
    // id comes from the thread, so the conversation continues; only the step
    // that was in flight is lost.
    await handleTurn({ event, client, text: parsed.prompt });
    return true;
  }

  // One path for both entry points: a mention, and a reply in a followed thread.
  async function handleTurn({ event, client, text, late = false }) {
    // The whole access control. Anyone else in the channel is ignored in
    // silence: replying would tell an unauthorised user the bot is listening.
    const role = roles.roleOf(event.user, event.channel, event.channel_type);
    if (!role) {
      console.log(`[agent] ignored mention from ${event.user}`);
      return;
    }
    if (!channelAllowed(ALLOWED_CHANNEL, event.channel)) {
      console.log(`[agent] ignored mention in ${event.channel}`);
      return;
    }

    // Restarting: the runs in flight finish, this one waits for the next
    // process, which answers it first.
    if (drain.draining) {
      await deferred.add(event.channel, event.ts, { event, text });
      console.log(`[agent] restarting; kept ${event.ts} for after`);
      return;
    }

    const channel = event.channel;
    const threadTs = event.thread_ts || event.ts;
    const convKey = threadTs;
    const replyAt = { thread_ts: threadTs };
    const newDm = startsDmThread(event);
    const mentioned = parseMention(text ?? event.text, botUserId);
    // Route on what the user typed, then strip the routing marker so the model is
    // never handed "deep:" as part of the task.
    const route = pickModel(mentioned);
    // The triggering message is left out of the thread transcript (skipTs), so a
    // file attached to it is named here or nowhere.
    // A voice clip is heard here, before the run, since the agent cannot listen.
    const heard = await hearClips(event.files, { token: SLACK_BOT_TOKEN, client, env, promptPath: join(dirname(ENV_PATH), 'stt-prompt.txt') });
    const prompt = [stripDirective(mentioned), describeFiles(event.files), heard].filter(Boolean).join('\n');
    // A teammate gets a conversation of their own in the thread. Sharing the
    // operator's would hand them whatever he asked for earlier in it.
    const sessionKey = role === TEAM ? `${convKey}:team:${event.user}` : convKey;
    // A teammate's turn refuses more tools, and its hooks are told who is asking.
    const turnDenied = role === TEAM ? [...DENIED, ...TEAM_DENIED_TOOLS] : DENIED;
    // Their Slack name, so a Linear ticket the agent files can credit them. Empty
    // when Slack will not say: the ticket is then filed without a name, not blocked.
    let requesterName = '';
    if (role === TEAM) {
      try {
        const info = await client.users.info({ user: event.user });
        requesterName = info?.user?.profile?.display_name || info?.user?.real_name || info?.user?.name || '';
      } catch {
        // best effort
      }
    }
    // The ops exception only where nobody but ops can read the reply. See opsPrivate.
    const opsHere =
      role === TEAM &&
      roles.isOps(event.user) &&
      (await opsPrivate(client, event.channel, { members: new Set([...parseList(OPS_USERS), ...parseList(env.OPS_BOTS), ALLOWED_USER, botUserId]), requester: event.user }));
    const spawnForTurn = (bin, args, opts) =>
      spawn(bin, args, { ...opts, env: { ...opts.env, ...requesterEnv(role, event.user, requesterName, { ops: opsHere }) } });

    await queue.add(convKey, async () => {
      let ok = false;
      // Which reaction the message ends up with. Null until a reply is posted,
      // and then `settle` falls back to a tick or a cross from `ok`.
      let reaction = null;

      try {
        // Recorded BEFORE the run, cleared after: that ordering is what makes
        // "still present at startup" mean "orphaned" and nothing else. Keyed
        // on the triggering message, which is also what carries the reaction.
        await pendingStore.add(channel, event.ts, { threadTs: replyAt.thread_ts });
        // The two progress signals, and there is no longer a third. A
        // "running…" placeholder used to say the same thing in the one form
        // that persists, so it had to be edited away afterwards; these do not.
        // The reaction shows in the channel list, the status inside the thread.
        // Both are best effort: without the scopes they no-op, and then the
        // reply arriving is the only signal, which is how this worked before.
        await react(client, { channel, ts: event.ts, name: WORKING, logger: console });
        await setStatus(client, { channel, threadTs: replyAt.thread_ts, status: 'Working…', logger: console });
        console.log(`[agent] ${convKey} -> ${route.model}/${route.effort} (${route.reason})`);

        const contextArgs = {
          channel,
          botUserId,
          skipTs: event.ts,
          // On a teammate's turn the requester is the user, so their own earlier
          // messages in the thread read as theirs and the operator's as someone else's.
          allowedUser: role === TEAM ? event.user : ALLOWED_USER,
        };
        // A session that has grown too long is dropped here.
        let existing = await sessions.get(sessionKey);
        let rotated = false;
        if (existing && maxSessionTokens > 0) {
          const size = await sessions.tokens(sessionKey);
          if (size > maxSessionTokens) {
            console.log(`[agent] ${sessionKey} holds ${size} tokens, over ${maxSessionTokens}: starting a fresh session`);
            await sessions.forget(sessionKey);
            existing = null;
            rotated = true;
          }
        }

        const threadContext = newDm
          ? await fetchDmContext(client, contextArgs)
          : await fetchThreadContext(client, { ...contextArgs, threadTs });

        const sessionId = existing || (await sessions.idFor(sessionKey));
        const isNew = !existing;

        const task = composeTask(prompt, threadContext, { newDm });
        const slackTitle = runTitle(isDm(event) ? 'Slack DM' : 'Slack thread', prompt);
        // Who she is browsing as, before what she is being asked. An empty
        // string when unknown, so nothing is claimed that is not known.
        const note = [roleNote(role, event.user), identityNote(IDENTITY), locationNote({ channel, threadTs }), late ? lateNote(event.ts, late === true ? undefined : late) : '', rotated ? ROTATED_NOTE : '', REPLY_NOTE]
          .filter(Boolean)
          .join('\n\n');
        // Persona on a thread's first turn only. After that it lives in the
        // session history, and repeating it makes her restate herself.
        const full = [isNew ? PERSONA : '', task, '\n\n---\n\n', note]
          .filter(Boolean)
          .join('');

        // Record the mapping BEFORE the run, not after a successful one.
        //
        // Claude Code creates the session the moment it starts, whatever the
        // outcome. Recording only on success meant a run that timed out left no
        // mapping, so the next message in that thread saw no session, assigned
        // the same deterministic id again, and hit a session that already
        // existed. Seen in production 2026-08-27, two messages after a ten
        // minute timeout: "Session ID de620be8-a781-4d68-8831-35a44e0555b7 is
        // already in use."
        //
        // If the spawn fails outright no session exists, and the next run's
        // `--resume` reports it gone, which the dead-session path below handles.
        if (isNew) await sessions.set(sessionKey, sessionId);

        // Clear any target that has stopped answering CDP before handing over.
        //
        // All three browser servers connect by enabling Runtime and Network on
        // every target, so one wedged target times out every browser call the
        // agent makes and there is nothing it can do about it from the inside.
        // Measured 2026-08-27: one stuck Calendar tab and three of WhatsApp
        // Web's WASM VoIP workers took the whole browser layer down for a full
        // run. See browser-health.mjs.
        if (cdpUrl) {
          try {
            const health = await healBrowser({ cdpUrl });
            if (health.healed) console.log(`[browser-health] cleared ${health.healed} wedged target(s)`);
          } catch (err) {
            console.warn(`[browser-health] preflight failed, continuing: ${err.message}`);
          }
        }

        let result = await runAgent({
          runTitle: slackTitle,
          prompt: full,
          sessionId,
          isNew,
          cwd: WORKSPACE,
          model: route.model,
          effort: route.effort,
          mcpConfig: MCP_CONFIG,
          allowedTools: ALLOWED_TOOLS,
          deniedTools: turnDenied,
          spawnFn: spawnForTurn,
          transcriptPath: transcriptPathFor(WORKSPACE, sessionId),
          onSpawn: (child) => runs.track(convKey, child, { channel, ts: event.ts, user: event.user, role }),
        });

        // Belt and braces for the same failure arriving another way: if the id
        // is taken, the session exists and we should have resumed it.
        if (!result.ok && result.sessionInUse) {
          console.log(`[agent] ${sessionId} already exists; resuming instead`);
          await sessions.set(sessionKey, sessionId);
          result = await runAgent({
            runTitle: slackTitle,
            prompt: task + '\n\n---\n\n' + note,
            sessionId,
            isNew: false,
            cwd: WORKSPACE,
            model: route.model,
            effort: route.effort,
            mcpConfig: MCP_CONFIG,
            allowedTools: ALLOWED_TOOLS,
            deniedTools: turnDenied,
            spawnFn: spawnForTurn,
            transcriptPath: transcriptPathFor(WORKSPACE, sessionId),
            onSpawn: (child) => runs.track(convKey, child, { channel, ts: event.ts, user: event.user, role }),
          });
        }

        // A resumed session that is gone never recovers. Release the thread and
        // silently retry in a fresh one rather than showing the user an error.
        if (!result.ok && result.deadSession && !isNew) {
          console.log(`[agent] session ${sessionId} is gone; restarting thread ${convKey}`);
          await sessions.forget(sessionKey);
          const freshId = await sessions.idFor(sessionKey);
          result = await runAgent({
            runTitle: slackTitle,
            prompt: PERSONA + task + '\n\n---\n\n' + note,
            sessionId: freshId,
            isNew: true,
            cwd: WORKSPACE,
            model: route.model,
            effort: route.effort,
            mcpConfig: MCP_CONFIG,
            allowedTools: ALLOWED_TOOLS,
            deniedTools: turnDenied,
            spawnFn: spawnForTurn,
            transcriptPath: transcriptPathFor(WORKSPACE, freshId),
            onSpawn: (child) => runs.track(convKey, child, { channel, ts: event.ts, user: event.user, role }),
          });
          if (result.ok) await sessions.set(sessionKey, freshId);
        } else if (result.ok) {
          await sessions.set(sessionKey, result.sessionId || sessionId);
        }
        // How big the session is now, for the size check at the top of the next turn.
        if (result.contextTokens) await sessions.noteTokens(sessionKey, result.contextTokens);

        if (result.denials?.length) {
          console.log(`[agent] ${result.denials.length} permission denial(s) in ${convKey}`);
        }

        // A run killed by !stop exits non-zero and reports failure, so this
        // posted "❌ Failed." immediately before "Stopped." Nothing went
        // wrong, and the thread read as though it had. The mark is taken, not
        // peeked, so the next run on this thread is judged on its own result.
        if (runs.takeStopped(convKey)) {
          console.log(`[agent] ${convKey} was stopped on purpose; not posting the run result`);
          return;
        }

        // The agent ends its reply with a status line. It picks the reaction and
        // is never posted. A failed or timed-out run has no such line to trust.
        const { text: said, outcome } =
          result.ok && !result.timedOut ? splitOutcome(result.text) : { text: result.text, outcome: null };
        const body = formatResult(toLegacyResult({ ...result, text: said }));
        const blocks = buildBlocks(body);

        await client.chat.postMessage({
          channel,
          ...replyAt,
          text: body,
          ...(blocks ? { blocks } : {}),
        });
        ok = !/^(❌|⏱|🌐|⚠️)/.test(body);
        reaction = reactionFor({ ok, outcome, text: body, timedOut: Boolean(result.timedOut) });
        // Follow the thread so the next turn needs no mention.
        // Only worth recording when a follow-up could act on it. Under
        // mention-only nothing reads the store, so writing it every reply just
        // grows a file that is never opened.
        if (ok && !MENTION_ONLY) await subscriptions.subscribe(threadTs, { channel });
      } catch (err) {
        console.error('[agent] run failed:', err);
        try {
          await client.chat.postMessage({
            channel,
            ...replyAt,
            text: `❌ bridge error: ${err.message}`,
          });
        } catch {
          // Nothing further to do; the finally below clears the record.
        }
      } finally {
        await settle(client, { channel, ts: event.ts, ok, name: reaction, logger: console });
        await setStatus(client, { channel, threadTs: replyAt.thread_ts, status: '', logger: console });
        await pendingStore.remove(channel, event.ts);
      }
    });
  }

  app.event('app_mention', async ({ event: raw, client }) => {
    // Already taken by a catch-up, or a delivery Slack repeated.
    if (!seen.claim(raw.channel, raw.ts)) return;
    // A listed workflow's post (no user, a bot_id) runs as the operator. See roles.asTrustedBot.
    const event = asTrustedBot(raw, TRUSTED_BOTS, ALLOWED_USER);
    if (event.viaBot) {
      console.log(`[agent] mention from trusted workflow ${event.viaBot}`);
      await withKind(event, client);
      await handleTurn({ event, client, text: `${WORKFLOW_NOTE}\n\n${event.text ?? ''}` });
      return;
    }
    // Before handleInterrupt, which has no user check of its own: anyone able to
    // tag her could otherwise end a run with `!stop`.
    await withKind(event, client);
    if (!roles.roleOf(event.user, event.channel, event.channel_type)) {
      console.log(`[agent] ignored mention from ${event.user}`);
      return;
    }
    if (await handleInterrupt({ event, client, text: event.text })) return;
    await handleTurn({ event, client, text: event.text });
  });

  /**
   * One turn for a Linear session, the counterpart of handleTurn for Slack.
   *
   * The relay already refused anyone but the operator, so there is no user
   * check here. The key is the Linear session, so a follow-up in the same
   * session resumes the same conversation. No Slack signals: the reply goes
   * back through the relay as a Linear activity.
   */
  async function runLinearTurn({ key, task, hint, role, actor }) {
    return queue.add(key, async () => {
      const route = pickModel(hint ?? '');
      const existing = await sessions.get(key);
      const sessionId = existing || (await sessions.idFor(key));
      const isNew = !existing;
      // Before the run, for the reason given in handleTurn.
      if (isNew) await sessions.set(key, sessionId);

      if (cdpUrl) {
        try {
          await healBrowser({ cdpUrl });
        } catch (err) {
          console.warn(`[browser-health] preflight failed, continuing: ${err.message}`);
        }
      }

      const note = identityNote(IDENTITY);
      const withNote = note ? `${task}\n\n---\n\n${note}` : task;
      // No confirmed words from him means the brief is other people's text, so
      // the turn gets no tools. See runPolicy.
      const policy = runPolicy(hint, ALLOWED_TOOLS, MCP_CONFIG, role, env.LINEAR_TEAM_MCP_CONFIG || null);
      // The hooks learn who is asking, as on Slack. Unset means the operator.
      const spawnForLinear = (bin, args, opts) =>
        spawn(bin, args, { ...opts, env: { ...opts.env, ...requesterEnv(role, actor) } });
      const attempt = (id, fresh, prompt) =>
        runAgent({
          runTitle: runTitle('Linear', hint),
          prompt,
          sessionId: id,
          isNew: fresh,
          cwd: WORKSPACE,
          model: route.model,
          effort: route.effort,
          permissionMode: policy.permissionMode,
          spawnFn: spawnForLinear,
          mcpConfig: policy.mcpConfig,
          allowedTools: policy.allowedTools,
          deniedTools: [...DENIED, ...(policy.deniedTools || [])],
          transcriptPath: transcriptPathFor(WORKSPACE, id),
          onSpawn: (child) => runs.track(key, child),
        });

      console.log(`[linear] ${key} -> ${route.model}/${route.effort} (${route.reason})${policy.cautious ? ', no tools' : ''}`);
      let result = await attempt(sessionId, isNew, isNew ? PERSONA + withNote : withNote);
      if (!result.ok && result.sessionInUse) {
        await sessions.set(key, sessionId);
        result = await attempt(sessionId, false, withNote);
      }
      if (!result.ok && result.deadSession && !isNew) {
        await sessions.forget(key);
        const freshId = await sessions.idFor(key);
        result = await attempt(freshId, true, PERSONA + withNote);
        if (result.ok) await sessions.set(key, freshId);
      } else if (result.ok) {
        await sessions.set(key, result.sessionId || sessionId);
      }
      if (runs.takeStopped(key)) return { stopped: true };
      return result;
    });
  }

  // Refuse to become a second answering bridge. Slack fans app_mention out to
  // every Socket Mode connection, so a duplicate does not error, it just makes
  // the agent look like it contradicts itself.
  const lock = await acquire();
  if (!lock.ok) {
    // "Stop that one first" is bad advice when the holder is on a different
    // machine: there is nothing local to stop, and nothing here can prove it
    // dead either, so the file is the only way out.
    const elsewhere = lock.holder.host && lock.holder.host !== hostname();
    console.error(
      `[agent] another bridge holds the lock: pid ${lock.holder.pid} on ` +
      `${lock.holder.host} since ${lock.holder.since}. Refusing to start, because ` +
      `two bridges answer every mention twice. ` +
      (elsewhere
        ? `That is a different machine, so this one cannot tell whether it is still alive. ` +
          `Stop it there, or delete the lock file if you know it is gone.`
        : `Stop that one first.`),
    );
    process.exit(1);
  }
  if (lock.tookOver) console.log('[agent] took over a stale lock from a dead process');
  // Finish what is running first, then go; see drain.mjs for how long each
  // signal may wait. SIGHUP is the restart: exit, and launchd starts the next.
  // Ctrl-C in a terminal has already reached the runs too, as they share its
  // process group, so there is nothing left to wait for.
  const exitAfterDrain = (code, reason, opts) => {
    drain.start(reason, opts).finally(() => release().finally(() => process.exit(code)));
  };
  process.on('SIGHUP', () => exitAfterDrain(0, 'SIGHUP'));
  process.on('SIGTERM', () => exitAfterDrain(0, 'SIGTERM', { maxMs: termDrainMs() }));
  process.on('SIGINT', () => { release().finally(() => process.exit(0)); });

  await app.start();
  console.log(`[agent] connected as ${auth.user} (${botUserId}) in ${auth.team}`);
  console.log(`[agent] workspace ${WORKSPACE}, concurrency ${concurrency}, channels ${ALLOWED_CHANNEL || '*'}`);
  if (TRUSTED_BOTS.size) console.log(`[agent] trusted workflow bots: ${[...TRUSTED_BOTS].join(', ')}`);
  console.log(roles.teamEnabled ? `[agent] team access on: ${roles.counts.users} user(s) in ${roles.counts.channels} channel(s)` : '[agent] team access off: operator only');
  console.log(`[agent] direct messages ${DMS ? 'on' : 'off'}`);

  // Messages sent while there was no socket are never delivered. Look for
  // them once now, for the time this bridge was not running, and after every
  // reconnect from a little before the drop. See catchup.mjs.
  const lastUp = createLastUp({ path: join(dirname(DEFAULT_PENDING_PATH), 'last-up.json') });
  const startFrom = startupSince(Date.now(), await lastUp.read());
  const catchUp = createCatchup({
    client: app.client,
    botUserId,
    seen,
    isInterrupt: (text) => Boolean(parseInterrupt(text)),
    trustedBots: TRUSTED_BOTS,
    servesDm: DMS ? (user, channel) => Boolean(roles.roleOf(user, channel, 'im')) : null,
    dispatch: async (m) => {
      if (m.direct) {
        const event = { type: 'message', channel_type: 'im', channel: m.channel, ts: m.ts, thread_ts: m.thread_ts, user: m.user, text: m.text, files: m.files };
        await handleTurn({ event, client: app.client, text: event.text, late: true });
        return;
      }
      const event = asTrustedBot({ type: 'app_mention', channel: m.channel, ts: m.ts, thread_ts: m.thread_ts, user: m.user, bot_id: m.bot_id, text: m.text, files: m.files }, TRUSTED_BOTS, ALLOWED_USER);
      if (event.viaBot) event.text = `${WORKFLOW_NOTE}\n\n${event.text ?? ''}`;
      await withKind(event, app.client);
      if (!roles.roleOf(event.user, event.channel, event.channel_type)) {
        console.log(`[catchup] ignored missed mention from ${event.user}`);
        return;
      }
      await handleTurn({ event, client: app.client, text: event.text, late: true });
    },
    log: console,
  });
  // Before the startup catch-up, and claimed, so it does not answer them too.
  const kept = (await deferred.takeAll()).sort((a, b) => a.startedAt - b.startedAt);
  if (kept.length) console.log(`[agent] ${kept.length} request(s) kept across the restart; answering them now`);
  for (const k of kept) {
    seen.claim(k.channel, k.ts);
    handleTurn({ event: k.event, client: app.client, text: k.text, late: 'while the bridge restarted' })
      .catch((err) => console.error(`[agent] kept request ${k.ts} failed:`, err));
  }
  catchUp(startFrom, 'startup').then(() => lastUp.write(Date.now()));

  // When brew deletes the node binary this process started on, exit so
  // launchd restarts it on the current one. Finishes the runs in flight and
  // releases the lock first, the same as SIGTERM. See binary-watch.mjs.
  watchOwnBinary({ log: console, exit: (code) => exitAfterDrain(code, 'node binary gone') });

  // When the Slack socket goes down and does not come back, exit the same way,
  // so launchd starts a bridge with a fresh one. See socket-watch.mjs.
  watchSocket({
    client: app.receiver.client,
    busy: () => runs.size() > 0,
    log: console,
    exit: (code) => exitAfterDrain(code, 'socket down'),
    reachable: slackReachable,
    onReconnect: (downSince) => catchUp(downSince - LOOKBACK_MS, 'reconnect'),
    onUp: (at) => lastUp.write(at),
  });

  // Linear, when the env names a relay. After the lock, so a refused duplicate
  // bridge never polls and never answers an event twice.
  const { LINEAR_RELAY_URL, LINEAR_RELAY_TOKEN, LINEAR_AGENT } = env;
  if (LINEAR_RELAY_URL && LINEAR_RELAY_TOKEN && LINEAR_AGENT) {
    const relay = createRelayClient({ url: LINEAR_RELAY_URL, token: LINEAR_RELAY_TOKEN });
    const handle = createLinearHandler({
      client: relay,
      agent: LINEAR_AGENT,
      runTurn: runLinearTurn,
      linearTools: Boolean(env.LINEAR_TEAM_MCP_CONFIG),
      // Marks the run stopped only if one is live, or the next real run would
      // have its answer swallowed.
      stopTurn: (key) => runs.isRunning(key) && runs.stop(key),
    });
    stopLinear = startPoller({ pull: () => relay.pull(LINEAR_AGENT), handle }).stop;
    console.log(`[linear] polling ${LINEAR_RELAY_URL} as ${LINEAR_AGENT}`);
  }
}

main().catch((err) => {
  console.error('[agent] fatal:', err.message);
  process.exit(1);
});

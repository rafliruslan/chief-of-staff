#!/usr/bin/env node
/**
 * Run scheduled routines from the memory tree.
 *
 * A routine is a markdown file in `memory/routines/` describing recurring work:
 * how to do it, what has broken before, and a log of runs. Until now those were
 * documentation and nothing executed them.
 *
 * This wakes on a timer, finds routines whose schedule is due, and runs each one
 * as a Claude Code session with its own file as the task. The file is both the
 * instruction and the memory, which is the point: a routine that discovers
 * something writes it back into the same page the next run reads.
 *
 * Three design choices worth stating, because each prevents a specific failure:
 *
 *   1. NOTIFY ONLY unless a routine opts in. An unattended agent acting on a
 *      schedule with nobody reading is the riskiest thing in this system. The
 *      predecessor to one of these routines tried to auto-approve a person by
 *      name, never matched because he had registered under his wife's name, and
 *      was deleted. Reporting is the safe default; acting is a decision.
 *
 *   2. ONE LINE PER RUN in the log. The system this came from wrote a paragraph
 *      per run and after fifteen runs the log was the same sentence repeated,
 *      with the genuinely useful findings buried inside it.
 *
 *   3. A MISSED RUN IS NOT RETRIED. If the machine was asleep at 09:00 the run
 *      is skipped, not fired late. A payout reminder that arrives at midnight
 *      because the laptop woke up is worse than one that did not arrive.
 */

import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { runAgent } from './runner.mjs';
import { runTitle } from './aside-label-hook.mjs';
import { transcriptPathFor } from './mirror.mjs';
import { allowedTools, deniedBrowserTools, resolveMcpConfig } from './browser.mjs';
import { healBrowser } from './browser-health.mjs';
import { checkGate, parseDown, stripDown, trackHealth, parseLog, logLine, appendLog, reportPost } from './routine-health.mjs';
import { parseProbe, runProbe, decide, DEFAULT_RETRY_MIN } from './probes.mjs';

const WORKSPACE =
  process.env.AGENT_WORKSPACE || join(homedir(), '.local', 'share', 'agentic-browser', 'workspace');
const ROUTINES = join(WORKSPACE, 'memory', 'routines');
const STATE =
  process.env.AGENT_ROUTINE_STATE ||
  join(homedir(), '.local', 'state', 'agentic-browser', 'routines.json');
const MCP_CONFIG =
  process.env.AGENT_MCP_CONFIG || join(homedir(), '.config', 'agentic-browser', 'mcp.json');
const ENV_PATH = process.env.AGENT_ENV_PATH || join(homedir(), '.config', 'agentic-browser', 'env');

/**
 * DM the operator (ALLOWED_USER) as the bot, from the runner itself. Not
 * through the model's Slack tools: a run that lost those is one of the things
 * this reports. The token is read here and goes only to slack.com.
 */
async function alertOperator(text) {
  const sent = await postAsBot((env) => env.ALLOWED_USER, text, 'alert');
  if (sent) console.log(`[routines] alerted: ${text}`);
}

/**
 * Post as the bot from the runner. `to` picks the channel from the env file
 * (the operator's DM) or names it outright (a routine's `report_to`).
 */
async function postAsBot(to, text, what) {
  try {
    const { parseEnv } = await import('./slack-tools.mjs');
    const env = parseEnv(await readFile(ENV_PATH, 'utf8'));
    const channel = typeof to === 'function' ? to(env) : to;
    if (!env.SLACK_BOT_TOKEN || !channel) {
      console.warn(`[routines] ${what} not sent: SLACK_BOT_TOKEN or the channel missing`);
      return false;
    }
    const { default: bolt } = await import('@slack/bolt');
    await new bolt.webApi.WebClient(env.SLACK_BOT_TOKEN).chat.postMessage({ channel, text });
    return true;
  } catch (err) {
    console.warn(`[routines] ${what} not sent (${err.message}): ${text.slice(0, 200)}`);
    return false;
  }
}

/**
 * What a probe needs from outside: the bot's Slack client and `aside repl` on the
 * routine's own browser account (the `--account` in the MCP config). See probes.mjs.
 */
function probeDeps(meta, text, now) {
  const list = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return {
    slack: async () => {
      const { parseEnv } = await import('./slack-tools.mjs');
      const env = parseEnv(await readFile(ENV_PATH, 'utf8'));
      if (!env.SLACK_BOT_TOKEN) throw new Error('SLACK_BOT_TOKEN missing');
      const { default: bolt } = await import('@slack/bolt');
      return new bolt.webApi.WebClient(env.SLACK_BOT_TOKEN);
    },
    repl: async (code) => {
      const cfg = JSON.parse(await readFile(MCP_CONFIG, 'utf8'));
      const args = cfg.mcpServers?.aside?.args || [];
      const i = args.indexOf('--account');
      const account = i >= 0 ? args[i + 1] : 'u0';
      const { execFile } = await import('node:child_process');
      return new Promise((resolve) => {
        execFile('aside', ['repl', '--agent', 'routines', '--title', `Routine probe: ${String(meta.name || 'routine').slice(0, 60)}`, '--account', account, code], { timeout: 120_000 }, (err, stdout) => resolve(String(stdout || '')));
      });
    },
    waConfig: { groups: list(meta.probe_groups), tags: list(meta.probe_tags) },
    // For the roll probe: the routine's own file and schedule.
    text,
    now,
    firesAt: (d) => isDue(meta.schedule, d).due,
  };
}

/**
 * Narrower than the bridge on purpose: no WebFetch, no WebSearch. An unattended
 * run at 03:00 has nobody to sanity-check what it read on the open web before
 * acting on it. The browser half comes from the MCP config, same as the bridge,
 * so a routine drives whichever browser this machine has. See browser.mjs.
 */
export const ROUTINE_BASE = [
  'Read', 'Glob', 'Grep',
  // Where a routine may write, and nowhere else. It runs in the "default"
  // permission mode rather than acceptEdits, so a path not listed here is
  // refused: verified on a scratch workspace, where memory/agent/ was refused
  // with no rule naming it. Its own file takes the log line; episodic takes a
  // dated note.
  'Edit(memory/routines/**)',
  'Edit(memory/episodic/**)',
];

/**
 * Taken away from routines outright, not just left off the list.
 *
 * Bash: a routine runs unattended, reading live logged-in pages, with nobody
 * reading the reply before it acts. Shell on this machine is the widest thing
 * a hijacked run could reach. Measured before removing it: the only scheduled
 * run so far (bixgrow-payouts, 2026-09-21) made zero Bash calls - 19 browser
 * calls, and Read, Grep, Glob and one Edit for its own log line.
 *
 * mcp__slack: routines are notify-only and none of them posts. A way to post
 * as the bot is not something an unattended run should hold on the off chance.
 *
 * Denied rather than merely unlisted because an unlisted tool is refused only
 * as long as nothing grants it some other way. A denial holds regardless.
 */
export const ROUTINE_DENIED = [
  'Bash',
  'mcp__slack',
  // The files that load as instructions in later sessions. A routine reads
  // live pages with nobody watching, so one poisoned page written into these
  // would become a standing order. Refused already by the allow-list above;
  // named here as well so the guard survives the permission mode changing.
  'Edit(skills/**)',
  'Edit(.claude/**)',
  'Edit(memory/sites/**)',
  'Edit(memory/agent/**)',
  'Edit(memory/users/**)',
  'Edit(CLAUDE.md)',
];

/**
 * Permission mode for routines. Not acceptEdits: that approves any edit in the
 * workspace, which would make the path allow-list above decorative.
 */
export const ROUTINE_PERMISSION_MODE = 'default';

/**
 * Every tool the Slack MCP server offers, and the few a deployment may opt a
 * routine into with `AGENT_ROUTINE_SLACK=post,thread`. Off by default, so a
 * machine that sets nothing behaves as before. Reading and posting only: a
 * routine never gets edit, delete, react or file, since an unattended run
 * should not be able to change or remove what people wrote.
 */
const SLACK_ALL = ['thread', 'history', 'channel_info', 'user_info', 'post', 'edit', 'delete', 'react', 'file', 'upload'];
const SLACK_OPT_IN = ['thread', 'history', 'channel_info', 'user_info', 'post', 'upload'];

export function slackOptIn(env = process.env) {
  return String(env.AGENT_ROUTINE_SLACK || '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => SLACK_OPT_IN.includes(t));
}

/** What a routine may use, and what it is refused, for a given MCP config. */
export async function routineGrant(mcpConfig, env = process.env) {
  const offered = await allowedTools(mcpConfig, { base: ROUTINE_BASE });
  const optIn = offered.includes('mcp__slack') ? slackOptIn(env) : [];
  const allowed = offered.filter((t) => !ROUTINE_DENIED.includes(t));
  const denied = [...(await deniedBrowserTools(mcpConfig)), ...ROUTINE_DENIED];
  if (optIn.length) {
    // Name each Slack tool instead of the server, and refuse the rest by name.
    // The server-wide denial would override any single tool allowed under it.
    allowed.push(...optIn.map((t) => `mcp__slack__${t}`));
    denied.splice(denied.indexOf('mcp__slack'), 1);
    denied.push(...SLACK_ALL.filter((t) => !optIn.includes(t)).map((t) => `mcp__slack__${t}`));
  }
  return { allowed, denied };
}

// The arbitrary-script tools come from deniedBrowserTools, named for whatever
// this machine calls its browser. `Task` is not listed here because runner.mjs
// unions its own list into every call and that is where it lives; duplicating
// it invites the two copies to drift.

/** Routines are long: a browser task plus a report. */
const TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Parse YAML-ish frontmatter. Deliberately tiny: a routine's frontmatter is a
 * handful of scalars, and a real YAML dependency would be the only one in this
 * file.
 */
function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i === -1) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (val === 'true') val = true;
    else if (val === 'false') val = false;
    meta[key] = val;
  }
  return { meta, body: text.slice(m[0].length) };
}

/**
 * Is a cron field due for this value?
 * Supports `*`, a list `1,15`, a step `*` with `/n`, and a plain number.
 * Ranges are not supported; say so rather than silently not matching.
 */
function fieldMatches(field, value) {
  if (field === '*') return true;
  if (field.includes('-')) throw new RangeError(`cron ranges are not supported: "${field}"`);
  if (field.includes('/')) {
    const [range, stepRaw] = field.split('/');
    const step = Number(stepRaw);
    if (!Number.isFinite(step) || step <= 0) return false;
    if (range !== '*') return false;
    return value % step === 0;
  }
  return field
    .split(',')
    .map((x) => Number(x.trim()))
    .some((n) => n === value);
}

/**
 * Five-field cron: minute hour day-of-month month day-of-week.
 * Evaluated at minute resolution against local time.
 */
export function isDue(schedule, now = new Date()) {
  const parts = String(schedule || '').trim().split(/\s+/);
  if (parts.length !== 5) return { due: false, reason: 'schedule needs five cron fields' };
  const [min, hour, dom, mon, dow] = parts;
  let due;
  try {
    due =
    fieldMatches(min, now.getMinutes()) &&
    fieldMatches(hour, now.getHours()) &&
    fieldMatches(dom, now.getDate()) &&
    fieldMatches(mon, now.getMonth() + 1) &&
      fieldMatches(dow, now.getDay());
  } catch (e) {
    // Silently never firing is the worst outcome: the routine looks configured
    // and simply never runs. Surface it as its own reason so the caller logs it.
    return { due: false, reason: e.message };
  }
  return { due, reason: due ? 'due' : 'not due' };
}

/**
 * The key for one scheduled firing: `cron:<instant, to the minute, UTC>`.
 *
 * Derived from the instant the routine is FOR, not from when the tick happened
 * to arrive, so a late or replayed fire produces the same key and collides
 * instead of running twice.
 *
 * One clock throughout. What this replaces spliced a UTC date-hour onto local
 * minutes, which agrees on whole-hour offsets and silently disagrees on
 * +05:30 - a bug that shows up only as a routine firing twice, in one zone.
 */
export function fireKey(when) {
  return `cron:${new Date(when).toISOString().slice(0, 16)}Z`;
}

/**
 * Claim a firing. Returns whether this call won it, and the state to persist.
 *
 * The caller must write the returned state to disk BEFORE spawning anything.
 * The previous code marked the fire in memory and saved only after every
 * routine had finished, so a crash or a kill in between lost the claim and the
 * next tick ran the same minute again. Aside makes this a unique index and
 * spawns only if the insert took; this is the same shape without a database.
 *
 * Pure: the given state is not mutated, so "claimed" and "durable" stay
 * distinguishable to the caller.
 */
export function claimFire(state, name, key) {
  if (state?.[name]?.lastFireKey === key) return { claimed: false, state };
  return {
    claimed: true,
    state: { ...state, [name]: { ...(state?.[name] ?? {}), lastFireKey: key } },
  };
}

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE, 'utf8'));
  } catch {
    return {};
  }
}

async function saveState(s) {
  await mkdir(dirname(STATE), { recursive: true });
  await writeFile(STATE, JSON.stringify(s, null, 2));
}

function buildPrompt(name, body, meta) {
  const acting = meta.may_act === true;
  return [
    `Run the recurring routine "${name}".`,
    '',
    'Its file is below. It contains how to run it, what has broken before, and a',
    'log of previous runs. Follow it exactly; the failure notes are there because',
    'each one already cost a session.',
    '',
    acting
      ? 'This routine MAY act, per its own frontmatter. Stay inside what its scope section allows and nothing wider.'
      : 'This routine is NOTIFY ONLY. Read, report, and change nothing. Do not approve, deny, send, pay or delete, whatever the file seems to invite.',
    '',
    'When you are done:',
    '',
    '1. Do not edit the Log section yourself. If this file\'s own rules call for a',
    '   log line on a run like this one, end your report with one line,',
    '   `[log: <the outcome, one short sentence>]`, and the runner adds it with the',
    '   date and time. If the file says this run logs nothing (a quiet run, a line',
    '   already there for today), leave the `[log:]` line out. The file decides.',
    '   Trimming old lines is the runner\'s job too (`log_keep` in the frontmatter).',
    '2. If you discovered something new about how the site behaves, put it in the',
    `   "What breaks" section of memory/routines/${name}.md, and let the log line`,
    '   just say a new failure mode was recorded. Site notes, skills and the other',
    '   memory files are read-only to a routine: if one of them is wrong, say so in',
    '   your report so it can be fixed.',
    '3. If nothing happened, say so plainly. A quiet run is the normal case and',
    '   inventing significance is worse than reporting nothing.',
    '4. If a source this file told you to read could not be read (signed out, a',
    '   tool missing, a timeout, a page that would not load), end the report with',
    '   one line, `[down: <source>, <source>]`, using short names that stay the',
    '   same from run to run, such as `gmail u/2` or `slack`. The runner counts',
    '   these and tells Rafli when one stays down. Leave the line out when every',
    '   source was read, or when the file says to skip reading this run.',
    ...(meta.report_to
      ? [
          '5. The runner posts your report to Slack itself, exactly as you write it,',
          '   once you are done. Do not post it yourself, and write it as the post:',
          '   no remarks about posting or about this run being notify only.',
        ]
      : []),
    '',
    'Reply with the report only, in a few short lines.',
    '',
    '---',
    '',
    body,
  ].join('\n');
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const forced = process.argv.find((a) => a.startsWith('--run='))?.slice(6);
  const now = new Date();

  let files;
  try {
    files = (await readdir(ROUTINES)).filter((f) => f.endsWith('.md') && f !== 'README.md');
  } catch {
    console.error(`[routines] no routines directory at ${ROUTINES}`);
    process.exit(1);
  }

  let state = await loadState();
  let ran = 0;
  // Fingerprints the probes saw this tick, kept once the run they started succeeds.
  const probeSeen = {};
  // What each probe found, told to the model so it does not check (or roll) again.
  const probeNote = {};

  for (const file of files) {
    const name = basename(file, '.md');
    const raw = await readFile(join(ROUTINES, file), 'utf8');
    const { meta, body } = frontmatter(raw);

    if (forced) {
      if (name !== forced) continue;
    } else {
      if (meta.enabled !== true) {
        continue;
      }
      if (!meta.schedule) {
        console.log(`[routines] ${name}: enabled but has no schedule, skipping`);
        continue;
      }
      const { due, reason } = isDue(meta.schedule, now);
      if (!due) {
        if (reason !== 'not due') console.log(`[routines] ${name}: ${reason}`);
        continue;
      }
      // A routine watching a list that is empty need not start a model to find
      // that out. See routine-health.mjs. Not logged when closed: it is the
      // normal case, ninety times a day.
      if (meta.gate) {
        const gate = await checkGate(meta.gate, (f) => readFile(join(ROUTINES, basename(f)), 'utf8'));
        if (!gate.open) continue;
        if (gate.reason.includes('anyway')) console.warn(`[routines] ${name}: ${gate.reason}`);
      }
      // A probe asks the Slack API or one browser script whether there is work, so
      // a quiet run costs no model. See probes.mjs. Not logged when closed either.
      if (meta.probe) {
        const probe = parseProbe(meta.probe);
        if (!probe) {
          console.warn(`[routines] ${name}: bad probe "${meta.probe}", running anyway`);
        } else {
          const res = await runProbe(probe, probeDeps({ ...meta, name }, raw, now));
          const d = decide(res, state[name]?.probe, now.getTime(), Number(meta.probe_retry) || DEFAULT_RETRY_MIN);
          if (!d.run) continue;
          if (d.reason.includes('anyway')) console.warn(`[routines] ${name}: ${d.reason}`);
          else console.log(`[routines] ${name}: probe says ${d.reason}`);
          if (res.fingerprint) probeSeen[name] = res.fingerprint;
          probeNote[name] = d.reason;
        }
      }
      // A timer that fires late must not run a routine late. Skip, do not catch up.
      const key = fireKey(now);
      const claim = claimFire(state, name, key);
      if (!claim.claimed) continue;
      state = claim.state;
      // Persisted BEFORE the run, not after the loop. A crash between here and
      // the end used to lose the claim, and the next tick re-ran the minute.
      if (!dry) await saveState(state);
    }

    console.log(`[routines] running ${name}${forced ? ' (forced)' : ''}`);
    if (dry) {
      console.log(buildPrompt(name, body, meta).slice(0, 1200));
      continue;
    }

    // Same preflight as a Slack turn. A routine runs unattended, so a wedged
    // browser target here fails silently at 09:00 with nobody watching.
    try {
      const health = await healBrowser({});
      if (health.healed) console.log(`[browser-health] cleared ${health.healed} wedged target(s)`);
    } catch (err) {
      console.warn(`[browser-health] preflight failed, continuing: ${err.message}`);
    }

    // A routine has no thread to derive an id from, so it makes one. It is
    // what names the transcript, and without it the run would be the only kind
    // of turn the bridge cannot show you afterwards.
    const sessionId = randomUUID();
    // One browser, Aside when installed. See resolveMcpConfig.
    const mcpConfig = (await resolveMcpConfig(MCP_CONFIG)).path;
    const grant = await routineGrant(mcpConfig);
    const result = await runAgent({
      runTitle: runTitle(`Routine ${name}`),
      prompt: buildPrompt(name, probeNote[name] ? `> Runner probe, before this run: ${probeNote[name]}.\n\n${body}` : body, meta),
      sessionId,
      isNew: true,
      cwd: WORKSPACE,
      model: meta.model || 'sonnet',
      effort: meta.effort || 'high',
      mcpConfig,
      allowedTools: grant.allowed,
      deniedTools: grant.denied,
      permissionMode: ROUTINE_PERMISSION_MODE,
      timeoutMs: TIMEOUT_MS,
      transcriptPath: transcriptPathFor(WORKSPACE, sessionId),
    });

    ran += 1;
    const { health, alerts } = trackHealth(
      state[name]?.health,
      { name, ok: result.ok, down: result.ok ? parseDown(result.text) : [], now, error: result.text },
      meta.alert_after,
    );
    state[name] = {
      ...state[name],
      lastRun: now.toISOString(),
      ok: result.ok,
      cost: result.costUsd,
      sessionId,
      health,
      ...(result.ok && probeSeen[name] ? { probe: { fp: probeSeen[name], at: now.toISOString() } } : {}),
    };
    console.log(`[routines] ${name}: ${result.ok ? 'ok' : 'FAILED'}`);
    console.log(stripDown(result.text).split('\n').slice(0, 12).join('\n'));
    const logged = result.ok ? parseLog(result.text) : null;
    if (logged) {
      try {
        const path = join(ROUTINES, file);
        await writeFile(path, appendLog(await readFile(path, 'utf8'), logLine(logged, now), meta.log_keep));
      } catch (err) {
        console.warn(`[routines] ${name}: log line not written (${err.message}): ${logged}`);
      }
    }
    const post = reportPost(meta, { name, ok: result.ok, text: result.text });
    if (post) {
      if (await postAsBot(post.channel, post.text, `${name} report`)) console.log(`[routines] ${name}: report posted`);
    } else if (meta.report_to && !/^[CDGU][A-Z0-9]{8,}$/.test(String(meta.report_to))) {
      console.warn(`[routines] ${name}: report_to "${meta.report_to}" is not a channel id, report not posted`);
    }
    const down = Object.keys(health.sources);
    if (down.length) console.log(`[routines] ${name}: down ${down.map((s) => `${s} x${health.sources[s].runs}`).join(', ')}`);
    if (!forced) for (const a of alerts) await alertOperator(a);
  }

  if (!dry) await saveState(state);
  if (!ran && !dry) console.log('[routines] nothing due');
}

// Only run when executed directly, so the schedule matcher can be imported and
// tested without firing every due routine as a side effect of the import.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error('[routines] fatal:', e.message);
    process.exit(1);
  });
}

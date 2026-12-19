#!/usr/bin/env node
/**
 * Consolidate recent sessions into durable memory.
 *
 * The agent already writes memory opportunistically, when something surprises it
 * mid-task. That produces good notes about *sites* and almost nothing about the
 * *person*, because noticing "he corrected me twice about tone" requires looking
 * back across sessions, which nothing was doing.
 *
 * This is that look back. It runs on a timer, reads whatever transcripts are new
 * since the last run, and hands them to a Claude Code session whose only job is
 * to update the memory tree. The judgement stays in the model; this file just
 * decides what it gets to see.
 *
 * What it feeds in is deliberately narrow. A transcript averages 1.5MB, almost
 * all of it tool calls and their results, which are noise for this purpose. What
 * matters is what the user asked, what was reported back, and above all where
 * the user pushed back. A correction is the single highest-signal event
 * available: it is the user stating a preference in the one moment they cared
 * enough to interrupt.
 */

import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { observe, render as renderBrowsing } from './observe.mjs';
import { asideDigest } from './aside-memory.mjs';

/**
 * Claude Code stores a session transcript under ~/.claude/projects/<encoded>,
 * where <encoded> is the absolute workspace path with every `/` and `.` turned
 * into `-`. So /home/u/.local/share/agentic-browser/workspace becomes
 * -home-u--local-share-agentic-browser-workspace: the double dash is the slash and
 * the dot of `/.local` collapsing together.
 */
function encodeProjectDir(abs) {
  return abs.replace(/[/.]/g, '-');
}

const WORKSPACE =
  process.env.AGENT_WORKSPACE || join(homedir(), '.local', 'share', 'agentic-browser', 'workspace');
const TRANSCRIPTS =
  process.env.AGENT_TRANSCRIPTS ||
  join(homedir(), '.claude', 'projects', encodeProjectDir(WORKSPACE));
/**
 * Claude Code in his terminal shares this memory tree (2026-12-20), so its
 * sessions are dreamed too. By default that is the sessions started from his
 * home directory; AGENT_DREAM_EXTRA_TRANSCRIPTS takes a `:`-separated list of
 * project directories instead (empty turns it off).
 */
const EXTRA_TRANSCRIPTS = (
  process.env.AGENT_DREAM_EXTRA_TRANSCRIPTS ?? join(homedir(), '.claude', 'projects', encodeProjectDir(homedir()))
)
  .split(':')
  .filter(Boolean);
const ENV_PATH = process.env.AGENT_ENV_PATH || join(homedir(), '.config', 'agentic-browser', 'env');
const STATE =
  process.env.AGENT_DREAM_STATE ||
  join(homedir(), '.local', 'state', 'agentic-browser', 'dream.json');

const exec = promisify(execFile);

/**
 * Commit and push the memory tree if it is a git repo.
 *
 * This runs unattended on a timer, so without it the backup silently goes stale
 * from the first night onwards and you find out when you need it. Entirely
 * optional: if the workspace is not a repo, or has no remote, or nothing
 * changed, this does nothing and says so. A backup failure must never look like
 * a consolidation failure, so every step here is non-fatal.
 */
async function backup(workspace) {
  const git = (...args) => exec('git', ['-C', workspace, ...args]);
  try {
    await git('rev-parse', '--is-inside-work-tree');
  } catch {
    return 'not a git repo, skipped';
  }
  try {
    const { stdout } = await git('status', '--porcelain');
    if (!stdout.trim()) return 'no changes';

    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    await git('add', '-A');
    await git('commit', '-m', `memory: consolidation ${stamp}`);

    try {
      await git('remote', 'get-url', 'origin');
    } catch {
      return 'committed, no remote to push to';
    }

    // A rejected push usually means the same repo was written from another
    // machine, which is normal when memory is backed up from more than one
    // place. Rebase onto whatever arrived and try once more. Observed
    // 2026-08-26: an unrelated export pushed from elsewhere blocked the first
    // automated backup, and a silent --quiet push hid the reason.
    try {
      await git('push', '--quiet', 'origin', 'HEAD');
      return 'committed and pushed';
    } catch (first) {
      try {
        await git('fetch', '--quiet', 'origin');
        await git('-c', 'rebase.autoStash=true', 'rebase', 'origin/HEAD');
        await git('push', '--quiet', 'origin', 'HEAD');
        return 'committed and pushed after rebasing onto remote changes';
      } catch (second) {
        // Leave the rebase un-abandoned rather than guessing; a human should
        // look. The commit is safe locally either way.
        await git('rebase', '--abort').catch(() => {});
        return `committed locally, push rejected: ${String(first.message).split('\n')[0]}`;
      }
    }
  } catch (e) {
    return `backup failed: ${e.message.split('\n')[0]}`;
  }
}

/** Per session, so one enormous thread cannot crowd out five short ones. */
const MAX_TURNS_PER_SESSION = 40;
const MAX_CHARS_PER_TURN = 600;
/**
 * Conversation per consolidation call, and calls per night. This replaced a cap
 * of the newest 12 sessions (2026-12-20): Hammock makes 40 to 170 transcripts a
 * day, mostly routine runs, so the cap read routine runs and silently dropped
 * every real conversation older than them. Now routine runs are grouped into one
 * line each, conversations go first, and whatever does not fit tonight is kept
 * for the next run instead of being skipped.
 */
const BATCH_CHARS = Number(process.env.AGENT_DREAM_BATCH_CHARS) || 150_000;
const MAX_BATCHES = Number(process.env.AGENT_DREAM_MAX_BATCHES) || 3;
/** A transcript waiting longer than this is dropped from the queue. */
const PENDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** First line of a routine run's prompt (routines.mjs buildPrompt). */
const ROUTINE_RUN = /^Run the recurring routine "([^"]+)"/;
/** First line of aside-feed's prompt: plumbing, like a dream session. */
const FEED_MARKER = 'You are filing facts that Aside learned into hammock-memory';
/** Harness lines in terminal transcripts that are not something he said. */
const HARNESS_TEXT =
  /^(<(local-command|command-|system-reminder|task-notification|bash-|user-memory)|Caveat: The messages below|This session is being continued from a previous conversation|\[Request interrupted|Base directory for this skill:|Tool loaded\.\s*$)/;

/**
 * Phrases that mark the user correcting, contradicting or redirecting. Crude on
 * purpose: a false positive costs a few hundred characters of context, a false
 * negative loses the most valuable thing in the transcript.
 */
/**
 * First line of this file's own prompt, used both to build it and to recognise
 * it. Dream runs in the same workspace as everything else, so its transcripts
 * land in the same directory and are read by the NEXT run. Left unfiltered, it
 * consolidates its own reflections: the previous run's summary looks like an
 * agent turn, and the prompt's own "do NOT write" instructions match the
 * correction regex and get flagged as the user pushing back.
 *
 * Observed on 2026-08-26: the only [PUSHBACK] line in a whole batch was this
 * prompt. That run reasoned its way past it, which is not something to rely on.
 */
const DREAM_MARKER = 'You are consolidating recent sessions into your own long-term memory.';

const CORRECTION =
  /\b(no|nope|actually|instead|wrong|didn'?t|doesn'?t|not what|i meant|rather|stop|revert|undo|don'?t)\b/i;

async function loadState() {
  try {
    return JSON.parse(await readFile(STATE, 'utf8'));
  } catch {
    return { lastRun: 0 };
  }
}

function textOf(entry) {
  const c = entry?.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .filter((b) => b?.type === 'text')
    .map((b) => b.text)
    .join(' ')
    .trim();
}

/** Reduce one transcript to its conversation, dropping every tool call. */
async function distil(path) {
  const raw = await readFile(path, 'utf8');
  const turns = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    const t = textOf(e);
    if (!t) continue;
    // The bridge prepends thread context and a location note to the first
    // prompt. That is plumbing, not something the user said.
    if (/^Slack thread so far|^You are replying in Slack channel/.test(t)) continue;
    // A dream or aside-feed session, recognised by its own prompt. Nothing in it
    // is a real conversation, so drop the transcript rather than line by line.
    if (t.startsWith(DREAM_MARKER) || t.startsWith(FEED_MARKER)) return null;
    // A routine run: grouped by name in the prompt, never read turn by turn.
    // Its prompt says "Do not approve, deny, send..." which the correction
    // regex would flag as pushback on every run.
    if (!turns.length && e.type === 'user') {
      const r = ROUTINE_RUN.exec(t);
      if (r) return distilRoutine(path, r[1], raw);
    }
    // Terminal transcripts carry harness notices as user text.
    if (e.type === 'user' && HARNESS_TEXT.test(t)) continue;
    turns.push({
      who: e.type === 'user' ? 'USER' : 'AGENT',
      text: t.length > MAX_CHARS_PER_TURN ? `${t.slice(0, MAX_CHARS_PER_TURN)}…` : t,
    });
  }
  if (!turns.length) return null;

  // Keep the tail, which is where corrections and conclusions live, and flag
  // the pushback so the consolidating model does not have to hunt for it.
  const kept = turns.slice(-MAX_TURNS_PER_SESSION);
  const firstUser = kept.findIndex((t) => t.who === 'USER');
  let pushback = 0;
  let userTurns = 0;
  const lines = kept.map((t, i) => {
    const flagged = t.who === 'USER' && CORRECTION.test(t.text);
    if (t.who === 'USER') userTurns++;
    // The opening request often reads like a correction ("don't...") without
    // being one, so only later pushback raises the session's priority.
    if (flagged && i !== firstUser) pushback++;
    return `${t.who}${flagged ? ' [PUSHBACK]' : ''}: ${t.text}`;
  });
  if (!userTurns) return null;
  return { kind: 'conversation', path, turns: kept.length, pushback, userTurns, body: lines.join('\n') };
}

/** A routine run reduced to its name and the last thing the agent reported. */
function distilRoutine(path, name, raw) {
  let last = '';
  for (const line of raw.split('\n')) {
    if (!line.includes('"assistant"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === 'assistant') last = textOf(e) || last;
    } catch {
      /* skip */
    }
  }
  return { kind: 'routine', path, name, last: last.replace(/\s+/g, ' ').slice(0, 300) };
}

const PROMPT = `${DREAM_MARKER}

Below are a digest of how the user has actually been using their browser when
nobody asked them anything, transcripts of conversations between the user and
you with tool calls stripped out, and a one-line-per-routine list of the
recurring routines that ran.

Conversations come from two places, named in each session's header:
- HAMMOCK: Slack and the bridge.
- TERMINAL: Claude Code in his terminal, which shares this memory tree. These are
  long technical sessions (code, the Mac Studio, setup work). Keep the decisions,
  his corrections and the durable facts; never the steps.
Sessions are ordered with the most corrections first. This may be one batch of
several; another call files the rest, so do not wait for them.

The ROUTINE RUNS list is observation only. Never edit \`routines/\`, \`sites/\` or
\`skills/\` because of it. If a routine failed on every run, say so in your summary.

The browsing digest is the more interesting half, because it shows work you were
never told about. A site appearing there that never appears in a conversation is
a project you do not know exists. Sites they return to daily are the tools they
live in. The busiest hours are their working day. Note these as facts about the
user, not as a list of URLs, and never write anything that reads like a
surveillance log.

Lines marked [PUSHBACK] are moments the user corrected,
contradicted or redirected you. Those are the most valuable lines here: a
correction is the user stating a preference at the one moment they cared enough
to interrupt.

Your job is to update the memory tree in \`memory/\` so that a future session
starts already knowing what these sessions taught. Read the existing files first.

What to write:

- **Facts about the user.** How they phrase things, what they consider done, what
  annoys them, what they ask for repeatedly, the vocabulary they use for their own
  tools and projects. This is the category that is currently thinnest and the one
  that makes the difference between a tool and a companion.
- **Corrections, as rules.** "He asked twice for the answer before the detail" is
  a fact. Turn it into the rule it implies.
- **Site and workflow specifics** you had to discover.

What NOT to write:

- Anything you could re-derive in ten seconds.
- One-off task details. "Marked OOO on 25 Aug" is history, not memory.
- Secrets. No passwords, tokens or codes, ever, whatever appeared in a transcript.
- Anything about a person other than the user unless it changes how you should act.

Where it lives, one home for each fact. \`memory/README.md\` has the full table.
Aside keeps a memory of its own and shows it below under WHAT ASIDE ALREADY HOLDS.

- **Company facts** (A1C, Sally, 0spike, work people, ongoing work, recurring jobs,
  ideas that outlive a tool) go in \`memory/companies/\`, \`concepts/\`, \`projects/\`
  or \`routines/\`. Tara, the second agent, reads those live, so that is how she
  learns them. Put nothing personal about the user in them.
- **How the user works and what he expects** goes in \`memory/users/\`. Tara does
  not read it.
- **Aside's memory is read only.** You were never given its path and must not
  look for it. If Aside already holds a fact, do not write it again. At most add
  a one-line pointer to its path. Record only what Aside lacks, which is what
  happened through Slack, this bridge and his terminal. (A separate job,
  aside-feed, files Aside's own new facts into this tree.)
- **If this tree and Aside disagree**, do not pick one quietly. Say so in your
  summary and leave both as they are.
- **Do not touch Tara's workspace.** She promotes her own notes.
- Never write an em dash or the folded-hands emoji, in any file.

How to write it:

- **Merge, do not append.** If a file already covers the topic, edit that section.
  A memory tree that grows by accretion becomes unreadable and then unread.
- **Date anything that supersedes an earlier note**, and delete what it replaces.
  A file that contradicts itself with no ordering is worse than one that is stale.
- Put facts in \`memory/\`; put repeatable procedures in \`skills/\` instead.
  Write to \`skills/\`, never \`.claude/skills/\`: that path is a symlink to it and
  the harness refuses any write inside \`.claude/\`.
- Keep \`CLAUDE.md\`'s index accurate if you add a file.
- Be brief. Every line here is paid for on every future session.

What makes a memory useful later (measured in Letta's FrontierMemory benchmark,
2026-10, and true of this tree):

- **Write instructions, not summaries.** A future session reads memory while
  deciding what to do. "Check his DMs too when a thread has no answer" beats "a
  thread had no answer once". A skill's \`description\` says exactly when to load
  it and starts with "Use when"; a vague description means it never loads.
- **Generalise from the cause, not the incident.** Key a rule to what made it true
  (the task, the site, the person), not to incidental details of one run such as
  a file size, an id or a time, unless that detail is the real trigger. A rule
  tied to an incidental detail never fires again.

Shape and checks:

- **Page format.** When you create a semantic page, or rewrite most of one, use
  the format in \`memory/README.md\` ("Page format"): \`## Current\` for what is
  believed now, \`## History\` with one dated line per change citing its source
  session. Do not reformat a page you only touch lightly.
- **Episodic.** For a correction, a failure, a decision or a first mention (see
  \`memory/episodic/README.md\`), add a short entry to
  \`memory/episodic/YYYY-MM-DD.md\` for the day it happened, citing the session id
  from the session header. Skip routine successes.
- **Check every edit.** After each Edit, re-read the edited region and confirm the
  text landed as intended, and that you did not add a heading, History line or
  paragraph that was already there. Two other agents write here too.

At the end, output a plain-text summary in exactly this shape, at most 15 lines,
in short sentences, for a morning note to him:

Changed:
- <file>: <what changed and why>
Needs his call:
- <a conflict you left alone, with both sides> (or "- nothing")

If the sessions taught nothing durable, write "Changed:" then "- nothing" and
change nothing. That is a valid and common outcome, and inventing a lesson to
look productive is worse than silence.`;

/** Every transcript in `dir` changed since `since`, or still waiting from a run that ran out of room. */
async function collect(dir, source, since, pending) {
  let files;
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files.filter((x) => x.endsWith('.jsonl'))) {
    const p = join(dir, f);
    const s = await stat(p).catch(() => null);
    if (s && (s.mtimeMs > since || pending.has(p))) out.push({ p, mtime: s.mtimeMs, source });
  }
  return out;
}

function sessionBlock(d) {
  const day = new Date(d.mtime).toLocaleDateString('en-CA', { timeZone: process.env.TZ || 'Asia/Makassar' });
  const id = d.path.split('/').pop().slice(0, 8);
  return `--- ${d.source} session ${id}, ${day}, ${d.turns} turns ---\n${d.body}`;
}

/** Routine runs, one line per routine: how often, and the newest run's last report. */
function routineDigest(routines) {
  const by = new Map();
  for (const r of routines) {
    const cur = by.get(r.name) || { runs: 0, newest: 0, last: '' };
    cur.runs++;
    if (r.mtime > cur.newest) Object.assign(cur, { newest: r.mtime, last: r.last });
    by.set(r.name, cur);
  }
  return [...by]
    .sort((a, b) => b[1].runs - a[1].runs)
    .map(([name, v]) => `- ${name}: ${v.runs} run(s). Newest report: ${v.last || '(none)'}`)
    .join('\n');
}

/** Run one consolidation call. Returns the parsed CLI result or throws. */
async function consolidate(input) {
  const args = [
    '-p',
    input,
    '--output-format',
    'json',
    '--model',
    'opus',
    '--effort',
    'high',
    '--permission-mode',
    'acceptEdits',
    '--allowedTools',
    'Read Write Edit Glob Grep',
    '--disallowedTools',
    'Task Bash WebFetch WebSearch',
  ];
  const child = spawn('claude', args, {
    cwd: WORKSPACE,
    // Same trap as the runner: a piped stdin that never reaches EOF hangs the CLI.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((r) => child.on('close', r));
  let parsed = null;
  try {
    parsed = JSON.parse(out.trim());
  } catch {
    /* fall through to raw output */
  }
  if (!parsed || parsed.is_error) throw new Error(`exit ${code}: ${(err || out).slice(0, 400)}`);
  return parsed;
}

const git = (...args) => exec('git', ['-C', WORKSPACE, ...args]).then((r) => r.stdout.trim());

/**
 * The memory-rot check (hammock-memory scripts/memory-lint.mjs) over what changed
 * tonight. Optional: an older tree without the script just skips it.
 */
async function lint(fromSha) {
  try {
    const { stdout } = await exec('node', [join(WORKSPACE, 'scripts', 'memory-lint.mjs'), '--json', ...(fromSha ? ['--since', fromSha] : [])], {
      cwd: WORKSPACE,
      maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (e) {
    // The script exits 1 when it finds errors but still prints its JSON.
    try {
      return JSON.parse(e.stdout);
    } catch {
      return null;
    }
  }
}

/**
 * The morning note: what tonight's run changed and what needs his call, as a DM
 * from the bot. Without it the dream's summary lands in a log nobody reads, and
 * a conflict it found waits forever (observed 2026-12-19: the autonomy clash).
 * Posted only when something changed, the check found a problem, or a conflict
 * needs him. AGENT_DREAM_NOTE=off turns it off.
 */
function morningNote({ summaries, stats, changed, lintResult, fromSha, toSha }) {
  const needsCall = summaries.some((s) => /Needs his call:\s*\n\s*-(?!\s*nothing)/i.test(s));
  // Size warnings stay out of the note: the big pages are touched most nights and
  // would repeat every morning. Running the check by hand still shows them.
  const warnings = lintResult ? lintResult.warnings.filter((w) => !/ceiling|always-loaded/.test(w.message)) : [];
  const errors = lintResult ? lintResult.errors : [];
  const problems = errors.length + warnings.length;
  if (!changed.length && !needsCall && !problems) return null;
  const day = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: process.env.TZ || 'Asia/Makassar' });
  const lines = [
    `*Memory, overnight ${day}*: read ${stats.conversations} conversation(s) (${stats.terminal} from your terminal) and ${stats.routines} routine run(s).`,
    '',
    ...summaries.map((s) => s.trim()),
  ];
  if (problems) {
    lines.push('', `Memory check: ${errors.length} error(s), ${warnings.length} warning(s).`);
    for (const p of [...errors, ...warnings].slice(0, 6)) lines.push(`- ${p.file}: ${p.message}`);
  }
  if (changed.length && fromSha && toSha && fromSha !== toSha) {
    lines.push('', `Undo tonight's changes: \`git -C ${WORKSPACE} revert --no-edit ${fromSha.slice(0, 9)}..${toSha.slice(0, 9)}\``);
  }
  if (stats.leftover) lines.push('', `${stats.leftover} session(s) did not fit tonight and wait for the next run.`);
  // House rules for anything posted as him or his agent.
  return lines.join('\n').replace(/\u2014/g, ',').replace(/\u{1F64F}/gu, '').slice(0, 3800);
}

async function postNote(text) {
  const { parseEnv } = await import('./slack-tools.mjs');
  const env = parseEnv(await readFile(ENV_PATH, 'utf8'));
  if (!env.SLACK_BOT_TOKEN || !env.ALLOWED_USER) throw new Error('SLACK_BOT_TOKEN or ALLOWED_USER missing');
  const { default: bolt } = await import('@slack/bolt');
  await new bolt.webApi.WebClient(env.SLACK_BOT_TOKEN).chat.postMessage({ channel: env.ALLOWED_USER, text });
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const state = await loadState();
  const since = process.argv.includes('--all') ? 0 : state.lastRun || 0;
  const startedAt = Date.now();
  const pending = new Set((state.pending || []).filter((p) => p && typeof p === 'string'));

  const found = [
    ...(await collect(TRANSCRIPTS, 'HAMMOCK', since, pending)),
    ...(await Promise.all(EXTRA_TRANSCRIPTS.map((d) => collect(d, 'TERMINAL', since, pending)))).flat(),
  ].filter((c) => startedAt - c.mtime < PENDING_MAX_AGE_MS || c.mtime > since);

  if (!found.length) {
    console.log('[dream] nothing new since last run');
    await writeFile(STATE, JSON.stringify({ ...state, lastRun: startedAt, pending: [] }, null, 2)).catch(() => {});
    return;
  }

  const conversations = [];
  const routines = [];
  for (const c of found) {
    const d = await distil(c.p).catch(() => null);
    if (!d) continue;
    Object.assign(d, { mtime: c.mtime, source: c.source });
    (d.kind === 'routine' ? routines : conversations).push(d);
  }
  // Corrections first, then the sessions where he said the most, newest first.
  conversations.sort((a, b) => b.pushback - a.pushback || b.userTurns - a.userTurns || b.mtime - a.mtime);

  const batches = [];
  let cur = [];
  let size = 0;
  const leftover = [];
  for (const d of conversations) {
    const block = sessionBlock(d);
    if (size + block.length > BATCH_CHARS && cur.length) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    if (batches.length >= MAX_BATCHES) {
      leftover.push(d.path);
      continue;
    }
    cur.push(block);
    size += block.length;
  }
  if (cur.length && batches.length < MAX_BATCHES) batches.push(cur);

  const stats = {
    conversations: conversations.length - leftover.length,
    terminal: conversations.filter((d) => d.source === 'TERMINAL' && !leftover.includes(d.path)).length,
    routines: routines.length,
    leftover: leftover.length,
  };
  const digest = routineDigest(routines);
  if (!batches.length && !digest) {
    console.log('[dream] new transcripts held no conversation');
    await writeFile(STATE, JSON.stringify({ ...state, lastRun: startedAt, pending: [] }, null, 2));
    return;
  }

  let browsing = null;
  try {
    browsing = renderBrowsing(await observe(since));
  } catch (e) {
    console.log(`[dream] browser history unavailable: ${e.message}`);
  }
  const aside = await asideDigest();

  const inputs = (batches.length ? batches : [[]]).map((blocks, i, all) =>
    [
      PROMPT,
      all.length > 1 ? `This is batch ${i + 1} of ${all.length}.` : '',
      i === 0 && browsing ? `=== HOW THEY USED THE BROWSER ===\n${browsing}` : '',
      i === 0 && aside ? `=== WHAT ASIDE ALREADY HOLDS (read only, do not copy) ===\n${aside}` : '',
      i === 0 && digest ? `=== ROUTINE RUNS (observation only) ===\n${digest}` : '',
      blocks.length ? `=== CONVERSATIONS ===\n${blocks.join('\n\n')}` : '=== CONVERSATIONS ===\n(none besides routine runs)',
    ]
      .filter(Boolean)
      .join('\n\n'),
  );

  console.log(
    `[dream] ${stats.conversations} conversation(s) (${stats.terminal} terminal), ${stats.routines} routine run(s) grouped, ` +
      `${inputs.length} batch(es), ${Math.round(inputs.reduce((n, x) => n + x.length, 0) / 1024)}KB` +
      (leftover.length ? `, ${leftover.length} left for the next run` : '') +
      (dry ? ' (dry run, nothing will be written)' : ''),
  );
  if (dry) {
    for (const [i, x] of inputs.entries()) {
      const conv = x.indexOf('=== ROUTINE RUNS');
      console.log(`--- batch ${i + 1}: ${x.length} chars ---`);
      console.log(x.slice(conv >= 0 ? conv : x.indexOf('=== CONVERSATIONS'), (conv >= 0 ? conv : x.indexOf('=== CONVERSATIONS')) + (Number(process.env.AGENT_DREAM_DRY_CHARS) || 2500)));
    }
    return;
  }

  const fromSha = await git('rev-parse', 'HEAD').catch(() => '');
  const summaries = [];
  let cost = 0;
  let failed = 0;
  for (const [i, input] of inputs.entries()) {
    try {
      const parsed = await consolidate(input);
      cost += parsed.total_cost_usd || 0;
      summaries.push(String(parsed.result || ''));
      console.log(`[dream] batch ${i + 1}: ${parsed.result}`);
    } catch (e) {
      failed++;
      console.error(`[dream] batch ${i + 1} failed: ${e.message}`);
    }
  }
  if (failed === inputs.length) process.exit(1);

  console.log(`[dream] backup: ${await backup(WORKSPACE)}`);
  const toSha = await git('rev-parse', 'HEAD').catch(() => '');
  const changed = fromSha
    ? (await git('diff', '--name-only', fromSha, 'HEAD', '--', 'memory', 'skills', 'CLAUDE.md').catch(() => '')).split('\n').filter(Boolean)
    : [];
  const lintResult = await lint(fromSha);

  await writeFile(
    STATE,
    JSON.stringify({ lastRun: startedAt, pending: leftover, sessions: stats.conversations, routines: stats.routines, cost }, null, 2),
  );

  const note = morningNote({ summaries, stats, changed, lintResult, fromSha, toSha });
  if (note && process.env.AGENT_DREAM_NOTE !== 'off') {
    try {
      await postNote(note);
      console.log('[dream] morning note sent');
    } catch (e) {
      console.warn(`[dream] morning note not sent: ${e.message}`);
    }
  }
}

main().catch((e) => {
  console.error('[dream] fatal:', e.message);
  process.exit(1);
});

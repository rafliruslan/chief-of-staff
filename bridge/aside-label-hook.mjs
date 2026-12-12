#!/usr/bin/env node
/**
 * PreToolUse hook for Aside's repl and exec tools: labels every call with the
 * agent's name and what the run is for, so Aside's Agent Activity and task list
 * show who is using the browser and why.
 *
 * It only fills in `agent`, `title` and `session_title` when the call left them
 * empty, and never touches anything else (profile, code, prompt). It makes no
 * permission decision, so the guard hooks and deny rules decide as before.
 *
 * The agent's name comes from AGENT_LABEL, else from the workspace folder
 * (`tara-workspace` -> Tara). The run's title comes from AGENT_RUN_TITLE, which
 * the runner sets per run ("Slack thread", "Routine: daily-brief").
 */
import { basename } from 'node:path';

export function agentLabel(env = process.env) {
  const raw = env.AGENT_LABEL || basename(env.AGENT_WORKSPACE || '').split(/[-_.]/)[0] || 'agent';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** A run's title for AGENT_RUN_TITLE: where it came from, then the first words of the ask. */
export function runTitle(kind, text = '') {
  const words = String(text).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const short = words.length > 50 ? `${words.slice(0, 49).replace(/\s+\S*$/, '')}…` : words;
  return short ? `${kind}: ${short}` : kind;
}

/** The labelled input, or null when there is nothing to add. */
export function labelled(input, env = process.env) {
  if (!input || typeof input !== 'object') return null;
  const who = agentLabel(env);
  const what = String(env.AGENT_RUN_TITLE || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const title = what ? `${who}: ${what}` : who;
  const add = {};
  if (!input.agent) add.agent = 'other'; // Aside records any name outside its own list as "other"
  if (!input.title) add.title = title;
  if (!input.session_title) add.session_title = title;
  return Object.keys(add).length ? { ...input, ...add } : null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let raw = '';
  process.stdin.on('data', (d) => (raw += d));
  process.stdin.on('end', () => {
    try {
      const next = labelled(JSON.parse(raw).tool_input);
      if (next) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: next } }));
    } catch {
      // A label is never worth blocking a run: say nothing and let the call go.
    }
    process.exit(0);
  });
}

/**
 * Exit when the Slack socket has been down too long, so launchd restarts the
 * bridge with a fresh one.
 *
 * Socket Mode reconnects on its own, and mostly that works: on a bad network
 * day it dropped and came back 16 times without anyone noticing. Nothing
 * checks that it does come back, though: the client gives up on some errors
 * (apps.connections.open failing on a network error counts as unrecoverable),
 * and a reconnect that never completes logs nothing. The process stays up,
 * launchd sees nothing wrong, and mentions go nowhere until someone asks why
 * the agent stopped answering. That is how 2026-10-15 22:19 looked from the
 * outside: a mention, no event, no log line.
 *
 * So this watches the client's own lifecycle events. "connected" is Slack's
 * hello on a new socket; anything else means there is no socket to deliver
 * on. Down for STALE_MS: exit, the same way binary-watch does. A run still
 * in flight posts its reply over HTTP, not the socket, so it gets up to
 * GRACE_MS more to finish first.
 *
 * Unless Slack cannot be reached at all. Then the fault is the network, a
 * restart lands in the same outage and only costs the runs in flight, so it
 * waits. Once Slack answers again the client gets SETTLE_MS to reconnect on
 * its own before the clock above counts. See slack-net.mjs.
 *
 * Every drop and recovery is logged with a time, so the next incident shows
 * how long the bridge was deaf instead of leaving a guess.
 *
 * `onReconnect(downSince)` runs on each recovery, so the caller can look for
 * messages sent while there was no socket. See catchup.mjs. `onUp(now)` runs on
 * every check that finds the socket up, so the caller can record it.
 */

export const CHECK_MS = 15 * 1000;
export const STALE_MS = 3 * 60 * 1000;
export const GRACE_MS = 10 * 60 * 1000;
export const SETTLE_MS = 45 * 1000;

const DOWN_EVENTS = ['connecting', 'reconnecting', 'disconnecting', 'disconnected'];

/**
 * What to do now. 'ok' while connected or not down long enough, 'offline' while
 * Slack cannot be reached, 'wait' while stale but a run is in flight and the
 * grace has not run out, else 'exit'. `reachableSince` is when Slack was last
 * found to answer again, null while it does not.
 */
export function verdict({ up, since, reachableSince = since, now, busy = false, staleMs = STALE_MS, graceMs = GRACE_MS, settleMs = SETTLE_MS }) {
  if (up) return 'ok';
  if (reachableSince === null) return 'offline';
  const stale = Math.max(since + staleMs, reachableSince === since ? since : reachableSince + settleMs);
  if (now < stale) return 'ok';
  return busy && now < stale + graceMs ? 'wait' : 'exit';
}

const secs = (ms) => `${Math.round(ms / 1000)}s`;

/**
 * Follow `client` (a SocketModeClient) and exit once it has been down too
 * long. Starts as connected, because the caller has just awaited app.start().
 * The timer is unref'd. Returns { timer, state } for tests and callers.
 */
export function watchSocket({
  client,
  busy = () => false,
  intervalMs = CHECK_MS,
  staleMs = STALE_MS,
  graceMs = GRACE_MS,
  settleMs = SETTLE_MS,
  reachable = async () => true,
  now = () => Date.now(),
  log = console,
  exit = (code) => process.exit(code),
  onReconnect = () => {},
  onUp = () => {},
}) {
  const state = { up: true, since: now(), reachableSince: now() };
  const stamp = () => new Date(now()).toISOString();

  client.on('connected', () => {
    const wasDown = !state.up;
    const downSince = state.since;
    if (wasDown) log.log?.(`[slack] ${stamp()} reconnected after ${secs(now() - downSince)} down`);
    state.up = true;
    state.since = now();
    if (wasDown) onReconnect(downSince);
  });
  for (const name of DOWN_EVENTS) {
    client.on(name, () => {
      if (!state.up) return;
      state.up = false;
      state.since = now();
      // Taken as reachable until a check says otherwise.
      state.reachableSince = state.since;
      log.log?.(`[slack] ${stamp()} socket ${name}, waiting for it to come back`);
    });
  }

  let waiting = false;
  let checking = false;
  let done = false;
  const check = async () => {
    if (state.up) onUp(now());
    else {
      const drop = state.since;
      const answers = await reachable();
      // It may have reconnected, or dropped again, during the check.
      if (state.up || state.since !== drop) return;
      if (!answers) {
        if (state.reachableSince !== null) log.log?.(`[slack] ${stamp()} no network; staying up until it returns`);
        state.reachableSince = null;
      } else if (state.reachableSince === null) {
        state.reachableSince = now();
        log.log?.(`[slack] ${stamp()} network is back; waiting for the socket`);
      }
    }
    const v = verdict({ ...state, now: now(), busy: busy(), staleMs, graceMs, settleMs });
    if (v === 'ok' || v === 'offline') { waiting = false; return; }
    if (v === 'wait') {
      if (!waiting) log.error?.(`[slack] ${stamp()} socket down ${secs(now() - state.since)}; a run is in flight, restarting once it ends`);
      waiting = true;
      return;
    }
    done = true;
    clearInterval(timer);
    log.error?.(`[slack] ${stamp()} socket down ${secs(now() - state.since)} and not coming back; exiting so launchd restarts the bridge`);
    exit(0);
  };
  const timer = setInterval(() => {
    if (checking || done) return;
    checking = true;
    check()
      .catch((err) => log.error?.(`[slack] ${stamp()} socket check failed: ${err.message}`))
      .finally(() => { checking = false; });
  }, intervalMs);
  timer.unref?.();
  return { timer, state };
}

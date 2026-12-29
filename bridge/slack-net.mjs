/**
 * Getting back to Slack soon after the internet returns.
 *
 * Slack's client retries ten times over about thirty minutes, and each wait is
 * twice the last. After a long outage that leaves a bridge asleep for up to
 * fifteen minutes with the network already back: on 2026-12-29 it had been up
 * for several minutes before either bridge tried again. So the waits are capped, and
 * a bridge that starts with no network waits for one before it calls Slack.
 */

/** Ordinary Slack calls: about the library's thirty minutes, never over 15 s between tries. */
export const WEB_RETRY = { retries: 120, factor: 1.96821, randomize: true, maxTimeout: 15_000 };

/**
 * Opening the socket: never gives up. The library treats a failure here as
 * final and rejects where nothing can catch it, which kills the bridge and the
 * runs in flight. The timeout stops one dead connection holding up the rest.
 */
export const SOCKET_CLIENT_OPTIONS = {
  retryConfig: { retries: 20, factor: 1.3, maxTimeout: 10_000, forever: true },
  timeout: 10_000,
};

const PROBE_URL = 'https://slack.com/api/api.test';

/** Does Slack answer at all? Any reply counts; only the network is being asked about. */
export async function slackReachable({ fetchFn = fetch, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetchFn(PROBE_URL, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/** Resolve once Slack answers. Says so once when it does not, and again when it does. */
export async function waitForSlack({
  reachable = slackReachable,
  intervalMs = 5000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  log = console,
} = {}) {
  const start = now();
  let waiting = false;
  while (!(await reachable())) {
    if (!waiting) log.log?.(`[slack] ${new Date(start).toISOString()} cannot reach Slack; waiting for the network`);
    waiting = true;
    await sleep(intervalMs);
  }
  if (waiting) log.log?.(`[slack] ${new Date(now()).toISOString()} network is back after ${Math.round((now() - start) / 1000)}s; connecting`);
}

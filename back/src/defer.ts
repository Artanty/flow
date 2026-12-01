import { waitUntil } from '@vercel/functions';

// noy wake-and-callback deferral: when the safe api-version check fails inside the
// 10s Vercel budget, fire-and-forget a wake-and-call to the always-on noy host —
// noy wakes safe@render (render strategy, up to ~3 min) and then POSTs back to
// flow's /dispatch-callback to re-run the dispatch with safe awake. Kept free of
// local imports: webhook.ts requires this module, the callback handler requires
// webhook.ts — a cycle here would break the CommonJS requires at boot.
// Warm-poll + send window. noy.twc1.net is Passenger-served VH: a COLD noy kills the
// first request at connection level in ~50ms (status 0, "waking" — NOT a timeout), so a
// single-shot send never registers. The failed probes themselves trigger the Passenger
// spawn, so: poll /healthz until it answers, then fire the real call once. Fast-fail
// probes are ~free, hence the generous window. Caller is on Vercel's 10s budget and
// fire-and-forgets us — the window must stay well inside it (~6s safe budget + dispatch
// overhead leave ~3-4s in the dispatch path; 8s only matters for the earlier stat-send
// fallback call. After that window we give up visibly in the log.)
const NOY_WARM_WINDOW_MS = 8_000;
const NOY_WARM_POLL_MS = 250;
// Passenger's wake trigger was validated live with browser-like headers (see wake.py
// BROWSER_HEADERS history) — mirror them instead of bare node-fetch defaults.
const NOY_BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
};


// shared fire-and-forget wake-and-call: wake `target`, then have noy POST `body`
// (JSON string) to `callback`. NOT awaited, response never read — noy holds the
// connection for the whole wake, flow only needs the request SENT. The window/AbortSignal
// drop the client side after the send; noy's handler keeps running regardless of the
// disconnected caller. Returns false when noy is not configured.
export function fireNoyWakeAndCall(what: string, target: string, callback: string, bodyJson: string): boolean {
  const noyUrl = process.env.NOY_URL;
  if (!noyUrl) {
    return false;
  }
  // waitUntil keeps the function alive past the response so the warm loop + send
  // actually complete (in the dispatch path the response lands ~immediately after
  // this call — without it Vercel would freeze us mid-warm-up).
  waitUntil((async () => {
    const deadline = Date.now() + NOY_WARM_WINDOW_MS;
    // warm noy first: cold Passenger fast-fails in ~50ms, the poll IS the wake trigger
    let warm = false;
    while (Date.now() < deadline) {
      try {
        const probe = await fetch(`${noyUrl}/healthz`, {
          headers: NOY_BROWSER_HEADERS,
          signal: AbortSignal.timeout(2_000),
        });
        if (probe.ok) {
          warm = true;
          break;
        }
      } catch {
        // fast-fail on cold noy — keep polling (this is the expected cold path)
      }
      await new Promise((resolve) => setTimeout(resolve, NOY_WARM_POLL_MS));
    }
    if (!warm) {
      console.error(`${what}: noy never warmed within ${NOY_WARM_WINDOW_MS}ms — wake-and-call NOT sent`);
      return;
    }
    const params = new URLSearchParams({ target, callback, body: bodyJson });
    try {
      await fetch(`${noyUrl}/wake-and-call?${params}`, {
        headers: NOY_BROWSER_HEADERS,
        // fire-and-forget: only the SEND must land; noy holds the wake far beyond this
        signal: AbortSignal.timeout(2_000),
      });
      console.log(`${what}: sent (noy warmed in ${NOY_WARM_WINDOW_MS - (deadline - Date.now())}ms)`);
    } catch (e: unknown) {
      const msg = (e as Error).name === 'TimeoutError'
        ? 'sent — noy holds the wake (client side dropped after the send window, expected)'
        : `FAILED to reach noy: ${(e as Error).message}`;
      console.log(`${what}: ${msg}`);
    }
  })().catch((e: unknown) => console.error(`${what}: wake loop crashed:`, (e as Error).message)));
  return true;
}

export function deferDispatchToNoy(props: {
  repo_name: string;
  namespace: string;
  git_tag: string;
  commit_message: string;
}): boolean {
  // FLOW_URL is the full public https URL; Vercel's VERCEL_URL lacks the scheme
  const flowUrl = process.env.FLOW_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined);
  const token = process.env.APP_TRIGGER_RUN_TOKEN;
  if (!flowUrl || !token || !process.env.SAFE_URL) {
    console.log('deferDispatchToNoy skipped: NOY_URL / FLOW_URL(VERCEL_URL) / APP_TRIGGER_RUN_TOKEN / SAFE_URL not fully configured');
    return false;
  }

  // the token rides INSIDE the callback body — noy's query string must stay
  // secret-free (the Apache/VH access log records URLs)
  const callbackBody = JSON.stringify({ token, ...props });
  return fireNoyWakeAndCall(
    'deferDispatchToNoy',
    process.env.SAFE_URL!,
    `${flowUrl}/dispatch-callback`,
    callbackBody
  );
}

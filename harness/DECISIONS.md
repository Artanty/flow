# DECISIONS — flow (live session log)

Plan → result, newest first. Distill old sessions into `harness/features/`
and `harness/core/` when this grows.

## 2026-11-27 (5) — stat telemetry noy fallback

- Live log: `FLOW_START stat send failed (ignored): timeout of 3000ms exceeded`
  (stat@render cold together with safe, same free tier) → run invisible in stat.
  runContext sends now fall back to `fireNoyWakeAndCall` (new shared helper in
  src/defer.ts; deferDispatchToNoy refactored onto it) on any direct-send
  failure: noy wakes stat and replays the payload to {STAT_URL}/add-event
  itself — no flow callback needed, /add-event has no auth. Caveat: replayed
  events may land out of order when several are deferred at once (stat groups
  by insert id). tsc + rerun tests green. NOT committed. Still pending from
  (3): NOY_URL + FLOW_URL not set in Vercel → deferral AND this fallback are
  both inert until configured; v0.1.45 was lost (redeliver after configuring).

## 2026-11-27 (4) — serf tag push self-deploy (blacklist lost from tag path)

- **Why**: owner pushed serf and a serf deploy run appeared in serf's own
  Actions tab. `pushMasterIgnoredRepos` (contains 'serf') had not gated the
  TAG path since the 2025-03 e0f9c31 rename — the check moved to the
  master-push branch only (deleted later in 5eaaeff), leaving the list
  exported-but-unused and every serf version tag dispatching serf's own
  deploy. Self-deploy loop risk, plus stray runs since March 2025.
- **Fix**: `handleTag` returns `200 "Repo <name> is blacklisted from tag
  deploys"` for `pushMasterIgnoredRepos` members BEFORE the namespace loop
  (no flow telemetry run created). Explicit `workflow_dispatch` triggers
  from the Actions UI stay unaffected (they bypass flow).
- **Status**: done; `tsc` clean, build + rerun test green. NOT committed —
  needs flow -d.

## 2026-11-27 (3) — noy wake-and-callback (cold-safe recovery)

- Owner picked the noy wake-and-callback option (thru rejected: synchronous —
  the caller's 10s ceiling still applies; http-gate: browser-side, wrong
  runtime). Implemented: noy `GET /wake-and-call` (wake → POST callback, body
  JSON, secrets in body not query), flow `src/defer.ts` fire-and-forget on
  version-check failure + `POST /dispatch-callback` (token in body,
  skipDefer) + fresh `deferred-resume` telemetry run; stat recovery pass
  clears FLOW_ERROR when a later FLOW_END lands (test case 6, 18/18 checks).
  Deferred requests respond 200 to GitHub (deploy resumes out-of-band).
  Env: NOY_URL, FLOW_URL. Deploy order: noy -d → stat -d → flow -d.
  NOT committed.

## 2026-11-27 (2) — harness v2 conversion

- Converted the project to the layered knowledge base (know harness-v2
  checklist, reference ../tabs): `core/` (architecture, env, gotchas),
  `features/` (webhook-dispatch, version-check, flow-telemetry, retrigger,
  stat-reporting), `incidents/` (the 26-11-27 Vercel 10s kill), INDEX, this
  log. Root `DECISIONS.md` deleted (content distilled). `AGENTS.md` added
  delegating to know rules. NOT committed (reorg commit pending owner).

## 2026-11-27 — Vercel 10s kill: budgets + FLOW telemetry

- Safe version-check loop made deadline-aware, total budget 6s (owner keeps
  the 10s default; dashboard raise rejected — free tier). Cold safe now fails
  closed visibly. Incident: `incidents/26-11-27_vercel-10s-kill-safe-cold-start.md`.
- flow telemetry added (`src/runContext.ts`): FLOW_START/END/ERROR per
  namespace → stat pre-action runs, flow-first timeline step, retrigger hidden
  for flow-only runs. stat side done in ../stat (deploy order: stat → flow).
  Verified: flow tsc + rerun tests; stat typechecks + 14 stubbed-pool checks.
  NOT committed.

## 2026-11-23/24 — version-aware dispatch (distilled)

- safe api-version gate before dispatch; fail-open rejected → fail-CLOSED;
  render-wake retry params duplicated from serf; dual-send sourcedName/
  projectId during the wire rename. See `features/version-check.md`.

## 2026-11-28 — noy wake fallback: warm-then-send (plan)

- Root cause (owner-observed + know timeweb-vh-request-timeouts): noy.twc1.net is
  Passenger-served VH — idle-killed process, cold requests FAIL FAST (~50ms, status 0).
  flow's single-shot fetch to noy (1.5s abort) dies on attempt 1 → wake-and-callback and
  stat-send replay never register. "Wakes only after a browser hits root" = the browser's
  request burst/retries hit the warming window; root path is not special (noy .htaccess
  rewrites every path into index.wsgi).
- Plan: fireNoyWakeAndCall → poll GET {noyOrigin}/healthz every ~250ms until warm (the
  probes trigger the Passenger spawn), then fire the wake-and-call once; Chrome UA headers
  on all noy calls; window 1.5s → ~8s (fast-fail probes are ~free). NOT committed.
- Optional layer 2: external keepalive ping to noy /healthz every ~5 min (UptimeRobot or
  serf cron) so noy never goes cold.

## 2026-11-28 (2) — noy warm-then-send implemented

- `src/defer.ts` fireNoyWakeAndCall rewritten: waitUntil (@vercel/functions, keeps the
  function alive past the response — without it the dispatch path freezes the loop right
  after deferDispatchToNoy) → poll GET {noy}/healthz every 250ms (browser UA headers,
  wake.py lesson) until warm → single wake-and-call send. Window 1.5s → 8s (cold probes
  fast-fail ~50ms so polling is nearly free). `npx tsc --noEmit` clean.
- Deploy prerequisites unchanged: NOY_URL + FLOW_URL must be set in Vercel, then flow -d.
  Optional keepalive ping to noy /healthz every ~5 min (UptimeRobot / serf cron) — owner's
  call. NOT committed.

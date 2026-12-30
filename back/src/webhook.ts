const { sendRuntimeErrorToStat } = require('./stat');
const { WebhookError, validateWebhookConfig, validateSignature, validateTagFormat, validateAndGetNamespaces } = require('./validation');
const { getOctokit } = require('./github');
const { getDispatchOctokit, DISPATCH_TARGET } = require('./dispatch-target');
const { createFlowRun } = require('./runContext');
const { deferDispatchToNoy } = require('./defer');
import type { Request, Response } from 'express';
import type { RuntimeEventPayload, TriggerWorkflowProps, WebhookBody } from './types';

// envs should be added via slave pero in code!
const APP_GIT_PAT = process.env.APP_GIT_PAT;
const WEBHOOK_SECRET = process.env.APP_WEBHOOK_SECRET;
const STAT_URL = process.env.STAT_URL;
const SAFE_URL = process.env.SAFE_URL;
const KEY_BACK_URL = process.env.KEY_BACK_URL;

export const pushMasterIgnoredRepos: string[] = [
  'githooklib',
  'githooklib-test',
  'bash',
  'snt',
  'host',
  'typlib',
  'http-request-action',
  'shell',
  'netlify',
  'free-chat',
  'room',
  'aparta',
  'frames',
  'laravel-angular-auth',
  'test_front_ang_utube',
  'alibi-react-ui-lib',
  'test_back_lara',
  'cell',
  'tval',
  'forgot',
  'papakarla',
  'folders',
  'doctrinizer',
  'lara_horizon',
  'tamashi',
  'gear',
  'php_oop',
  'grapesJS',
  'serf',
  '_dump',
];

export const ignoredNamespaces: Record<string, string[]> = {
  faq: ['web'],
};

export async function handleWebhook(req: Request, res: Response): Promise<void> {
  const body = req.body as WebhookBody;
  // Must not throw before signature validation: an unauthenticated
  // `POST /webhook` with `{}` would otherwise crash the whole process.
  const repo_name = body?.repository?.name ?? 'unknown';
  const eventType = req.headers['x-github-event'] as string;
  const commitMessage = body.head_commit?.message?.trim() || '';

  try {
    console.log('webhook req.body');
    console.log(req.body);

    validateWebhookConfig(WEBHOOK_SECRET);

    const payload = (req as Request & { rawBody?: string }).rawBody ?? '';
    const signature = req.headers['x-hub-signature-256'] as string | undefined;
    validateSignature(payload, signature, WEBHOOK_SECRET);

    if (eventType === 'push' && body.ref.startsWith('refs/tags/v')) {
      await handleTag(req, res, repo_name);
    } else {
      res.status(200).send('Event ignored');
    }
  } catch (error) {
    const webhookError = error instanceof WebhookError
      ? error
      : new WebhookError('Unexpected webhook error', 500, { originalError: (error as Error).message });

    console.error(`Webhook error: ${webhookError.message}`);

    const runtimeErrorPayload: RuntimeEventPayload = {
      repo_name,
      namespace: 'webhook',
      stage: 'WEBHOOK_VALIDATION',
      commit: commitMessage,
      tag: body?.ref?.startsWith('refs/tags/') ? body.ref.replace('refs/tags/', '') : undefined,
      data: {
        ...webhookError.details,
        eventType,
        repo_name,
      },
      error: webhookError.message,
    };
    sendRuntimeErrorToStat(runtimeErrorPayload);

    res.status(webhookError.statusCode).json({
      error: webhookError.message,
      ...webhookError.details,
    });
  }
}

export async function triggerWorkflow(data: TriggerWorkflowProps): Promise<void> {
  const {
    namespace,
    repo_name,
    commit_message,
    pat,
    safe_url,
    git_tag,
    key_back_url,
    run,
    skipDefer
  } = data;
  console.log('func triggerWorkflow');

  // v2 projects (PRJ_/HST_ env naming, safe@web-enforced) route to serf's deploy_v2.yml.
  // Retry/timeout duplicated from serf's safe request (http-request-action: retry 5,
  // retryWait 100, timeout 30000): render can sleep safe@back — the 30s per-attempt
  // budget rides out the cold start. Fail CLOSED (owner, 2026-11-24): with an unknown
  // api version we must NOT guess v1 — that could deploy an already-v2 project through
  // the v1 workflow. Any failure here throws onward to the outer catch → DEPLOY runtime
  // error to stat, no dispatch.
  const SAFE_VERSION_RETRIES = 5;
  const SAFE_VERSION_RETRY_WAIT_MS = 100;
  const SAFE_VERSION_ATTEMPT_TIMEOUT_MS = 30_000;
  // Total cap across all attempts: the raw worst case (5 x 30s) exceeds any function
  // maxDuration. Vercel killed the webhook at its DEFAULT 10s on 2026-11-26 (tag
  // v1.0.42) while attempt 1 was still riding out a safe@render cold start — dispatch
  // never ran. Owner keeps the 10s default (free tier), so the budget must fit INSIDE
  // it: ~1.5s prelude + 6s here + ~1s dispatch + short stat telemetry. A cold safe
  // (render wake 20–60s) now fails CLOSED *visibly* (FLOW_ERROR run in stat) instead
  // of being killed mid-flight.
  const SAFE_VERSION_TOTAL_BUDGET_MS = 6_000;
  const safeVersionDeadline = Date.now() + SAFE_VERSION_TOTAL_BUDGET_MS;
  const safeVersionStartedAt = Date.now();
  let safeAttemptsUsed = 0;
  let safeVersionResponse: globalThis.Response | null = null;
  let lastVersionError = 'no attempt made';
  for (let attempt = 1; attempt <= SAFE_VERSION_RETRIES; attempt++) {
    safeAttemptsUsed = attempt;
    const remainingMs = safeVersionDeadline - Date.now();
    if (remainingMs <= 0) {
      lastVersionError = `total budget of ${SAFE_VERSION_TOTAL_BUDGET_MS}ms exhausted`;
      break;
    }
    try {
      const r = await fetch(`${safe_url}/api/get-project-safe-api-version`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // DUAL-SEND during the wire transition (projectId -> sourcedName): the currently
        // deployed safe may still read the legacy field only; both sides ignore the extra.
        body: JSON.stringify({ sourcedName: `${repo_name}@github`, projectId: `${repo_name}@github`, namespace }),
        signal: AbortSignal.timeout(Math.min(SAFE_VERSION_ATTEMPT_TIMEOUT_MS, remainingMs)),
      });
      if (r.ok) {
        safeVersionResponse = r;
        break;
      }
      lastVersionError = `HTTP ${r.status}`;
    } catch (error) {
      lastVersionError = (error as Error).message;
    }
    if (attempt < SAFE_VERSION_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, SAFE_VERSION_RETRY_WAIT_MS));
    }
  }
  if (!safeVersionResponse) {
    // noy wake-and-callback: hand the cold start to the always-on noy host — it
    // wakes safe and POSTs /dispatch-callback to re-run this dispatch. When the
    // deferral is fired we finish green and report it via telemetry instead of
    // throwing (the deploy resumes out-of-band). Callback path (skipDefer) and
    // unconfigured NOY_URL keep the plain fail-closed throw.
    if (!skipDefer && deferDispatchToNoy({ repo_name, namespace, git_tag, commit_message })) {
      run?.note('deferred_to_noy', true);
      run?.note('deferred_reason', `safe cold (${lastVersionError})`);
      run?.sendEnd();
      return;
    }
    throw new Error(
      `safe api-version failed (${lastVersionError}) for ${repo_name}@${namespace}`,
    );
  }
  const versionAnswer = (await safeVersionResponse.json()) as { version?: string };
  const workflowId = versionAnswer.version === 'v2' ? 'deploy_v2.yml' : 'deploy.yml';
  console.log(`serf workflow: ${workflowId} (api ${versionAnswer.version ?? 'v1'})`);
  run?.step('safe-version');
  run?.note('safe_api_version', versionAnswer.version ?? 'v1');
  run?.note('safe_attempts', safeAttemptsUsed);
  run?.note('safe_ms', Date.now() - safeVersionStartedAt);

  try {
    // TEMP (2026-12-31, see dispatch-target.ts): dispatch to the serf2 mirror —
    // the main account's Actions minutes are exhausted until the cycle resets.
    await (await getDispatchOctokit()).actions.createWorkflowDispatch({
      owner: DISPATCH_TARGET.owner,
      repo: DISPATCH_TARGET.repo,
      workflow_id: workflowId,
      ref: 'master',
      inputs: {
        repo_name: repo_name,
        commit_message: commit_message,
        pat: pat!,
        safe_url: safe_url!,
        namespace: namespace,
        stat_url: STAT_URL!,
        git_tag: git_tag,
        key_back_url: key_back_url!
      },
    });
    console.log(`by: ${repo_name}@${namespace} | v${git_tag} | ${commit_message}`);
    run?.step('dispatch');
    run?.note('workflow_file', workflowId);
    run?.sendEnd();
  } catch (error) {
    const err = error as Error;
    console.log(err.message);
    if (run) {
      run.sendError(error);
    } else {
      const runtimeErrorPayload: RuntimeEventPayload = {
        repo_name: repo_name,
        namespace,
        stage: 'DEPLOY',
        commit: commit_message,
        tag: git_tag,
        data: { git_tag },
        error: error
      };
      await sendRuntimeErrorToStat(runtimeErrorPayload);
    }
    console.error(`Error triggering workflow for: ${repo_name}@${namespace}`, error);
  }
}

// Core tag-deploy logic shared by the webhook path and POST /trigger-latest:
// validates the tag, resolves prevTag, derives namespaces and dispatches serf.
// Returns the triggered namespaces. Throws WebhookError on validation failures.
export async function processTagDeploy(owner: string, repo_name: string, newTag: string, commitMessage: string): Promise<string[]> {
  console.log('func processTagDeploy');

  // Set when the per-namespace telemetry run is created; the catch below uses it
  // to flush FLOW_ERROR for failures that triggerWorkflow rethrows (version-check
  // throw). The dispatch catch inside triggerWorkflow sends its own error.
  let triggeredNamespaces: string[] = [];

  try {
    validateTagFormat(newTag);

    const { data: tags } = await (await getOctokit()).repos.listTags({
      owner: owner,
      repo: repo_name,
      per_page: 10
    });

    const isValidTag = (t: { name: string }) => {
      try { validateTagFormat(t.name); return true; }
      catch { return false; }
    };
    const prevTag = tags.find((t: { name: string }) => t.name !== newTag && isValidTag(t))?.name;

    const namespaces = validateAndGetNamespaces(newTag, prevTag);

    // tag blacklist: these repos must never self-deploy on a version tag — serf
    // deploying serf is a self-referential loop (the dispatch would re-tag and
    // re-trigger). Historically this gate existed on the tag path, was lost in
    // the 2025-03 e0f9c31 rename (it moved to the master-push branch only) and
    // resurfaced 2026-11-27 when a serf tag push dispatched serf's own deploy.
    if (pushMasterIgnoredRepos.includes(repo_name)) {
      throw new WebhookError(`Repo ${repo_name} is blacklisted from tag deploys`, 200);
    }

    triggeredNamespaces = namespaces.filter((namespace: string) => !(ignoredNamespaces[repo_name]?.includes(namespace)));

    // Namespaces dispatch CONCURRENTLY, each with its own safe-version budget.
    // Serially, a dual-bump tag on a cold safe spends 6s + 6s and Vercel's 10s
    // maxDuration kills the SECOND namespace mid-check — before its defer
    // branch, with its in-flight FLOW_START frozen (zero trace in stat; live
    // incident v1.0.34.1.0.44, 2026-12-04: web lost, back survived via noy).
    // Parallel keeps the invocation at ~1.5s prelude + 6s budget + ~1s dispatch
    // regardless of how many namespaces the tag bumped.
    const dispatches = await Promise.allSettled(
      triggeredNamespaces.map(async (namespace: string) => {
        // One telemetry run per namespace (stat runs are keyed by project+namespace).
        // Prelude tags cover milestones already passed before the namespace was known;
        // FLOW_START goes out here — the run is visible in stat BEFORE the GitHub
        // Action exists (no workflowRunId yet, stat renders it as a pre-action run).
        const run = createFlowRun({
          repo_name,
          namespace,
          tag: newTag.replace('v', ''),
          commit: commitMessage,
        });
        for (const preludeStep of [
          'webhook-received',
          'signature-verified',
          'tag-parsed',
          'prev-tag-resolved',
          'namespaces-resolved',
        ]) {
          run.step(preludeStep);
        }
        run.sendStart();

        try {
          await triggerWorkflow({
            namespace,
            repo_name,
            commit_message: commitMessage,
            pat: APP_GIT_PAT,
            safe_url: SAFE_URL,
            git_tag: newTag.replace('v', ''),
            key_back_url: KEY_BACK_URL,
            run,
          });
        } catch (error) {
          // fail-closed version-check throw: flush THIS run's FLOW_ERROR. The
          // sibling namespaces keep going — only an all-fail rethrows below.
          run.sendError(error);
          throw error;
        }
      }),
    );

    const failures = dispatches.filter(
      (d): d is PromiseRejectedResult => d.status === 'rejected',
    );
    if (failures.length > 0) {
      if (failures.length === triggeredNamespaces.length) {
        // every namespace failed hard — preserve the historical single-error path
        throw failures[0].reason;
      }
      console.error(
        `partial dispatch failure for ${repo_name}@${newTag}: ${failures.length}/${triggeredNamespaces.length} namespaces failed` +
        ` (${failures.map((f) => (f.reason as Error).message).join('; ')})`,
      );
    }
    return triggeredNamespaces;
  } catch (error) {
    const webhookError = error instanceof WebhookError
      ? error
      : new WebhookError('Tag processing error', 500, { tag: newTag });

    const runtimeErrorPayload: RuntimeEventPayload = {
      repo_name,
      namespace: 'tag',
      stage: 'TAG_VALIDATION',
      commit: commitMessage,
      tag: newTag,
      data: webhookError.details,
      error: webhookError.message,
    };
    sendRuntimeErrorToStat(runtimeErrorPayload);
    throw webhookError;
  }
}

async function handleTag(req: Request, res: Response, repo_name: string): Promise<void> {
  console.log('func handleTag');
  const body = req.body as WebhookBody;
  const headCommitMessage = req.body.head_commit.message;
  console.log(req.body)
  const newTag = body.ref.replace('refs/tags/', '');

  try {
    const namespaces = await processTagDeploy(body.repository.owner.login, repo_name, newTag, headCommitMessage);
    res.status(200).send(`Workflows triggered for: ${namespaces.join(', ')}`);
  } catch (error) {
    const webhookError = error instanceof WebhookError
      ? error
      : new WebhookError('Tag processing error', 500, { tag: newTag });
    res.status(webhookError.statusCode).json({ error: webhookError.message, ...webhookError.details });
  }
}

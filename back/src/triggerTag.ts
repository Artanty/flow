const { sendRuntimeErrorToStat } = require('./stat');
const { sendStatEvent } = require('./runContext');
const { getOctokit } = require('./github');
const { WebhookError, assertTriggerToken, validateTagFormat } = require('./validation');
const { processTagDeploy } = require('./webhook');
import type { Request, Response } from 'express';
import type { RuntimeEventPayload, StatPayload, TriggerTagBody } from './types';

const OWNER = 'Artanty';

// POST /trigger-latest — re-runs the FLOW stage (tag validation, namespace
// derivation, serf dispatch) for a repo's latest version tag: the part that
// lives BEFORE the GitHub Action, which /retrigger can't redo. No webhook
// redelivery and no new tag push needed. Requires
// `Authorization: Bearer <APP_TRIGGER_RUN_TOKEN>`.
export async function handleTriggerTag(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as TriggerTagBody;
  const repo_name = typeof body.repo === 'string' ? body.repo : 'unknown';

  try {
    assertTriggerToken(req.headers.authorization, process.env.APP_TRIGGER_RUN_TOKEN);

    if (typeof body.repo !== 'string' || !/^[A-Za-z0-9._-]+$/.test(body.repo)) {
      throw new WebhookError('Invalid repo format', 400, { repo: body.repo, expectedFormat: 'repo name, e.g. chat' });
    }
    if (body.tag !== undefined) {
      validateTagFormat(body.tag);
    }

    const octokit = await getOctokit();

    // latest valid vN.N.N.N.N.N tag of the repo (or the explicitly requested one)
    const { data: tags } = await octokit.repos.listTags({ owner: OWNER, repo: repo_name, per_page: 10 });
    const isValidTag = (t: { name: string }) => {
      try { validateTagFormat(t.name); return true; }
      catch { return false; }
    };
    const tagEntry = body.tag !== undefined
      ? tags.find((t: { name: string }) => t.name === body.tag)
      : tags.find((t: { name: string }) => isValidTag(t));
    if (!tagEntry) {
      throw new WebhookError('Tag not found among the latest tags of the repo', 404, { repo: repo_name, tag: body.tag ?? null });
    }

    // the tagged commit's message becomes serf's commit_message input (the
    // webhook path takes it from head_commit)
    const { data: commit } = await octokit.repos.getCommit({ owner: OWNER, repo: repo_name, ref: tagEntry.commit.sha });
    const commitMessage = (commit.commit.message ?? '').trim();

    const namespaces = await processTagDeploy(OWNER, repo_name, tagEntry.name, commitMessage);

    // stat run-level marker (not a workflow stage): badges the tag's card
    // "flow retriggered". No workflowRunId — the fresh serf run id doesn't
    // exist yet; stat attaches the marker by its tag. waitUntil + noy fallback
    // keeps the send alive past res.json() on Vercel.
    for (const namespace of namespaces) {
      sendStatEvent('FLOW_RETRIGGER', {
        projectId: `${repo_name}@github`,
        namespace,
        stage: 'FLOW_RETRIGGER',
        eventData: JSON.stringify({ repo: repo_name, tag: tagEntry.name.replace(/^v/, '') }),
        commitMessage,
      } as StatPayload);
    }

    console.log(`TRIGGER-LATEST ok: ${repo_name} @ ${tagEntry.name} -> [${namespaces.join(', ')}]`);
    res.status(200).json({ repo: repo_name, tag: tagEntry.name, namespaces });
  } catch (error) {
    const webhookError = error instanceof WebhookError
      ? error
      : new WebhookError('GitHub API error', 502, { originalError: (error as Error).message });

    console.error(`TRIGGER-LATEST error for ${repo_name}: ${webhookError.message}`, webhookError.details);

    const runtimeErrorPayload: RuntimeEventPayload = {
      repo_name,
      namespace: 'trigger-latest',
      stage: 'TRIGGER_TAG',
      commit: '',
      tag: typeof body?.tag === 'string' ? body.tag : undefined,
      data: { ...webhookError.details },
      error: webhookError.message,
    };
    sendRuntimeErrorToStat(runtimeErrorPayload);

    res.status(webhookError.statusCode).json({ error: webhookError.message, ...webhookError.details });
  }
}

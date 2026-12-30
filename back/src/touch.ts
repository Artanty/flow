import type { Request, Response } from 'express';
import { getDispatchOctokit, DISPATCH_TARGET } from './dispatch-target';
import { WebhookError, assertTriggerToken } from './validation';

// POST /touch — repeat-job repo touch (safe's jobs -> tik -> here). Dispatches
// serf's touch_v1.yml against the slave repo: the action bumps public/version.json
// and pushes; hostings that deploy from the repo (f.e. Appwrite Sites) pick the
// commit up and redeploy. Requires `Authorization: Bearer <APP_TRIGGER_RUN_TOKEN>`
// (same token as /retrigger and /trigger-latest).
export async function handleTouch(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as {
    project?: string;
    repoName?: string;
    namespace?: string;
    commitMessage?: string;
  };

  try {
    assertTriggerToken(req.headers.authorization, process.env.APP_TRIGGER_RUN_TOKEN);

    const repoName = body.repoName;
    if (typeof repoName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(repoName)) {
      throw new WebhookError('Invalid repoName format', 400, { repoName, expectedFormat: 'repo name, e.g. false-messenger' });
    }
    const namespace = typeof body.namespace === 'string' && body.namespace ? body.namespace : 'web';

    const octokit = await getDispatchOctokit();
    await octokit.actions.createWorkflowDispatch({
      owner: DISPATCH_TARGET.owner,
      repo: DISPATCH_TARGET.repo,
      workflow_id: 'touch_v1.yml',
      ref: 'master',
      inputs: {
        repo_name: repoName,
        namespace,
        safe_url: process.env.SAFE_URL ?? '',
        key_back_url: process.env.KEY_BACK_URL ?? '',
        commit_message: body.commitMessage ?? `keepalive touch: ${repoName}`,
        pat: process.env.APP_GIT_PAT ?? '',
      },
    });

    console.log(`TOUCH ok: ${repoName}@${namespace} (requested by ${body.project ?? 'unknown'})`);
    res.status(200).json({
      success: true,
      repo: repoName,
      namespace,
      workflow: 'touch_v1.yml',
    });
  } catch (error) {
    const webhookError = error instanceof WebhookError
      ? error
      : new WebhookError('GitHub API error', 502, { originalError: (error as Error).message });
    console.error(`TOUCH error for ${body.repoName ?? 'unknown'}: ${webhookError.message}`, webhookError.details);
    res.status(webhookError.statusCode).json({ error: webhookError.message, ...webhookError.details });
  }
}

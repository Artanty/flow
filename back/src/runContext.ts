import axios from 'axios';
import { waitUntil } from '@vercel/functions';
import { fireNoyWakeAndCall } from './defer';
import type { StatPayload, FlowRun } from './types';

// Serf-style run telemetry (deploy_v2.yml MASTER_START/END/ERROR mechanics), ported
// to flow: a run-scoped context accumulates step tags + fork data through the
// webhook handling; FLOW_START goes out as soon as the namespace is known (the run
// becomes visible in stat BEFORE the GitHub Action starts), FLOW_END/FLOW_ERROR
// carry the full picture. Sends are fire-and-forget with a short timeout —
// telemetry must never eat into the 10s Vercel budget nor fail the deploy.
const STAT_SEND_TIMEOUT_MS = 3_000;

// Shared fire-and-forget stat sender wrapped in Vercel waitUntil so returning
// res.status(200).json(...) does NOT freeze the lambda mid-request (found live:
// bare axios.post in /retrigger and /trigger-latest died before reaching stat,
// dropping RETRIGGER and FLOW_RETRIGGER markers). Falls back to noy wake-and-call
// when stat@render is cold.
export function sendStatEvent(label: string, payload: StatPayload, onOk?: () => void): void {
  const statUrl = process.env.STAT_URL;
  if (!statUrl) return;
  waitUntil(
    axios
      .post(`${statUrl}/add-event`, payload, { timeout: STAT_SEND_TIMEOUT_MS })
      .then(() => {
        if (onOk) onOk();
        else console.log(`${label} -> @stat: ${payload.projectId}/${payload.namespace} (${payload.stage})`);
      })
      .catch((e: unknown) => {
        console.error(`${label} stat send failed:`, (e as Error).message);
        const sentViaNoy = fireNoyWakeAndCall(`${label} viaNoy`, statUrl, `${statUrl}/add-event`, JSON.stringify(payload));
        if (!sentViaNoy) {
          console.error(`${label} noy fallback skipped (NOY_URL not configured) — event lost`);
        }
      }),
  );
}

export function createFlowRun(props: {
  repo_name: string;
  namespace: string;
  tag: string;
  commit: string;
}): FlowRun {
  const { repo_name, namespace, tag, commit } = props;

  const run: FlowRun = {
    steps: [],
    data: {},

    step(name: string): void {
      run.steps.push(name);
    },

    note(key: string, value: unknown): void {
      run.data[key] = value;
    },

    sendStart(): void {
      send('FLOW_START', false);
    },
    sendEnd(): void {
      send('FLOW_END', false);
    },
    sendError(error: unknown): void {
      send('FLOW_ERROR', true, error);
    },
  };

  // Mirrors serf: telemetry failures only warn (curl ::warning / console here).
  function send(stage: string, isError: boolean, error?: unknown): void {
    const payload: StatPayload = {
      projectId: `${repo_name}@github`,
      namespace,
      stage,
      commitMessage: commit,
      eventData: JSON.stringify({
        tag,
        commit,
        ...run.data,
        ...(error !== undefined ? { error: error instanceof Error ? error.message : error } : {}),
      }),
      steps: run.steps,
      isError,
    };
    sendStatEvent(`FLOW ${stage}`, payload, () => {
      console.log(`FLOW ${stage} -> @stat: ${repo_name}@${namespace} | v${tag} | steps: ${run.steps.join(',') || '-'}`);
    });
  }

  return run;
}

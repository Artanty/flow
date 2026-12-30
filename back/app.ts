const dotenv = require('dotenv');
const path = require('path');
dotenv.config({ path: path.join(process.cwd(), '.env') });

const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { handleWebhook } = require('./src/webhook');
const { handleRetrigger } = require('./src/rerun');
const { handleTriggerTag } = require('./src/triggerTag');
const { handleDispatchCallback } = require('./src/callback');
const { handleTouch } = require('./src/touch');
const {
  sendRuntimeEventToStat,
  startStatInterval,
} = require('./src/stat');
import type { UpdateResponse } from './src/types';
import type { Request, Response } from 'express';


const app = express();
app.use(cors());
app.use(bodyParser.json({
  verify: (req: Request, _res: Response, buf: Buffer) => {
    (req as Request & { rawBody?: string }).rawBody = buf.toString();
  }
}));

const PORT = process.env.PORT || 3000;

app.post('/webhook', handleWebhook);

// Re-runs the latest `Deploy <project> | v...` run of Artanty/serf/deploy.yml.
// Requires `Authorization: Bearer <APP_TRIGGER_RUN_TOKEN>`.
app.post('/retrigger', handleRetrigger);

// Re-runs the FLOW stage (tag processing + serf dispatch) for a repo's latest
// version tag — the part before the GitHub Action. Body: {"repo":"chat"}.
// Requires `Authorization: Bearer <APP_TRIGGER_RUN_TOKEN>`.
app.post('/trigger-latest', handleTriggerTag);

// noy wake-and-callback landing: replays a dispatch deferred because safe@render
// was cold (token travels in the body, set by src/defer.ts).
app.post('/dispatch-callback', handleDispatchCallback);

// Repeat-job repo touch (safe's jobs -> tik -> here): dispatches serf's
// touch_v1.yml — version.json bump + push; repo-connected hostings redeploy.
// Requires `Authorization: Bearer <APP_TRIGGER_RUN_TOKEN>`.
app.post('/touch', handleTouch);

app.get('/get-updates', async (req: Request, res: Response) => {
  const { stat } = req.query;

  let sendToStatResult = false;

  if (stat === 'true') {
      sendToStatResult = await sendRuntimeEventToStat();
  }

  const response: UpdateResponse = {
      domain: process.env.VERCEL_URL,
      version: process.env.TAG_VERSION,
      commit_id: process.env.COMMIT_ID,
      commit_message: process.env.COMMIT,
      project_id: process.env.PROJECT_ID,
      slave_acc: process.env.SLAVE_ACC,
      slave_repo: process.env.SLAVE_REPO,
      namespace: process.env.NAMESPACE,
      envs: {
          PROJECT_ID: !!process.env.PROJECT_ID,
          SLAVE_REPO: !!process.env.SLAVE_REPO,
          NAMESPACE: !!process.env.NAMESPACE,
          COMMIT: !!process.env.COMMIT,
          STAT_URL: !!process.env.STAT_URL,
          TAG_VERSION: !!process.env.TAG_VERSION,
          PORT: !!process.env.PORT,
          KEY_BACK_URL: !!process.env.KEY_BACK_URL,
          SAFE_URL: !!process.env.SAFE_URL,
          SURGE_DOMAIN: !!process.env.SURGE_DOMAIN,
          SURGE_TOKEN: !!process.env.SURGE_TOKEN,
      },
  };

  if (sendToStatResult) {
      response.is_sent_to_stat = sendToStatResult;
  }

  res.json(response);
});

app.listen(PORT, async () => {
  console.log('Server running on port ' + PORT);
  startStatInterval();
});

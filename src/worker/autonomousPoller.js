/**
 * Autonomous Playwright Worker Poller
 *
 * Polls the FlowTrace Control Plane work claim API (POST /api/v1/internal/work/claim)
 * and executes claimed runs headlessly with automated heartbeats, SpecRunner Playwright execution,
 * and telemetry callbacks.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SpecRunner = require('../run/specRunner');
const ReportGenerator = require('../reporting/reportGenerator');
const S3Helper = require('../utils/s3Helper');
const logger = require('../services/logger');
const { loadRuntimeConfig, getMaskedConfigSummary } = require('../config/runtimeConfig');
const { CallbackClient } = require('../platform/callbackClient');
const { CallbackJournal } = require('../platform/callbackJournal');

const config = loadRuntimeConfig();
const CONTROL_PLANE_URL = config.controlPlaneUrl;
const WORKER_NODE_ID = config.workerNodeId;
const WORKER_API_KEY = config.workerApiKey;
const POLL_INTERVAL_ACTIVE_MS = config.pollIntervalActiveMs;
const POLL_INTERVAL_IDLE_MS = config.pollIntervalIdleMs;

let running = false;
let shouldStop = false;
let activeRunPromise = null;

async function claimWork() {
  const url = `${CONTROL_PLANE_URL}/api/v1/internal/work/claim`;
  const headers = {
    'content-type': 'application/json',
  };

  if (WORKER_API_KEY) {
    headers['authorization'] = `Bearer ${WORKER_API_KEY}`;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      workerNodeId: WORKER_NODE_ID,
      supportedEngines: ['playwright'],
      maxConcurrent: 1,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 403) {
      throw new Error(`Worker API key lacks 'internal:claim' scope. Please configure a valid worker cluster API key with internal:claim scope. (Details: ${text})`);
    }
    throw new Error(`Work claim failed (HTTP ${res.status}): ${text}`);
  }

  return res.json();
}

async function executeRun(claimData) {
  const { run } = claimData;
  if (!run || !run.runId) return;

  const runId = run.runId;
  const executionToken = run.executionToken;
  const callbackUrl = `${CONTROL_PLANE_URL}/api/v1/internal/runs`;

  const callbackClient = new CallbackClient(
    {
      runId,
      callbackUrl,
      callbackToken: executionToken,
    },
    (msg) => console.log(`[${runId}] ${msg}`),
  );

  const runner = new SpecRunner(runId);

  // Authoritative dynamic lease tracking from database with independent deadline timer
  const LEASE_SAFETY_BUFFER_MS = 15_000;
  let safetyDeadlineTimer = null;

  function rescheduleSafetyDeadline(leaseExpiresAtIso) {
    if (safetyDeadlineTimer) {
      clearTimeout(safetyDeadlineTimer);
      safetyDeadlineTimer = null;
    }
    const targetMs = new Date(leaseExpiresAtIso).getTime() - LEASE_SAFETY_BUFFER_MS;
    const delayMs = Math.max(0, targetMs - Date.now());
    safetyDeadlineTimer = setTimeout(async () => {
      console.warn(`[${runId}] Independent lease safety deadline reached without renewed lease. Aborting runner locally to eliminate split-brain...`);
      try {
        await runner.close();
      } catch {}
    }, delayMs);
  }

  // Initialize deadline from claimed run lease
  if (run.leaseExpiresAt) {
    rescheduleSafetyDeadline(run.leaseExpiresAt);
  } else {
    rescheduleSafetyDeadline(new Date(Date.now() + 60_000).toISOString());
  }

  // Sequential heartbeat loop (prevents overlapping async requests)
  let heartbeatActive = true;
  async function runSequentialHeartbeats() {
    while (heartbeatActive) {
      await new Promise((r) => setTimeout(r, 10_000));
      if (!heartbeatActive) break;

      try {
        const ok = await callbackClient.postHeartbeat({
          workerNodeId: WORKER_NODE_ID,
          attemptCount: run.attemptCount,
        });
        if (ok && callbackClient.lastLeaseExpiresAt) {
          rescheduleSafetyDeadline(callbackClient.lastLeaseExpiresAt);
        } else if (callbackClient.cancelled || callbackClient.lastStatus === 409) {
          console.warn(`[${runId}] Heartbeat returned 409 (Fencing conflict or Run Cancelled). Aborting runner immediately...`);
          try {
            await runner.close();
          } catch {}
          break;
        }
      } catch (err) {
        console.error(`[${runId}] Heartbeat error: ${err.message}`);
      }
    }
  }

  runSequentialHeartbeats();

  const startTime = Date.now();
  const reportRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-worker-report-'));
  const screenshotDir = path.join(reportRootDir, String(runId));

  try {
    if (!run.executionRequest) {
      throw new Error('Claimed run is missing authoritative ExecutionRequest from Control Plane compiler');
    }

    const executionRequest = run.executionRequest;
    const steps = executionRequest.steps || [];
    console.log(`[${runId}] Executing ${steps.length} steps via SpecRunner against ${run.baseUrl || 'configured target'}...`);

    // Wire live events to callbacks with fencing rejection abortion
    runner.on('step-end', async (stepResult) => {
      try {
        const ok = await callbackClient.postStep(stepResult);
        if (!ok && (callbackClient.cancelled || callbackClient.lastStatus === 409)) {
          console.warn(`[${runId}] Step callback returned 409 (Fencing conflict / Cancelled). Aborting runner...`);
          await runner.close();
        }
      } catch (err) {
        console.warn(`[${runId}] Failed to post step callback:`, err.message);
      }
    });

    runner.on('heal', async (healData) => {
      try {
        const ok = await callbackClient.postHeal(healData);
        if (!ok && (callbackClient.cancelled || callbackClient.lastStatus === 409)) {
          console.warn(`[${runId}] Heal callback returned 409 (Fencing conflict / Cancelled). Aborting runner...`);
          await runner.close();
        }
      } catch (err) {
        console.warn(`[${runId}] Failed to post heal callback:`, err.message);
      }
    });

    const replayResult = await runner.replay(steps, {
      headless: true,
      screenshotDir,
      aiRecovery: process.env.AI_RECOVERY_ENABLED !== 'false',
      knownErrorTypes: executionRequest.knownErrorTypes,
      parameters: executionRequest.parameters,
    });

    await runner.close();

    const totalDuration = Date.now() - startTime;

    if (replayResult.cancelled || callbackClient.cancelled || callbackClient.lastStatus === 409) {
      console.log(`[${runId}] Run was cancelled or fenced mid-flight. Halting callback finalization.`);
      return;
    }

    if (replayResult.outputs && Object.keys(replayResult.outputs).length > 0) {
      await callbackClient.postOutputs(replayResult.outputs);
    }

    // Generate consolidated PDF report (embedding step screenshots) and upload to Control Plane
    try {
      const prevLocalStorage = process.env.USE_LOCAL_STORAGE;
      process.env.USE_LOCAL_STORAGE = 'true';
      let pdfPath;
      try {
        const scriptCode = executionRequest.scriptCode || run.recordingId || 'FLOWTRACE';
        const gen = new ReportGenerator(runId, runId, scriptCode, reportRootDir);
        await gen.createReportDirectory();
        const pdfOut = await gen.generatePDFReport({
          executionId: runId,
          runId,
          scriptId: run.recordingId || runId,
          scriptCode,
          scriptName: executionRequest.scriptName || executionRequest.name || 'FlowTrace Run',
          status: replayResult.success ? 'PASSED' : 'FAILED',
          startTime: new Date(startTime).toISOString(),
          endTime: new Date().toISOString(),
          duration: totalDuration,
          environmentName: executionRequest.environmentName || undefined,
          environmentUrl: run.baseUrl || undefined,
          outputs: replayResult.outputs || undefined,
          healCount: replayResult.healCount || 0,
          userName: WORKER_NODE_ID,
          results: replayResult.results || [],
        });
        pdfPath = typeof pdfOut === 'string' ? pdfOut : pdfOut?.pdfPath;
      } finally {
        if (prevLocalStorage === undefined) delete process.env.USE_LOCAL_STORAGE;
        else process.env.USE_LOCAL_STORAGE = prevLocalStorage;
      }

      if (pdfPath && fs.existsSync(pdfPath)) {
        const pdfBytes = fs.readFileSync(pdfPath);
        if (config.pdfUploadTarget === 'control-plane' || config.pdfUploadTarget === 'both') {
          const form = new FormData();
          form.append('kind', 'report');
          form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), path.basename(pdfPath));
          const uploadRes = await fetch(`${CONTROL_PLANE_URL}/api/v1/runs/${runId}/artifacts`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${executionToken}`,
            },
            body: form,
          });
          if (uploadRes.ok) {
            logger.info('PDF report uploaded to Control Plane', { runId, bytes: pdfBytes.byteLength });
          } else {
            const errText = await uploadRes.text().catch(() => '');
            logger.warn('PDF report upload returned non-OK status', {
              runId,
              status: uploadRes.status,
              detail: errText.slice(0, 300),
            });
          }
        }

        if (config.pdfUploadTarget === 's3' || config.pdfUploadTarget === 'both') {
          try {
            const s3 = new S3Helper();
            const s3Key = `${runId}/${path.basename(pdfPath)}`;
            const s3Res = await s3.uploadFile(pdfPath, s3Key);
            logger.info('PDF report archived to S3', { runId, s3Key, url: s3Res.url });
          } catch (s3Err) {
            logger.warn('S3 PDF archival failed', { runId, error: s3Err.message });
          }
        }
      }
    } catch (pdfErr) {
      console.warn(`[${runId}] PDF report generation/upload failed: ${pdfErr.message}`);
    }

    await callbackClient.postComplete(
      {
        runId,
        status: replayResult.success ? 'PASSED' : 'FAILED',
        durationMs: totalDuration,
        healed: (replayResult.healCount || 0) > 0,
        healCount: replayResult.healCount || 0,
        errorMessage: replayResult.error || undefined,
      },
      { attemptCount: run.attemptCount || 1 }
    );

    console.log(`[${runId}] Completed (success: ${replayResult.success}) in ${totalDuration}ms`);
  } catch (err) {
    console.error(`[${runId}] Execution failed: ${err.message}`);
    await callbackClient.postError(
      {
        runId,
        error: err.message,
        errorType: 'RUNNER_CRASH',
      },
      { attemptCount: run.attemptCount || 1 }
    );

    await callbackClient.postComplete(
      {
        runId,
        status: 'FAILED',
        durationMs: Date.now() - startTime,
        errorMessage: err.message,
      },
      { attemptCount: run.attemptCount || 1 }
    );
  } finally {
    heartbeatActive = false;
    if (safetyDeadlineTimer) {
      clearTimeout(safetyDeadlineTimer);
      safetyDeadlineTimer = null;
    }
    try {
      fs.rmSync(reportRootDir, { recursive: true, force: true });
    } catch {}
  }
}

async function verifyWorkerCredentials() {
  if (!WORKER_API_KEY) {
    console.warn('[worker] Notice: No FLOWTRACE_WORKER_API_KEY configured. Running in development loopback mode.');
    return;
  }
  const maskedKey = `${WORKER_API_KEY.slice(0, 10)}...`;
  console.log(`[worker] Worker credential active (${maskedKey}). Enforcing required scope: 'internal:claim'.`);
}

async function startWorkerLoop() {
  if (running) return;
  running = true;
  logger.info('FlowTrace Autonomous Worker started', getMaskedConfigSummary(config));
  await verifyWorkerCredentials();

  while (!shouldStop) {
    let claimed = false;
    try {
      // Flush any pending durable journaled outbox entries
      await CallbackJournal.flushAll((msg) => logger.info(msg));

      const claimResult = await claimWork();
      if (claimResult && claimResult.claimed && claimResult.run) {
        claimed = true;
        activeRunPromise = executeRun(claimResult);
        await activeRunPromise;
        activeRunPromise = null;
      }
    } catch (err) {
      console.error(`[worker] Polling cycle error: ${err.message}`);
    }

    const waitMs = claimed ? POLL_INTERVAL_ACTIVE_MS : POLL_INTERVAL_IDLE_MS;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  running = false;
  console.log('[worker] Autonomous Worker stopped.');
}

function stopWorker() {
  shouldStop = true;
}

async function gracefulShutdown(signal) {
  if (shouldStop) return;
  shouldStop = true;
  logger.info('Worker shutting down — draining active run', { signal });
  if (activeRunPromise) {
    await Promise.race([
      activeRunPromise.catch(() => {}),
      new Promise((r) => setTimeout(r, 30_000)),
    ]);
  }
  await CallbackJournal.flushAll((msg) => logger.info(msg)).catch(() => {});
  process.exit(0);
}

if (require.main === module) {
  startWorkerLoop().catch((err) => {
    logger.error('Worker fatal error', { error: err.message });
    process.exit(1);
  });

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

module.exports = { startWorkerLoop, stopWorker, claimWork, executeRun, verifyWorkerCredentials };

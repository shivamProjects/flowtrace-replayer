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
const {
  publishReportArtifacts,
  flushPublicationSpool,
  pruneExpiredDevArtifacts,
  writeAttemptMarker,
  getDefaultSpoolDir,
  getDefaultWorkerReportsDir,
  getTotalRecoveryBytes,
} = require('../reporting/reportEvidence');

const WORKER_REPORTS_BASE_DIR = getDefaultWorkerReportsDir();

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
      workerNodeId: WORKER_NODE_ID,
    },
    (msg) => console.log(`[${runId}] ${msg}`),
  );

  const runner = new SpecRunner(runId);

  // Authoritative dynamic lease tracking from database with independent deadline timer
  const LEASE_SAFETY_BUFFER_MS = 15_000;
  let safetyDeadlineTimer = null;
  let leaseFenced = false;

  function rescheduleSafetyDeadline(leaseExpiresAtIso) {
    if (safetyDeadlineTimer) {
      clearTimeout(safetyDeadlineTimer);
      safetyDeadlineTimer = null;
    }
    const targetMs = new Date(leaseExpiresAtIso).getTime() - LEASE_SAFETY_BUFFER_MS;
    const delayMs = Math.max(0, targetMs - Date.now());
    safetyDeadlineTimer = setTimeout(async () => {
      leaseFenced = true;
      console.warn(`[${runId}] Independent lease safety deadline reached without renewed lease. Fenced & aborting runner locally to eliminate split-brain...`);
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
  fs.mkdirSync(WORKER_REPORTS_BASE_DIR, { recursive: true });
  const reportRootDir = fs.mkdtempSync(path.join(WORKER_REPORTS_BASE_DIR, 'ft-worker-report-'));
  writeAttemptMarker(reportRootDir, {
    runId,
    attemptId: run.attemptCount || 1,
    orgId: run.organizationId || run.orgId || '',
  });
  const screenshotDir = path.join(reportRootDir, String(runId));

  const isAttemptFenced = () => Boolean(leaseFenced || callbackClient.fenced);
  const orgId = run.organizationId || run.orgId || 'default';

  async function generateAndPublishTerminalReports(terminalResult) {
    if (isAttemptFenced()) {
      logger.warn('Skipping report publication because attempt is fenced/superseded', { runId });
      if (config.artifactPolicy.cleanupAfterPublication && fs.existsSync(reportRootDir)) {
        fs.rmSync(reportRootDir, { recursive: true, force: true });
      }
      return { fenced: true, cleanedUp: false };
    }

    const {
      status,
      executionRequest = {},
      plannedSteps = [],
      results = [],
      outputs = undefined,
      healCount = 0,
      errorMessage = undefined,
      durationMs,
      endTimeIso,
    } = terminalResult;

    const scriptCode = executionRequest.scriptCode || run.recordingId || 'FLOWTRACE';
    const gen = new ReportGenerator(runId, runId, scriptCode, reportRootDir);
    await gen.createReportDirectory();
    const reportOut = await gen.generateExecutionReports({
      executionId: runId,
      runId,
      scriptId: run.recordingId || runId,
      scriptCode,
      scriptName: executionRequest.scriptName || executionRequest.name || 'FlowTrace Run',
      status,
      startTime: new Date(startTime).toISOString(),
      endTime: endTimeIso,
      duration: durationMs,
      attempt: run.attemptCount || 1,
      recordingVersion: executionRequest.recordingVersion || run.recordingVersion || undefined,
      environmentName: executionRequest.environmentName || undefined,
      environmentUrl: run.baseUrl || undefined,
      triggerType: executionRequest.triggerType || run.triggerType || undefined,
      triggeredBy: executionRequest.triggeredBy || run.triggeredBy || undefined,
      workerNodeId: WORKER_NODE_ID,
      parameters: executionRequest.parameters || undefined,
      outputs,
      healCount,
      errorMessage,
      plannedSteps,
      results,
    });

    const pdfPath = reportOut?.pdf?.pdfPath || reportOut?.pdfPath;
    const jsonPath = reportOut?.json?.jsonPath || reportOut?.jsonPath;

    if (pdfPath && fs.existsSync(pdfPath) && jsonPath && fs.existsSync(jsonPath)) {
      const outcome = await publishReportArtifacts({
        pdfPath,
        jsonPath,
        runId,
        attemptId: run.attemptCount || 1,
        orgId,
        executionToken,
        workerApiKey: WORKER_API_KEY,
        controlPlaneUrl: CONTROL_PLANE_URL,
        uploadTarget: config.pdfUploadTarget,
        artifactPolicy: config.artifactPolicy,
        cleanupDir: reportRootDir,
        allowedCleanupRoots: [WORKER_REPORTS_BASE_DIR],
        spoolDir: getDefaultSpoolDir(),
        requireBothReports: true,
        isFenced: isAttemptFenced(),
        checkFenced: isAttemptFenced,
      });
      logger.info('Report publication lifecycle completed', {
        runId,
        status,
        retentionMode: outcome.retentionMode,
        cleanedUp: outcome.cleanedUp,
        spooled: outcome.spooled,
        spoolQuotaExceeded: outcome.spoolQuotaExceeded || false,
      });
      return outcome;
    }
    return { cleanedUp: false };
  }

  let capturedExecutionRequest = null;
  let capturedSteps = [];

  try {
    if (!run.executionRequest) {
      throw new Error('Claimed run is missing authoritative ExecutionRequest from Control Plane compiler');
    }

    const executionRequest = run.executionRequest;
    capturedExecutionRequest = executionRequest;
    const steps = executionRequest.steps || [];
    capturedSteps = steps;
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

    const finishedAtMs = Date.now();
    const totalDuration = finishedAtMs - startTime;
    const endTimeIso = new Date(finishedAtMs).toISOString();

    if (isAttemptFenced()) {
      console.log(`[${runId}] Attempt was fenced/superseded mid-flight. Halting callback finalization and skipping publication.`);
      if (config.artifactPolicy.cleanupAfterPublication && fs.existsSync(reportRootDir)) {
        fs.rmSync(reportRootDir, { recursive: true, force: true });
      }
      return;
    }

    if (replayResult.cancelled || callbackClient.cancelled) {
      console.log(`[${runId}] Run was cancelled mid-flight. Generating partial-execution CANCELLED reports.`);
      try {
        await generateAndPublishTerminalReports({
          status: 'CANCELLED',
          executionRequest,
          plannedSteps: steps,
          results: replayResult.results || [],
          outputs: replayResult.outputs || undefined,
          healCount: replayResult.healCount || 0,
          durationMs: totalDuration,
          endTimeIso,
        });
      } catch (cancelReportErr) {
        logger.warn('Cancelled-run report generation failed; preserving execution outcome', {
          runId,
          error: cancelReportErr.message,
        });
      }

      // TRACE-CAN-01: Finalize terminal CANCELLED status independently of report outcome,
      // while respecting attempt fencing so a superseded worker cannot finalize a newer attempt.
      if (!isAttemptFenced()) {
        const finalized = await callbackClient.postComplete(
          {
            runId,
            status: 'CANCELLED',
            durationMs: totalDuration,
            healed: (replayResult.healCount || 0) > 0,
            healCount: replayResult.healCount || 0,
            errorMessage: replayResult.error || 'Execution cancelled by operator',
          },
          { attemptCount: run.attemptCount || 1 }
        );
        console.log(
          `[${runId}] Cancelled finalization callback ${finalized ? 'succeeded' : 'failed'} (fenced=${isAttemptFenced()})`
        );
      } else {
        console.warn(`[${runId}] Attempt was fenced/superseded before CANCELLED finalization; skipping postComplete.`);
      }
      return;
    }

    if (replayResult.outputs && Object.keys(replayResult.outputs).length > 0) {
      await callbackClient.postOutputs(replayResult.outputs);
    }

    const terminalResult = {
      status: replayResult.success ? 'PASSED' : 'FAILED',
      executionRequest,
      plannedSteps: steps,
      results: replayResult.results || [],
      outputs: replayResult.outputs || undefined,
      healCount: replayResult.healCount || 0,
      errorMessage: replayResult.error || undefined,
      durationMs: totalDuration,
      endTimeIso,
    };

    try {
      await generateAndPublishTerminalReports(terminalResult);
    } catch (pdfErr) {
      logger.warn('Report generation/publication failed; keeping execution outcome independent', {
        runId,
        error: pdfErr.message,
      });
    }

    await callbackClient.postComplete(
      {
        runId,
        status: terminalResult.status,
        durationMs: terminalResult.durationMs,
        healed: terminalResult.healCount > 0,
        healCount: terminalResult.healCount,
        errorMessage: terminalResult.errorMessage,
      },
      { attemptCount: run.attemptCount || 1 }
    );

    console.log(`[${runId}] Completed (status: ${terminalResult.status}) in ${terminalResult.durationMs}ms`);
  } catch (err) {
    console.error(`[${runId}] Execution failed: ${err.message}`);
    if (isAttemptFenced()) {
      console.warn(`[${runId}] Attempt was fenced; skipping postError/postComplete and terminal publication.`);
      if (config.artifactPolicy.cleanupAfterPublication && fs.existsSync(reportRootDir)) {
        fs.rmSync(reportRootDir, { recursive: true, force: true });
      }
      return;
    }

    const finishedAtMs = Date.now();
    const terminalResult = {
      status: 'ERRORED',
      executionRequest: capturedExecutionRequest || {},
      plannedSteps: capturedSteps,
      results: [],
      healCount: 0,
      errorMessage: err.message,
      durationMs: finishedAtMs - startTime,
      endTimeIso: new Date(finishedAtMs).toISOString(),
    };

    try {
      await generateAndPublishTerminalReports(terminalResult);
    } catch (errReportErr) {
      logger.warn('Diagnostic report generation failed after execution crash; keeping execution outcome independent', {
        runId,
        error: errReportErr.message,
      });
    }

    await callbackClient.postError(
      {
        runId,
        error: terminalResult.errorMessage,
        errorType: 'RUNNER_CRASH',
      },
      { attemptCount: run.attemptCount || 1 }
    );

    await callbackClient.postComplete(
      {
        runId,
        status: terminalResult.status,
        durationMs: terminalResult.durationMs,
        errorMessage: terminalResult.errorMessage,
      },
      { attemptCount: run.attemptCount || 1 }
    );
  } finally {
    heartbeatActive = false;
    if (safetyDeadlineTimer) {
      clearTimeout(safetyDeadlineTimer);
      safetyDeadlineTimer = null;
    }
    // Never unconditionally delete reportRootDir in finally:
    // - Production cleans up inside publishReportArtifacts ONLY after verified publication.
    // - Development retains local PDF, JSON, screenshots & debug artifacts.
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
  if (!config.artifactPolicy.cleanupAfterPublication) {
    pruneExpiredDevArtifacts(
      WORKER_REPORTS_BASE_DIR,
      config.artifactPolicy.maxDevArtifactAgeHours,
      { spoolDir: getDefaultSpoolDir() },
    );
  }

  while (!shouldStop) {
    let claimed = false;
    try {
      // Flush any pending durable journaled outbox entries and report publication spool
      await CallbackJournal.flushAll((msg) => logger.info(msg));
      await flushPublicationSpool({
        artifactPolicy: config.artifactPolicy,
        workerApiKey: WORKER_API_KEY,
        allowedCleanupRoots: [WORKER_REPORTS_BASE_DIR],
      });

      const spoolBytes = getTotalRecoveryBytes(getDefaultSpoolDir(), WORKER_REPORTS_BASE_DIR);
      if (spoolBytes >= config.artifactPolicy.maxSpoolBytes) {
        logger.warn('Publication spool quota reached; applying backpressure before claiming new work', {
          spoolBytes,
          maxSpoolBytes: config.artifactPolicy.maxSpoolBytes,
        });
      } else {
        const claimResult = await claimWork();
        if (claimResult && claimResult.claimed && claimResult.run) {
          claimed = true;
          activeRunPromise = executeRun(claimResult);
          await activeRunPromise;
          activeRunPromise = null;
        }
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

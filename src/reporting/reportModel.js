/**
 * FlowTrace PDF Report V2 — Canonical ReportModel & Sanitization
 *
 * Single source of truth for execution metrics, planned-vs-actual step
 * reconciliation (R37), status mapping, phase grouping, and secret redaction.
 */

const SECRET_KEY_RE =
  /pass(word|wd|phrase)?|pwd|secret|token|pin|pincode|credential|otp|api[-_ ]?key|auth|private[-_ ]?key|cookie/i;

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'code',
  'secret',
  'password',
  'pwd',
  'api_key',
  'apikey',
  'key',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
]);

function redactTextSecrets(text) {
  if (text === null || text === undefined) return text;
  let str = String(text);
  str = str.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]');
  str = str.replace(/(Basic\s+)[A-Za-z0-9+/]+=*/gi, '$1[REDACTED]');
  str = str.replace(/(password\s*[:=]\s*)\S+/gi, '$1[REDACTED]');
  return str;
}

function sanitizeUrl(rawUrl) {
  if (!rawUrl || rawUrl === '—') return '—';
  try {
    const u = new URL(String(rawUrl));
    if (u.username || u.password) {
      u.username = u.username ? '[REDACTED]' : '';
      u.password = u.password ? '[REDACTED]' : '';
    }
    for (const [k] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) || SECRET_KEY_RE.test(k)) {
        u.searchParams.set(k, '[REDACTED]');
      }
    }
    return u.toString();
  } catch {
    return redactTextSecrets(String(rawUrl));
  }
}

function sanitizeRecord(obj, depth = 0) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return redactTextSecrets(obj);
  if (typeof obj !== 'object') return obj;
  if (depth > 6) return '[nested]';
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeRecord(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeRecord(v, depth + 1);
    }
  }
  return out;
}

function normalizeRunStatus(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'PASSED' || s === 'SUCCESS') return 'PASSED';
  if (s === 'FAILED' || s === 'FAIL') return 'FAILED';
  if (s === 'ERRORED' || s === 'ERROR') return 'ERRORED';
  if (s === 'TIMED_OUT' || s === 'TIMEOUT') return 'TIMED_OUT';
  if (s === 'CANCELLED' || s === 'CANCELED') return 'CANCELLED';
  if (s === 'RUNNING' || s === 'QUEUED') return s;
  return 'UNKNOWN';
}

function normalizeStepStatus(step) {
  const raw = String(
    step.status || (step.success === true ? 'passed' : step.success === false ? 'failed' : ''),
  )
    .trim()
    .toLowerCase();
  if (raw === 'passed' || raw === 'success') return 'passed';
  if (raw === 'failed' || raw === 'error' || raw === 'errored') return 'failed';
  if (raw === 'skipped') return 'skipped';
  if (raw === 'unexecuted' || raw === 'not_run' || raw === 'pending') return 'unexecuted';
  if (step.error) return 'failed';
  return 'unknown';
}

function formatUtcTimestamp(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function formatShortDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
  const n = Number(ms);
  if (n < 1000) return `${Math.round(n)}ms`;
  const totalSec = n / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return `${mins}m ${secs}s`;
}

function sanitizeLocator(rawLocator) {
  if (!rawLocator) return null;
  let str = redactTextSecrets(String(rawLocator));
  if (/password|secret|token|credential/i.test(str) && /value\s*=|text\s*=|\[value=/i.test(str)) {
    str = str.replace(/(value\s*=\s*["'])([^"']*)(["'])/gi, '$1[REDACTED]$3');
  }
  return str;
}

/**
 * R37: Reconcile planned steps (plannedSteps / normalizedSteps) with actual execution
 * results (results[]) by stable stepIndex/id so omitted results become UNEXECUTED.
 */
function reconcilePlannedAndActualSteps(executionData) {
  const planned = Array.isArray(executionData.plannedSteps)
    ? executionData.plannedSteps
    : Array.isArray(executionData.normalizedSteps)
      ? executionData.normalizedSteps
      : [];
  const actual = Array.isArray(executionData.results) ? executionData.results : [];

  if (planned.length === 0) return actual;
  if (actual.length === 0) {
    return planned.map((p, idx) => ({
      ...p,
      stepIndex: Number.isFinite(Number(p.stepIndex)) ? Number(p.stepIndex) : idx,
      status: p.status || 'unexecuted',
    }));
  }

  const actualByIndex = new Map();
  actual.forEach((a, idx) => {
    const key = Number.isFinite(Number(a.stepIndex)) ? Number(a.stepIndex) : idx;
    actualByIndex.set(key, a);
  });

  const merged = planned.map((p, idx) => {
    const stepIndex = Number.isFinite(Number(p.stepIndex)) ? Number(p.stepIndex) : idx;
    const matched = actualByIndex.get(stepIndex);
    if (matched) {
      actualByIndex.delete(stepIndex);
      return { ...p, ...matched, stepIndex };
    }
    return {
      ...p,
      stepIndex,
      status: 'unexecuted',
      durationMs: null,
      screenshotFile: null,
    };
  });

  // Append any extra actual results beyond planned indices
  for (const [stepIndex, extra] of actualByIndex.entries()) {
    merged.push({ ...extra, stepIndex });
  }
  merged.sort((a, b) => a.stepIndex - b.stepIndex);
  return merged;
}

function buildReportModel(executionData = {}, options = {}) {
  const runStatus = normalizeRunStatus(executionData.status);
  const sourceSteps = reconcilePlannedAndActualSteps(executionData);

  const steps = sourceSteps.map((s, idx) => {
    const stepIndex = Number.isFinite(Number(s.stepIndex)) ? Number(s.stepIndex) : idx;
    const stepNumber = stepIndex + 1;
    const status = normalizeStepStatus(s);
    const healed = Boolean(s.healed || s.healInfo);
    const hasDuration =
      (s.durationMs !== undefined && s.durationMs !== null && Number.isFinite(Number(s.durationMs))) ||
      (s.duration !== undefined && s.duration !== null && Number.isFinite(Number(s.duration)));
    const durationMs =
      status === 'unexecuted' || status === 'skipped'
        ? null
        : hasDuration
          ? Number(s.durationMs ?? s.duration)
          : null;

    const isSensitiveField = SECRET_KEY_RE.test(
      String(s.description || s.fieldName || s.action || ''),
    );

    return {
      stepIndex,
      stepNumber,
      code: String(stepNumber).padStart(3, '0'),
      destName: `step_${String(stepNumber).padStart(3, '0')}`,
      action: s.action || '—',
      description: redactTextSecrets(s.description || s.label || s.action || `Step ${stepNumber}`),
      target: sanitizeLocator(s.target || s.semanticTarget || null),
      phase: s.phase ? String(s.phase) : null,
      status,
      healed,
      healInfo: s.healInfo ? sanitizeRecord(s.healInfo) : null,
      originalLocator: sanitizeLocator(s.originalLocator || s.healInfo?.originalLocator || s.selector || null),
      recoveredLocator: sanitizeLocator(s.recoveredLocator || s.healInfo?.recoveredLocator || null),
      healStrategy: s.healInfo?.strategy || s.healStrategy ? redactTextSecrets(s.healInfo?.strategy || s.healStrategy) : null,
      attempts: Number.isFinite(Number(s.attempts)) ? Number(s.attempts) : null,
      errorCategory: s.errorCategory ? String(s.errorCategory) : null,
      timestamp: s.timestamp ? formatUtcTimestamp(s.timestamp) : null,
      durationMs,
      durationLabel: formatDuration(durationMs),
      value: isSensitiveField
        ? '[REDACTED]'
        : s.value !== undefined && s.value !== null
          ? redactTextSecrets(s.value)
          : null,
      error: s.error ? redactTextSecrets(s.error) : null,
      expected: s.expected ? redactTextSecrets(s.expected) : null,
      actual: s.actual ? redactTextSecrets(s.actual) : null,
      targetRect: s.targetRect && typeof s.targetRect === 'object' ? s.targetRect : null,
      screenshotFile: s.screenshotFile !== undefined ? s.screenshotFile : `step_${stepIndex}.png`,
      checkpoint: Boolean(s.checkpoint),
    };
  });

  const plannedSteps = Number.isFinite(Number(executionData.plannedStepCount))
    ? Math.max(Number(executionData.plannedStepCount), steps.length)
    : steps.length;
  const passedCount = steps.filter((s) => s.status === 'passed').length;
  const failedCount = steps.filter((s) => s.status === 'failed').length;
  const skippedCount = steps.filter((s) => s.status === 'skipped').length;
  const unknownCount = steps.filter((s) => s.status === 'unknown').length;
  const executedSteps = passedCount + failedCount + unknownCount;
  const unexecutedCount = Math.max(
    steps.filter((s) => s.status === 'unexecuted').length,
    plannedSteps - executedSteps - skippedCount,
  );
  const healedSteps = steps.filter((s) => s.healed);
  const healCount = Number.isFinite(Number(executionData.healCount))
    ? Math.max(Number(executionData.healCount), healedSteps.length)
    : healedSteps.length;

  const executedTerminal = passedCount + failedCount;
  const executedPassRate = executedTerminal > 0 ? Math.round((passedCount / executedTerminal) * 100) : null;
  const executionCoverage = plannedSteps > 0 ? Math.round((executedSteps / plannedSteps) * 100) : null;

  const hasPhaseMetadata = steps.some((s) => Boolean(s.phase));
  const phases = [];
  if (hasPhaseMetadata) {
    const map = new Map();
    for (const s of steps) {
      const name = s.phase || 'Other';
      if (!map.has(name)) {
        map.set(name, {
          name,
          startStep: s.stepNumber,
          endStep: s.stepNumber,
          steps: [],
          durationMs: 0,
          hasMeasuredDuration: false,
          attempted: 0,
          passed: 0,
          failed: 0,
          unexecuted: 0,
          healed: 0,
        });
      }
      const p = map.get(name);
      p.steps.push(s);
      p.endStep = s.stepNumber;
      if (s.durationMs !== null) {
        p.durationMs += s.durationMs;
        p.hasMeasuredDuration = true;
      }
      if (s.status === 'passed') {
        p.passed += 1;
        p.attempted += 1;
      } else if (s.status === 'failed') {
        p.failed += 1;
        p.attempted += 1;
      } else if (s.status === 'unexecuted') {
        p.unexecuted += 1;
      } else if (s.status === 'unknown') {
        p.attempted += 1;
      }
      if (s.healed) p.healed += 1;
    }
    phases.push(...map.values());
  }

  const slowestSteps = [...steps]
    .filter((s) => s.status !== 'unexecuted' && s.status !== 'skipped' && s.durationMs !== null)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 5);

  const failedSteps = steps.filter((s) => s.status === 'failed');

  const hasAnyStepDuration = steps.some((s) => s.durationMs !== null);
  const measuredStepMs = hasAnyStepDuration
    ? steps.reduce((acc, s) => acc + (s.durationMs || 0), 0)
    : null;
  const durationMs =
    executionData.duration !== undefined &&
    executionData.duration !== null &&
    Number.isFinite(Number(executionData.duration))
      ? Number(executionData.duration)
      : null;
  const unattributedOverheadMs =
    durationMs !== null && measuredStepMs !== null && durationMs >= measuredStepMs
      ? durationMs - measuredStepMs
      : null;

  const rawOutputs =
    executionData.outputs && typeof executionData.outputs === 'object'
      ? sanitizeRecord(executionData.outputs)
      : {};
  const outputs = Object.entries(rawOutputs).filter(([, v]) => v !== undefined);

  let rawParams = executionData.scriptParameters || executionData.parameters || null;
  if (typeof rawParams === 'string') {
    try {
      rawParams = JSON.parse(rawParams);
    } catch {
      rawParams = null;
    }
  }
  const parameters = [];
  if (Array.isArray(rawParams)) {
    for (const item of rawParams) {
      if (item && typeof item === 'object' && item.key) {
        const redacted = SECRET_KEY_RE.test(String(item.key));
        parameters.push({
          key: String(item.key),
          value: redacted ? '[REDACTED]' : String(redactTextSecrets(item.value ?? '—')),
          masked: redacted,
        });
      }
    }
  } else if (rawParams && typeof rawParams === 'object') {
    for (const [k, v] of Object.entries(rawParams)) {
      const redacted = SECRET_KEY_RE.test(k);
      parameters.push({
        key: k,
        value: redacted ? '[REDACTED]' : String(redactTextSecrets(v ?? '—')),
        masked: redacted,
      });
    }
  }

  const auditTrail = Array.isArray(executionData.auditTrail)
    ? executionData.auditTrail.map((a) => sanitizeRecord(a))
    : [];

  return {
    reportVersion: 'V2',
    profile: options.profile || 'standard',
    generatedAt: formatUtcTimestamp(new Date().toISOString()),
    run: {
      runId: String(executionData.runId || executionData.executionId || '—'),
      executionId: String(executionData.executionId || executionData.runId || '—'),
      attempt: executionData.attempt !== undefined ? String(executionData.attempt) : '—',
      status: runStatus,
      suiteName: executionData.suiteName ? redactTextSecrets(executionData.suiteName) : null,
      flowName: redactTextSecrets(executionData.scriptName || executionData.flowName || 'FlowTrace Execution'),
      flowCode: executionData.scriptCode ? String(executionData.scriptCode) : '—',
      recordingId: executionData.scriptId ? String(executionData.scriptId) : '—',
      recordingVersion: executionData.recordingVersion ? String(executionData.recordingVersion) : '—',
      environmentName: executionData.environmentName || executionData.instanceName || '—',
      targetUrl: sanitizeUrl(executionData.environmentUrl || executionData.baseUrl),
      triggerType: executionData.triggerType ? String(executionData.triggerType) : '—',
      triggeredBy: executionData.triggeredBy || executionData.userName || '—',
      workerNode: executionData.workerNode ? String(executionData.workerNode) : '—',
      browser: executionData.browser ? String(executionData.browser) : '—',
      browserVersion: executionData.browserVersion ? String(executionData.browserVersion) : '—',
      protocolVersion: executionData.protocolVersion ? String(executionData.protocolVersion) : '—',
      startedAt: formatUtcTimestamp(executionData.startTime || executionData.executedAt),
      completedAt: formatUtcTimestamp(executionData.endTime),
      completedDateShort: formatShortDate(executionData.endTime || executionData.startTime || executionData.executedAt),
      durationMs,
      durationLabel: formatDuration(durationMs),
      measuredStepMs,
      measuredStepLabel: formatDuration(measuredStepMs),
      unattributedOverheadMs,
      unattributedOverheadLabel: formatDuration(unattributedOverheadMs),
      errorMessage: executionData.errorMessage ? redactTextSecrets(executionData.errorMessage) : null,
      applicationLabel: executionData.applicationLabel
        ? String(executionData.applicationLabel)
        : 'FLOWTRACE AUTOMATION',
    },
    metrics: {
      plannedSteps,
      executedSteps,
      passedCount,
      failedCount,
      skippedCount,
      unexecutedCount,
      unknownCount,
      healedCount: healCount,
      passedCleanCount: Math.max(0, passedCount - healedSteps.filter((s) => s.status === 'passed').length),
      executedPassRate,
      executedPassRateLabel: executedPassRate !== null ? `${executedPassRate}%` : '—',
      executionCoverage,
      executionCoverageLabel: executionCoverage !== null ? `${executionCoverage}%` : '—',
    },
    phases,
    slowestSteps,
    failedSteps,
    healedSteps,
    steps,
    outputs,
    parameters,
    auditTrail,
  };
}

module.exports = {
  buildReportModel,
  reconcilePlannedAndActualSteps,
  normalizeRunStatus,
  sanitizeUrl,
  sanitizeRecord,
  sanitizeLocator,
  redactTextSecrets,
  formatDuration,
};

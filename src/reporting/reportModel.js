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

function collectKnownSecrets(executionData = {}) {
  const secrets = new Set();
  const addSecret = (val) => {
    if (val === null || val === undefined) return;
    const s = String(val).trim();
    if (s.length >= 4 && s !== '[REDACTED]') secrets.add(s);
  };

  const scanObj = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 5) return;
    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (item && typeof item === 'object') {
          const k = item.key || item.name || item.label || '';
          const isSens =
            Boolean(item.sensitive || item.isSensitive) ||
            String(item.type || item.inputType || '').toLowerCase() === 'password' ||
            SECRET_KEY_RE.test(String(k));
          if (isSens) addSecret(item.value);
          else scanObj(item, depth + 1);
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEY_RE.test(k)) {
        if (typeof v === 'string' || typeof v === 'number') addSecret(v);
      } else if (v && typeof v === 'object') {
        scanObj(v, depth + 1);
      }
    }
  };

  scanObj(executionData.scriptParameters);
  scanObj(executionData.parameters);
  scanObj(executionData.credentials);
  scanObj(executionData.outputs);

  if (Array.isArray(executionData.results)) {
    for (const s of executionData.results) {
      if (!s || typeof s !== 'object') continue;
      const meta = [
        s.description,
        s.fieldName,
        s.label,
        s.target,
        s.semanticTarget,
        s.selector,
        s.originalLocator,
        s.recoveredLocator,
      ]
        .filter(Boolean)
        .join(' ');
      const isSens =
        Boolean(s.isSensitive || s.sensitive) ||
        String(s.inputType || s.fieldType || s.targetType || '').toLowerCase() === 'password' ||
        SECRET_KEY_RE.test(meta);
      if (isSens && s.value !== undefined && s.value !== null) {
        addSecret(s.value);
      }
    }
  }

  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

function redactTextSecrets(text, knownSecrets = []) {
  if (text === null || text === undefined) return text;
  let str = String(text);
  str = str.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]');
  str = str.replace(/(Basic\s+)[A-Za-z0-9+/]+=*/gi, '$1[REDACTED]');
  str = str.replace(/(password\s*[:=]\s*)\S+/gi, '$1[REDACTED]');
  str = str.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b/g, '[REDACTED]');
  str = str.replace(/\b(?:tok|sk|pk|ghp|glpat)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  str = str.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  if (Array.isArray(knownSecrets) && knownSecrets.length > 0) {
    for (const secret of knownSecrets) {
      if (secret && str.includes(secret)) {
        str = str.split(secret).join('[REDACTED]');
      }
    }
  }
  return str;
}

function isConservativeSecretStepValue(val) {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  if (!s || s === '[REDACTED]') return false;
  if (/\b(?:secret|password|passwd)\b/i.test(s) || /secretpassword/i.test(s)) return true;
  if (/^(?:tok|sk|pk|ghp|glpat)_[A-Za-z0-9_-]{8,}$/i.test(s)) return true;
  if (/^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(s)) return true;
  return false;
}

function sanitizeUrl(rawUrl, knownSecrets = []) {
  if (!rawUrl || rawUrl === '—') return '—';
  try {
    const u = new URL(String(rawUrl));
    if (u.username || u.password) {
      u.username = u.username ? '[REDACTED]' : '';
      u.password = u.password ? '[REDACTED]' : '';
    }
    for (const [k, v] of u.searchParams.entries()) {
      if (
        SENSITIVE_QUERY_KEYS.has(k.toLowerCase()) ||
        SECRET_KEY_RE.test(k) ||
        knownSecrets.some((sec) => String(v).includes(sec))
      ) {
        u.searchParams.set(k, '[REDACTED]');
      }
    }
    return redactTextSecrets(u.toString(), knownSecrets);
  } catch {
    return redactTextSecrets(String(rawUrl), knownSecrets);
  }
}

function sanitizeRecord(obj, depth = 0, knownSecrets = []) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return redactTextSecrets(obj, knownSecrets);
  if (typeof obj !== 'object') return obj;
  if (depth > 6) return '[nested]';
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeRecord(item, depth + 1, knownSecrets));
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeRecord(v, depth + 1, knownSecrets);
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

function sanitizeLocator(rawLocator, knownSecrets = []) {
  if (!rawLocator) return null;
  let str = redactTextSecrets(String(rawLocator), knownSecrets);
  if (/password|secret|token|credential/i.test(str) && /value\s*=|text\s*=|\[value=/i.test(str)) {
    str = str.replace(/(value\s*=\s*["'])([^"']*)(["'])/gi, '$1[REDACTED]$3');
  }
  return str;
}

/**
 * R37 / R37-A: Reconcile planned steps (plannedSteps / normalizedSteps) with actual
 * execution results (results[]) by stable ID first, then stepIndex, handling
 * duplicate indices safely and never treating stale planned metadata as execution evidence.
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
      status: 'unexecuted',
      durationMs: null,
      screenshotFile: null,
    }));
  }

  const actualById = new Map();
  const actualByIndex = new Map();
  actual.forEach((a, idx) => {
    const id = a.stepId || a.id || a.plannedStepId;
    const key = Number.isFinite(Number(a.stepIndex)) ? Number(a.stepIndex) : idx;
    if (id) {
      const list = actualById.get(String(id)) || [];
      list.push(a);
      actualById.set(String(id), list);
    }
    const idxList = actualByIndex.get(key) || [];
    idxList.push(a);
    actualByIndex.set(key, idxList);
  });

  const consumed = new Set();
  const merged = planned.map((p, idx) => {
    const stepIndex = Number.isFinite(Number(p.stepIndex)) ? Number(p.stepIndex) : idx;
    const pId = p.stepId || p.id;
    const idMatches = pId ? actualById.get(String(pId)) : null;
    const idxMatches = actualByIndex.get(stepIndex);
    const matchList =
      idMatches && idMatches.length > 0
        ? idMatches
        : idxMatches && idxMatches.some((c) => !consumed.has(c))
          ? idxMatches.filter((c) => !consumed.has(c))
          : null;

    if (matchList && matchList.length > 0) {
      matchList.forEach((m) => consumed.add(m));
      const latest = matchList[matchList.length - 1];
      return {
        ...p,
        ...latest,
        attempts: Number.isFinite(Number(latest.attempts)) ? Number(latest.attempts) : matchList.length,
        stepIndex: Number.isFinite(Number(latest.stepIndex)) ? Number(latest.stepIndex) : stepIndex,
      };
    }
    return {
      ...p,
      stepIndex,
      status: 'unexecuted',
      durationMs: null,
      screenshotFile: null,
      error: null,
    };
  });

  for (let i = 0; i < actual.length; i++) {
    const extra = actual[i];
    if (!consumed.has(extra)) {
      const stepIndex = Number.isFinite(Number(extra.stepIndex)) ? Number(extra.stepIndex) : merged.length;
      merged.push({ ...extra, stepIndex });
    }
  }
  merged.sort((a, b) => a.stepIndex - b.stepIndex);
  return merged;
}

function buildReportModel(executionData = {}, options = {}) {
  const runStatus = normalizeRunStatus(executionData.status);
  const knownSecrets = collectKnownSecrets(executionData);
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
      status === 'unexecuted' || status === 'skipped' || status === 'unknown'
        ? null
        : hasDuration
          ? Number(s.durationMs ?? s.duration)
          : null;

    const stepMetaText = [
      s.description,
      s.fieldName,
      s.label,
      s.target,
      s.semanticTarget,
      s.selector,
      s.originalLocator,
      s.recoveredLocator,
      s.action,
    ]
      .filter(Boolean)
      .join(' ');
    const isSensitiveField =
      Boolean(s.isSensitive || s.sensitive) ||
      String(s.inputType || s.fieldType || s.targetType || '').toLowerCase() === 'password' ||
      SECRET_KEY_RE.test(stepMetaText) ||
      (s.value !== undefined &&
        s.value !== null &&
        (knownSecrets.includes(String(s.value).trim()) || isConservativeSecretStepValue(s.value)));

    return {
      stepIndex,
      stepNumber,
      code: String(stepNumber).padStart(3, '0'),
      destName: `step_${String(stepNumber).padStart(3, '0')}`,
      action: s.action || '—',
      description: redactTextSecrets(s.description || s.label || s.action || `Step ${stepNumber}`, knownSecrets),
      target: sanitizeLocator(s.target || s.semanticTarget || null, knownSecrets),
      phase: s.phase ? String(s.phase) : null,
      status,
      healed,
      healInfo: s.healInfo ? sanitizeRecord(s.healInfo, 0, knownSecrets) : null,
      originalLocator: sanitizeLocator(s.originalLocator || s.healInfo?.originalLocator || s.selector || null, knownSecrets),
      recoveredLocator: sanitizeLocator(s.recoveredLocator || s.healInfo?.recoveredLocator || null, knownSecrets),
      healStrategy:
        s.healInfo?.strategy || s.healStrategy
          ? redactTextSecrets(s.healInfo?.strategy || s.healStrategy, knownSecrets)
          : null,
      attempts: Number.isFinite(Number(s.attempts)) ? Number(s.attempts) : null,
      errorCategory: s.errorCategory ? String(s.errorCategory) : null,
      timestamp: s.timestamp ? formatUtcTimestamp(s.timestamp) : null,
      durationMs,
      durationLabel: formatDuration(durationMs),
      value: isSensitiveField
        ? '[REDACTED]'
        : s.value !== undefined && s.value !== null
          ? redactTextSecrets(s.value, knownSecrets)
          : null,
      error: s.error ? redactTextSecrets(s.error, knownSecrets) : null,
      expected: s.expected ? redactTextSecrets(s.expected, knownSecrets) : null,
      actual: s.actual ? redactTextSecrets(s.actual, knownSecrets) : null,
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
  const executedSteps = passedCount + failedCount;
  const unexecutedCount = Math.max(
    steps.filter((s) => s.status === 'unexecuted').length,
    plannedSteps - executedSteps - skippedCount - unknownCount,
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
      ? sanitizeRecord(executionData.outputs, 0, knownSecrets)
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
      if (item && typeof item === 'object' && (item.key || item.name)) {
        const keyStr = String(item.key || item.name);
        const redacted =
          Boolean(item.sensitive || item.isSensitive) ||
          String(item.type || item.inputType || '').toLowerCase() === 'password' ||
          SECRET_KEY_RE.test(keyStr);
        parameters.push({
          key: keyStr,
          value: redacted ? '[REDACTED]' : String(redactTextSecrets(item.value ?? '—', knownSecrets)),
          masked: redacted,
        });
      }
    }
  } else if (rawParams && typeof rawParams === 'object') {
    for (const [k, v] of Object.entries(rawParams)) {
      const redacted = SECRET_KEY_RE.test(k);
      parameters.push({
        key: k,
        value: redacted ? '[REDACTED]' : String(redactTextSecrets(v ?? '—', knownSecrets)),
        masked: redacted,
      });
    }
  }

  const auditTrail = Array.isArray(executionData.auditTrail)
    ? executionData.auditTrail.map((a) => sanitizeRecord(a, 0, knownSecrets))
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
      suiteName: executionData.suiteName ? redactTextSecrets(executionData.suiteName, knownSecrets) : null,
      flowName: redactTextSecrets(executionData.scriptName || executionData.flowName || 'FlowTrace Execution', knownSecrets),
      flowCode: executionData.scriptCode ? String(executionData.scriptCode) : '—',
      recordingId: executionData.scriptId ? String(executionData.scriptId) : '—',
      recordingVersion: executionData.recordingVersion ? String(executionData.recordingVersion) : '—',
      environmentName: executionData.environmentName || executionData.instanceName || '—',
      targetUrl: sanitizeUrl(executionData.environmentUrl || executionData.baseUrl, knownSecrets),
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
      errorMessage: executionData.errorMessage ? redactTextSecrets(executionData.errorMessage, knownSecrets) : null,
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

/**
 * Centralized Runtime Configuration for FlowTrace Replayer
 *
 * Supports separate-server production and development deployments via environment
 * variables, with fail-closed defaults in production.
 */

const os = require('node:os');

function parseBool(val, fallback) {
  if (val === undefined || val === '') return fallback;
  return String(val).trim().toLowerCase() === 'true';
}

function parseIntOr(val, fallback) {
  if (val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parseList(val) {
  if (!val || !String(val).trim()) return [];
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const VALID_ENVS = new Set(['production', 'development', 'test']);

function deriveArtifactPolicy(isProduction) {
  return {
    mode: isProduction ? 'production' : 'development',
    retainScreenshots: !isProduction,
    retainDebugArtifacts: !isProduction,
    retainLocalReports: !isProduction,
    cleanupAfterPublication: isProduction,
    uploadDebugArtifacts: false,
    maxSpoolBytes: 256 * 1024 * 1024,
    maxDevArtifactAgeHours: 72,
  };
}

function loadRuntimeConfig(env = process.env) {
  const nodeEnv = String(env.FLOWTRACE_ENV || env.NODE_ENV || 'production').trim().toLowerCase();
  if (!VALID_ENVS.has(nodeEnv)) {
    throw new Error(
      `Invalid environment mode "${nodeEnv}". Expected "production", "development", or "test".`,
    );
  }
  const isProduction = nodeEnv === 'production';

  const controlPlaneUrl = (
    env.FLOWTRACE_CONTROL_PLANE_URL ||
    env.FLOWTRACE_API_URL ||
    'http://localhost:3200'
  ).replace(/\/+$/, '');

  const allowedOrigins = parseList(env.ALLOWED_ORIGINS || env.CORS_ORIGINS);

  const pdfUploadTarget = String(env.PDF_UPLOAD_TARGET || 'control-plane').trim().toLowerCase();
  const isPdfTargetValid = ['control-plane', 's3', 'both'].includes(pdfUploadTarget);
  if (!isPdfTargetValid && isProduction) {
    throw new Error(
      `Invalid PDF_UPLOAD_TARGET "${pdfUploadTarget}". Expected "control-plane", "s3", or "both".`,
    );
  }
  const validPdfTarget = isPdfTargetValid ? pdfUploadTarget : 'control-plane';

  return {
    env: nodeEnv,
    isProduction,
    port: parseIntOr(env.PORT, 4000),
    serviceToken: env.REPLAYER_SERVICE_TOKEN || null,
    controlPlaneUrl,
    workerNodeId:
      env.FLOWTRACE_WORKER_NODE_ID ||
      env.WORKER_NODE_ID ||
      `worker-${process.pid}-${os.hostname()}`,
    workerApiKey: env.FLOWTRACE_WORKER_API_KEY || env.FLOWTRACE_API_KEY || null,
    pollIntervalActiveMs: parseIntOr(env.POLL_INTERVAL_ACTIVE_MS, 1000),
    pollIntervalIdleMs: parseIntOr(env.POLL_INTERVAL_IDLE_MS, 5000),
    allowedOrigins,
    requestLoggingEnabled: env.REQUEST_LOGGING_ENABLED !== 'false',
    requestLogBodyLimit: parseIntOr(env.REQUEST_LOG_BODY_LIMIT, 4000),
    logLevel: (env.LOG_LEVEL || (isProduction ? 'info' : 'debug')).toLowerCase(),
    logFormat: (env.LOG_FORMAT || (isProduction ? 'json' : 'text')).toLowerCase(),
    aiRecoveryEnabled: env.AI_RECOVERY_ENABLED !== 'false',
    pdfUploadTarget: validPdfTarget,
    strictDnsResolution: parseBool(env.FLOWTRACE_STRICT_DNS_RESOLUTION, false),
    allowLoopbackTargets: parseBool(env.FLOWTRACE_ALLOW_LOOPBACK_TARGETS, !isProduction),
    maxProxyResponseBytes: parseIntOr(env.FLOWTRACE_MAX_PROXY_RESPONSE_BYTES, 25 * 1024 * 1024),
    artifactPolicy: deriveArtifactPolicy(isProduction),
  };
}

function getCorsOptions(config) {
  if (!config.isProduction || config.allowedOrigins.length === 0) {
    // In production without ALLOWED_ORIGINS, allow same-host/server-to-server (no browser wildcard)
    if (config.isProduction) {
      return {
        origin(origin, cb) {
          if (!origin) return cb(null, true);
          return cb(new Error('CORS origin not in ALLOWED_ORIGINS'));
        },
        credentials: true,
      };
    }
    return { origin: true, credentials: true };
  }

  const allowSet = new Set(config.allowedOrigins);
  return {
    origin(origin, cb) {
      if (!origin || allowSet.has(origin)) return cb(null, true);
      return cb(new Error(`Origin ${origin} not allowed by ALLOWED_ORIGINS`));
    },
    credentials: true,
  };
}

function getMaskedConfigSummary(config) {
  return {
    env: config.env,
    isProduction: config.isProduction,
    port: config.port,
    controlPlaneUrl: config.controlPlaneUrl,
    workerNodeId: config.workerNodeId,
    hasServiceToken: Boolean(config.serviceToken),
    hasWorkerApiKey: Boolean(config.workerApiKey),
    allowedOriginsCount: config.allowedOrigins.length,
    pdfUploadTarget: config.pdfUploadTarget,
    logLevel: config.logLevel,
    logFormat: config.logFormat,
    strictDnsResolution: config.strictDnsResolution,
    allowLoopbackTargets: config.allowLoopbackTargets,
    maxProxyResponseBytes: config.maxProxyResponseBytes,
    artifactPolicyMode: config.artifactPolicy?.mode || 'production',
  };
}

module.exports = {
  loadRuntimeConfig,
  deriveArtifactPolicy,
  getCorsOptions,
  getMaskedConfigSummary,
};

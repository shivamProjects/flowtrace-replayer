/**
 * HTTP Request Logger Middleware for FlowTrace Replayer
 *
 * Ported from FirstCron/replay requestLogger.js and adapted for stateless
 * structured logging: redacts secrets at any nesting depth, truncates large
 * payloads, skips liveness probes, and logs safely on finish/close.
 */

const logger = require('../services/logger');

const SKIP_PATHS = new Set(['/', '/health', '/ready', '/favicon.ico']);
const SECRET_KEY = /pass(word|wd|phrase)?|pwd|secret|token|authorization|api[-_]?key|credential|cookie/i;

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return '[deep]';
  if (Array.isArray(value)) {
    const head = value.slice(0, 20).map((v) => redact(v, depth + 1));
    if (value.length > 20) head.push(`[+${value.length - 20} more]`);
    return head;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1);
  }
  return out;
}

function truncateSerialized(value, maxChars) {
  if (value === undefined || value === null) return undefined;
  try {
    const str = JSON.stringify(redact(value));
    if (str.length <= maxChars) return str;
    return `${str.slice(0, maxChars)}... [truncated ${str.length - maxChars} chars]`;
  } catch {
    return '[unserializable]';
  }
}

function requestLogger(req, res, next) {
  if (process.env.REQUEST_LOGGING_ENABLED === 'false') return next();
  if (SKIP_PATHS.has(req.path)) return next();

  const startMs = Date.now();
  const maxBodyChars = Number(process.env.REQUEST_LOG_BODY_LIMIT || 4000);
  let logged = false;

  const writeLog = () => {
    if (logged) return;
    logged = true;
    const durationMs = Date.now() - startMs;
    const statusCode = res.statusCode;
    const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';

    logger[level]('http_request', {
      method: req.method,
      path: req.originalUrl || req.url,
      statusCode,
      durationMs,
      ip: req.ip || req.socket?.remoteAddress || null,
      userAgent: req.get('user-agent') || null,
      requestBody: req.body && Object.keys(req.body).length > 0
        ? truncateSerialized(req.body, maxBodyChars)
        : undefined,
    });
  };

  res.on('finish', writeLog);
  res.on('close', writeLog);
  next();
}

module.exports = requestLogger;
module.exports.redact = redact;
module.exports.truncateSerialized = truncateSerialized;

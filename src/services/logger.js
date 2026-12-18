/**
 * Stateless Structured Logger for FlowTrace Replayer
 *
 * Outputs JSON lines in production (for CloudWatch/ELK/Datadog) and concise
 * human-readable lines in development. Never throws on logging errors.
 */

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function resolveSettings() {
  const isProd = (process.env.FLOWTRACE_ENV || process.env.NODE_ENV || 'development').toLowerCase() === 'production';
  const levelName = (process.env.LOG_LEVEL || (isProd ? 'info' : 'debug')).toLowerCase();
  const format = (process.env.LOG_FORMAT || (isProd ? 'json' : 'text')).toLowerCase();
  return {
    minLevel: LEVELS[levelName] ?? LEVELS.info,
    format,
  };
}

function emit(level, message, meta = undefined) {
  const { minLevel, format } = resolveSettings();
  if ((LEVELS[level] ?? LEVELS.info) < minLevel) return;

  const ts = new Date().toISOString();
  try {
    if (format === 'json') {
      const entry = { ts, level, service: 'flowtrace-replayer', msg: message };
      if (meta && typeof meta === 'object') {
        Object.assign(entry, meta);
      }
      const line = JSON.stringify(entry);
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    } else {
      const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
      const line = `[${ts}] [${level.toUpperCase()}] ${message}${suffix}`;
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }
  } catch {
    // Logging must never crash the worker
  }
}

module.exports = {
  debug: (msg, meta) => emit('debug', msg, meta),
  info: (msg, meta) => emit('info', msg, meta),
  warn: (msg, meta) => emit('warn', msg, meta),
  error: (msg, meta) => emit('error', msg, meta),
};

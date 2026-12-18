import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadRuntimeConfig, getCorsOptions, getMaskedConfigSummary } = require('../src/config/runtimeConfig');
const { redact, truncateSerialized } = require('../src/middleware/requestLogger');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`pass  ${name}`);
}

// 1. Development vs Production config defaults
const devCfg = loadRuntimeConfig({ NODE_ENV: 'development' });
assert.equal(devCfg.isProduction, false);
assert.equal(devCfg.logFormat, 'text');
assert.equal(devCfg.logLevel, 'debug');
assert.equal(devCfg.allowLoopbackTargets, true);
assert.equal(devCfg.pdfUploadTarget, 'control-plane');
assert.equal(devCfg.artifactPolicy.mode, 'development');
assert.equal(devCfg.artifactPolicy.retainScreenshots, true);
assert.equal(devCfg.artifactPolicy.cleanupAfterPublication, false);
pass('config/development-defaults');

const defaultProdCfg = loadRuntimeConfig({});
assert.equal(defaultProdCfg.isProduction, true);
assert.equal(defaultProdCfg.artifactPolicy.mode, 'production');
assert.equal(defaultProdCfg.artifactPolicy.retainScreenshots, false);
assert.equal(defaultProdCfg.artifactPolicy.cleanupAfterPublication, true);
assert.throws(() => loadRuntimeConfig({ NODE_ENV: 'invalid_mode' }), /Invalid environment mode/);
assert.throws(
  () => loadRuntimeConfig({ NODE_ENV: 'production', PDF_UPLOAD_TARGET: 'invalid_target' }),
  /Invalid PDF_UPLOAD_TARGET/,
);
pass('config/default-production-and-rejects-invalid-env');

const prodCfg = loadRuntimeConfig({
  NODE_ENV: 'production',
  ALLOWED_ORIGINS: 'https://app.flowtrace.example, https://admin.flowtrace.example',
  PDF_UPLOAD_TARGET: 'both',
  REPLAYER_SERVICE_TOKEN: 'secret-token-value',
});
assert.equal(prodCfg.isProduction, true);
assert.equal(prodCfg.logFormat, 'json');
assert.equal(prodCfg.logLevel, 'info');
assert.equal(prodCfg.allowLoopbackTargets, false);
assert.equal(prodCfg.pdfUploadTarget, 'both');
assert.deepEqual(prodCfg.allowedOrigins, ['https://app.flowtrace.example', 'https://admin.flowtrace.example']);
pass('config/production-defaults-and-allowlist');

// 2. Masked summary never leaks tokens
const masked = getMaskedConfigSummary(prodCfg);
assert.equal(masked.hasServiceToken, true);
assert.equal(JSON.stringify(masked).includes('secret-token-value'), false);
pass('config/masked-summary-hides-secrets');

// 3. Production CORS enforces ALLOWED_ORIGINS
const corsOpts = getCorsOptions(prodCfg);
corsOpts.origin('https://app.flowtrace.example', (err, ok) => {
  assert.equal(err, null);
  assert.equal(ok, true);
});
corsOpts.origin('https://evil.attacker.example', (err) => {
  assert.ok(err instanceof Error);
});
pass('config/production-cors-enforces-allowlist');

// 4. Request logger redacts nested secrets and truncates large bodies
const redacted = redact({
  username: 'alice',
  password: 'my-secret-password',
  nested: { apiKey: 'ak_live_123', token: 'tok_abc', ok: true },
});
assert.equal(redacted.username, 'alice');
assert.equal(redacted.password, '[REDACTED]');
assert.equal(redacted.nested.apiKey, '[REDACTED]');
assert.equal(redacted.nested.token, '[REDACTED]');
assert.equal(redacted.nested.ok, true);
const truncated = truncateSerialized({ data: 'x'.repeat(200) }, 50);
assert.ok(truncated.includes('[truncated'));
pass('logger/redacts-secrets-and-truncates-large-bodies');

console.log(`\n${passed}/${passed} production config & logger checks passed`);

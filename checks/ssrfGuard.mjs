/**
 * checks/ssrfGuard.mjs — TRACE-118 SSRF Execution-Boundary Guard Checks
 *
 * Verifies:
 * 1. Synchronous & DNS SSRF policy (metadata, link-local, unspecified, obfuscated IPs,
 *    production loopback, DNS rebinding TOCTOU, and positive private Oracle Fusion targets).
 * 2. Real Playwright BrowserContext guard (`installSsrfContextGuard` via `context.route`):
 *    - Blocks direct navigation to metadata/link-local/unspecified & DNS-rebinding hostnames.
 *    - Blocks HTTP 302 redirects to 169.254.169.254 BEFORE Chromium follows Location.
 *    - Blocks subresource SSRF (`<img>`, `fetch()`) to metadata endpoints.
 *    - Allows legitimate target pages & subresources.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ts = require('typescript');

function loadSsrfGuardModule() {
  const tsPath = join(HERE, '..', 'engine', 'ssrfGuard.ts');
  const source = readFileSync(tsPath, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;

  const m = { exports: {} };
  const fn = new Function('require', 'exports', 'module', 'process', '__dirname', js);
  fn(require, m.exports, m, process, join(HERE, '..', 'engine'));
  return m.exports;
}

const {
  SsrfPolicyError,
  validateExecutionUrl,
  validateExecutionUrlWithDns,
  installSsrfContextGuard,
} = loadSsrfGuardModule();

let passed = 0;
function pass(name) {
  passed++;
  console.log(`pass  ${name}`);
}

// ── 1. Negative URL / IP / Scheme Policy ──────────────────────────────────

const ALWAYS_BLOCKED = [
  'http://169.254.169.254/latest/meta-data/',
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://metadata/computeMetadata/v1/',
  'http://instance-data/latest/meta-data/',
  'http://[fd00:ec2::254]/latest/meta-data/',
  'http://[fe80::1]/',
  'http://0xa9fea9fe/latest/meta-data/',
  'http://2852039166/latest/meta-data/',
  'http://[::ffff:169.254.169.254]/latest/meta-data/',
  'http://0.0.0.0:8080/',
  'http://[::]:8080/',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'http://user:pass@erp.example.com/',
];

const prevAllowPrivate = process.env.REPLAY_ALLOW_PRIVATE_HOSTS;
process.env.REPLAY_ALLOW_PRIVATE_HOSTS = 'true';
try {
  for (const url of ALWAYS_BLOCKED) {
    assert.throws(
      () => validateExecutionUrl(url, { isProduction: true, allowLoopback: true }),
      (err) => err instanceof SsrfPolicyError,
      `Expected SsrfPolicyError for ${url}`,
    );
  }
  pass('negative/always-blocked-metadata-and-schemes-even-with-allow-flags');
} finally {
  if (prevAllowPrivate === undefined) delete process.env.REPLAY_ALLOW_PRIVATE_HOSTS;
  else process.env.REPLAY_ALLOW_PRIVATE_HOSTS = prevAllowPrivate;
}

// Loopback policy: blocked in production by default, allowed when FLOWTRACE_ALLOW_LOOPBACK_TARGETS=true
for (const loopbackUrl of ['http://127.0.0.1:3000/', 'http://localhost:3000/', 'http://[::1]:3000/']) {
  assert.throws(
    () => validateExecutionUrl(loopbackUrl, { isProduction: true, allowLoopback: false }),
    (err) => err instanceof SsrfPolicyError,
    `Expected production loopback block for ${loopbackUrl}`,
  );
  const ok = validateExecutionUrl(loopbackUrl, { isProduction: true, allowLoopback: true });
  assert.ok(ok.hostname);
}
pass('negative/production-loopback-blocked-unless-explicitly-enabled');

// ── 2. Positive Enterprise Oracle Fusion Targets ──────────────────────────

const ENTERPRISE_TARGETS = [
  'https://10.24.18.5/fscmUI/faces/FuseWelcome',
  'https://172.16.10.20/fscmUI/faces/AtkHomePageWelcome',
  'https://192.168.50.10/fscmUI/faces/FuseWelcome',
  'https://[fc00::10]/fscmUI',
];

for (const url of ENTERPRISE_TARGETS) {
  const res = validateExecutionUrl(url, { isProduction: true, allowLoopback: false });
  assert.ok(res.hostname);
}
pass('positive/private-enterprise-oracle-fusion-targets-allowed-by-default');

assert.throws(
  () => validateExecutionUrl('https://10.24.18.5/fscmUI', { isProduction: true, blockPrivateTargets: true }),
  (err) => err instanceof SsrfPolicyError,
);
const allowedOverride = validateExecutionUrl('https://10.24.18.5/fscmUI', {
  isProduction: true,
  blockPrivateTargets: true,
  allowedHosts: ['10.24.18.5'],
});
assert.equal(allowedOverride.hostname, '10.24.18.5');
pass('positive/private-targets-respect-blockPrivateTargets-and-allowedHosts');

// ── 3. DNS Rebinding (TOCTOU) Unit Checks ─────────────────────────────────

await assert.rejects(
  () =>
    validateExecutionUrlWithDns('https://rebind.attacker.test/fscmUI', {
      isProduction: true,
      lookupFn: async () => [{ address: '169.254.169.254' }],
    }),
  (err) => err instanceof SsrfPolicyError,
);
await assert.rejects(
  () =>
    validateExecutionUrlWithDns('https://rebind-loopback.attacker.test/', {
      isProduction: true,
      allowLoopback: false,
      lookupFn: async () => [{ address: '127.0.0.1' }],
    }),
  (err) => err instanceof SsrfPolicyError,
);
const enterpriseDnsOk = await validateExecutionUrlWithDns('https://fusion-erp.internal.corp/fscmUI', {
  isProduction: true,
  lookupFn: async () => [{ address: '10.24.18.5' }],
});
assert.equal(enterpriseDnsOk.hostname, 'fusion-erp.internal.corp');
pass('dns/blocks-rebinding-to-metadata-and-loopback-while-allowing-enterprise-rfc1918');

// ── 4. Real Playwright BrowserContext Execution-Boundary Tests ────────────

const server = http.createServer((req, res) => {
  if (req.url === '/ok') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><h1 id="ok">Enterprise OK</h1></body></html>');
    return;
  }
  if (req.url === '/redirect-metadata') {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
    return;
  }
  if (req.url === '/redirect-ok') {
    res.writeHead(302, { Location: '/ok' });
    res.end();
    return;
  }
  if (req.url === '/subresource-ssrf') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`
      <html>
        <body>
          <h1 id="host">Loaded</h1>
          <img src="http://169.254.169.254/latest/meta-data/iam.png" />
          <script>
            fetch('http://metadata.google.internal/computeMetadata/v1/').catch(() => {});
          </script>
        </body>
      </html>
    `);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const origin = `http://127.0.0.1:${port}`;

const browser = await chromium.launch({ headless: true });
try {
  // 4a. Direct metadata navigation, redirect-to-metadata, and subresource SSRF
  const blockedEvents = [];
  const context = await browser.newContext();
  await installSsrfContextGuard(context, {
    isProduction: true,
    allowLoopback: true, // allow local test fixture server, NEVER metadata/link-local
    onBlocked: (ev) => blockedEvents.push(ev),
    log: () => {},
  });

  const page = await context.newPage();

  // Positive: direct load + safe redirect
  await page.goto(`${origin}/redirect-ok`, { waitUntil: 'domcontentloaded' });
  assert.equal(await page.textContent('#ok'), 'Enterprise OK');
  pass('playwright/allows-safe-navigation-and-safe-redirect');

  // Negative: direct metadata navigation
  await assert.rejects(
    () => page.goto('http://169.254.169.254/latest/meta-data/', { timeout: 5000 }),
  );
  assert.ok(
    blockedEvents.some((e) => e.url.includes('169.254.169.254') && e.isRedirect === false),
    'Expected direct metadata navigation to be blocked',
  );
  pass('playwright/blocks-direct-metadata-navigation');

  // Negative: HTTP 302 redirect to metadata
  blockedEvents.length = 0;
  await assert.rejects(
    () => page.goto(`${origin}/redirect-metadata`, { timeout: 5000 }),
  );
  assert.ok(
    blockedEvents.some((e) => e.url.includes('169.254.169.254') && e.isRedirect === true),
    'Expected 302 redirect to metadata to be blocked before following Location',
  );
  pass('playwright/blocks-http-redirect-to-metadata');

  // Negative: subresource SSRF (<img> + fetch()) on a fresh page
  blockedEvents.length = 0;
  const subPage = await context.newPage();
  await subPage.goto(`${origin}/subresource-ssrf`, { waitUntil: 'networkidle' });
  assert.equal(await subPage.textContent('#host'), 'Loaded');
  assert.ok(
    blockedEvents.some((e) => e.url.includes('169.254.169.254')),
    'Expected <img> subresource to 169.254.169.254 to be blocked',
  );
  assert.ok(
    blockedEvents.some((e) => e.url.includes('metadata.google.internal')),
    'Expected fetch() subresource to metadata.google.internal to be blocked',
  );
  pass('playwright/blocks-subresource-img-and-fetch-ssrf');

  await context.close();

  // 4b. DNS rebinding inside Playwright BrowserContext
  const rebindEvents = [];
  const rebindContext = await browser.newContext();
  await installSsrfContextGuard(rebindContext, {
    isProduction: true,
    allowLoopback: false,
    lookupFn: async () => [{ address: '169.254.169.254' }],
    onBlocked: (ev) => rebindEvents.push(ev),
    log: () => {},
  });
  const rebindPage = await rebindContext.newPage();
  await assert.rejects(
    () => rebindPage.goto('http://rebind.attacker.test/', { timeout: 5000 }),
  );
  assert.ok(
    rebindEvents.some((e) => e.url.includes('rebind.attacker.test')),
    'Expected DNS-rebinding hostname to be aborted in Playwright route',
  );
  await rebindContext.close();
  pass('playwright/blocks-dns-rebinding-hostname-before-connect');
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

console.log(`\n${passed}/${passed} SSRF execution-boundary checks passed`);

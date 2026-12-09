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

// DNS failure (ENOTFOUND): split-horizon allowed by default, fail-closed with FLOWTRACE_STRICT_DNS_RESOLUTION=true
const enotfoundLookup = async () => {
  const err = new Error('getaddrinfo ENOTFOUND split-horizon.erp.corp');
  err.code = 'ENOTFOUND';
  throw err;
};
const splitHorizonOk = await validateExecutionUrlWithDns('https://split-horizon.erp.corp/fscmUI', {
  isProduction: true,
  lookupFn: enotfoundLookup,
});
assert.equal(splitHorizonOk.hostname, 'split-horizon.erp.corp');

const prevStrictDns = process.env.FLOWTRACE_STRICT_DNS_RESOLUTION;
process.env.FLOWTRACE_STRICT_DNS_RESOLUTION = 'true';
try {
  await assert.rejects(
    () =>
      validateExecutionUrlWithDns('https://missing.erp.corp/fscmUI', {
        isProduction: true,
        lookupFn: enotfoundLookup,
      }),
    (err) => err instanceof SsrfPolicyError,
  );
} finally {
  if (prevStrictDns === undefined) delete process.env.FLOWTRACE_STRICT_DNS_RESOLUTION;
  else process.env.FLOWTRACE_STRICT_DNS_RESOLUTION = prevStrictDns;
}
pass('dns/enotfound-respects-FLOWTRACE_STRICT_DNS_RESOLUTION');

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
  if (req.url === '/redirect-chain') {
    res.writeHead(302, { Location: '/redirect-metadata' });
    res.end();
    return;
  }
  if (req.url && req.url.startsWith('/redirect-cross-origin?to=')) {
    const dest = new URL(req.url, 'http://127.0.0.1').searchParams.get('to');
    res.writeHead(302, { Location: dest });
    res.end();
    return;
  }
  if (req.url === '/redirect-302-post') {
    res.writeHead(302, { Location: '/echo-method-body' });
    res.end();
    return;
  }
  if (req.url === '/redirect-307-post') {
    res.writeHead(307, { Location: '/echo-method-body' });
    res.end();
    return;
  }
  if (req.url === '/echo-method-body') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        method: req.method,
        body: Buffer.concat(chunks).toString('utf8'),
        authorization: req.headers['authorization'] || null,
        cookie: req.headers['cookie'] || null,
      }));
    });
    return;
  }
  if (req.url === '/echo-post' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'ft_session=ok; Path=/',
        'x-echo-ok': 'true',
      });
      res.end(JSON.stringify({
        method: req.method,
        token: req.headers['x-custom-token'] || null,
        body: JSON.parse(body || '{}'),
      }));
    });
    return;
  }
  if (req.url === '/large-payload') {
    const payload = Buffer.alloc(2 * 1024 * 1024, 'A');
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(payload.length),
    });
    res.end(payload);
    return;
  }
  if (req.url === '/popup-and-iframe-ssrf') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`
      <html>
        <body>
          <h1 id="ready">Ready</h1>
          <iframe src="http://metadata.google.internal/computeMetadata/v1/"></iframe>
          <script>
            window.open('http://169.254.169.254/latest/meta-data/', '_blank');
          </script>
        </body>
      </html>
    `);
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

  // Negative: multi-hop redirect chain (/redirect-chain -> /redirect-metadata -> 169.254.169.254)
  blockedEvents.length = 0;
  const chainPage = await context.newPage();
  await assert.rejects(
    () => chainPage.goto(`${origin}/redirect-chain`, { timeout: 5000 }),
  );
  assert.ok(
    blockedEvents.some((e) => e.url.includes('169.254.169.254') && e.isRedirect === true),
    'Expected multi-hop redirect chain to 169.254.169.254 to be blocked',
  );
  pass('playwright/blocks-multi-hop-redirect-chain-to-metadata');

  // Negative: popup (window.open) + iframe SSRF interception across BrowserContext
  blockedEvents.length = 0;
  const popupHostPage = await context.newPage();
  await popupHostPage.goto(`${origin}/popup-and-iframe-ssrf`, { waitUntil: 'networkidle' });
  assert.equal(await popupHostPage.textContent('#ready'), 'Ready');
  assert.ok(
    blockedEvents.some((e) => e.url.includes('metadata.google.internal')),
    'Expected <iframe> SSRF to metadata.google.internal to be blocked',
  );
  assert.ok(
    blockedEvents.some((e) => e.url.includes('169.254.169.254')),
    'Expected popup window.open SSRF to 169.254.169.254 to be blocked',
  );
  pass('playwright/blocks-popup-and-iframe-ssrf');

  // Positive: POST method, custom header, JSON body, response headers, and Set-Cookie preservation
  const postPage = await context.newPage();
  await postPage.goto(`${origin}/ok`, { waitUntil: 'domcontentloaded' });
  const postResult = await postPage.evaluate(async (targetOrigin) => {
    const res = await fetch(`${targetOrigin}/echo-post`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-custom-token': 'abc123',
      },
      body: JSON.stringify({ invoice: 'INV-42' }),
    });
    return {
      status: res.status,
      echoHeader: res.headers.get('x-echo-ok'),
      json: await res.json(),
      cookie: document.cookie,
    };
  }, origin);
  assert.equal(postResult.status, 200);
  assert.equal(postResult.echoHeader, 'true');
  assert.deepEqual(postResult.json, {
    method: 'POST',
    token: 'abc123',
    body: { invoice: 'INV-42' },
  });
  assert.ok(postResult.cookie.includes('ft_session=ok'), 'Expected Set-Cookie to be preserved');
  pass('playwright/preserves-post-method-body-headers-and-cookies');

  // Positive: large 2 MB response delivery intact
  const largeLen = await postPage.evaluate(async (targetOrigin) => {
    const res = await fetch(`${targetOrigin}/large-payload`);
    const buf = await res.arrayBuffer();
    return buf.byteLength;
  }, origin);
  assert.equal(largeLen, 2 * 1024 * 1024);
  pass('playwright/delivers-large-2mb-response-intact');

  // AUD-03: 302 POST -> GET clears body, while 307 POST preserves method & body
  const postRedirectResults = await postPage.evaluate(async (targetOrigin) => {
    const r302 = await fetch(`${targetOrigin}/redirect-302-post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer same-origin-secret' },
      body: JSON.stringify({ step: '302' }),
    }).then((r) => r.json());
    const r307 = await fetch(`${targetOrigin}/redirect-307-post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer same-origin-secret' },
      body: JSON.stringify({ step: '307' }),
    }).then((r) => r.json());
    return { r302, r307 };
  }, origin);
  assert.equal(postRedirectResults.r302.method, 'GET');
  assert.equal(postRedirectResults.r302.body, '');
  assert.equal(postRedirectResults.r302.authorization, 'Bearer same-origin-secret');
  assert.equal(postRedirectResults.r307.method, 'POST');
  assert.equal(postRedirectResults.r307.body, JSON.stringify({ step: '307' }));
  pass('playwright/302-post-downgrades-to-get-and-307-preserves-post-body');

  await context.close();

  // AUD-03: Cross-origin redirect strips Authorization and Cookie, and maxResponseBytes blocks oversized payloads
  const crossServer = http.createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    });
    res.end(JSON.stringify({
      authorization: req.headers['authorization'] || null,
      cookie: req.headers['cookie'] || null,
      xApiKey: req.headers['x-api-key'] || null,
    }));
  });
  await new Promise((resolve) => crossServer.listen(0, '127.0.0.1', resolve));
  const crossPort = crossServer.address().port;

  const capEvents = [];
  const capContext = await browser.newContext();
  await installSsrfContextGuard(capContext, {
    isProduction: true,
    allowLoopback: true,
    maxResponseBytes: 1024 * 1024, // 1 MiB cap for test
    onBlocked: (ev) => capEvents.push(ev),
    log: () => {},
  });
  const capPage = await capContext.newPage();
  await capPage.goto(`${origin}/ok`, { waitUntil: 'domcontentloaded' });
  const crossHeaders = await capPage.evaluate(async ({ targetOrigin, targetCrossPort }) => {
    const dest = encodeURIComponent(`http://127.0.0.1:${targetCrossPort}/echo`);
    const res = await fetch(`${targetOrigin}/redirect-cross-origin?to=${dest}`, {
      headers: { authorization: 'Bearer top-secret', 'x-api-key': 'secret-key' },
    });
    return { status: res.status, json: await res.json() };
  }, { targetOrigin: origin, targetCrossPort: crossPort });
  assert.equal(crossHeaders.status, 200);
  assert.equal(crossHeaders.json.authorization, null);
  assert.equal(crossHeaders.json.xApiKey, null);
  pass('playwright/cross-origin-redirect-strips-sensitive-headers');

  // Also test maxResponseBytes blocking 2 MB /large-payload
  await assert.rejects(() => capPage.evaluate(async (o) => fetch(`${o}/large-payload`), origin));
  assert.ok(
    capEvents.some((e) => e.url.includes('/large-payload') && e.reason.includes('exceeded limit')),
    'Expected oversized response > maxResponseBytes to be aborted',
  );
  await capContext.close();
  await new Promise((resolve) => crossServer.close(resolve));
  pass('playwright/max-response-bytes-bounds-proxy-memory');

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

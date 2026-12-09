import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildReportModel, normalizeRunStatus, sanitizeUrl } = require('../src/reporting/reportModel');
const {
  resolveContainedScreenshotPath,
  prepareEvidenceManifest,
  publishReportArtifacts,
  EVIDENCE_STATES,
} = require('../src/reporting/reportEvidence');
const ReportGenerator = require('../src/reporting/reportGenerator');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`pass  ${name}`);
}

// 1. Canonical status preservation & R14 no fabricated defaults
for (const s of ['PASSED', 'FAILED', 'ERRORED', 'TIMED_OUT', 'CANCELLED']) {
  assert.equal(normalizeRunStatus(s), s);
}
assert.equal(normalizeRunStatus('UNKNOWN_STATUS'), 'UNKNOWN');

const sparseModel = buildReportModel({
  executionId: 'exec-sparse',
  runId: 'run-sparse',
  status: 'FAILED',
  results: [
    { stepIndex: 0, action: 'click', description: 'Unknown status step' },
    { stepIndex: 1, action: 'click', description: 'Passed step', status: 'passed', durationMs: 250 },
    { stepIndex: 2, action: 'click', description: 'Unexecuted step', status: 'unexecuted', durationMs: 0 },
  ],
});
assert.equal(sparseModel.steps[0].status, 'unknown', 'R14: unknown status must not default to passed');
assert.equal(sparseModel.steps[2].durationLabel, '—', 'R12: unexecuted step has no duration');
assert.equal(sparseModel.run.triggerType, '—', 'R14: no fabricated Manual trigger');
assert.equal(sparseModel.run.browser, '—', 'R14: no fabricated Chromium browser');
assert.equal(sparseModel.run.protocolVersion, '—', 'R14: no fabricated Protocol 2.0');
assert.equal(sparseModel.metrics.plannedSteps, 3);
assert.equal(sparseModel.metrics.executedSteps, 2, 'R06: unexecuted excluded from executedSteps');
assert.equal(sparseModel.metrics.unexecutedCount, 1);
assert.equal(sparseModel.slowestSteps.length, 1, 'R09: unexecuted excluded from slowestSteps');
pass('reportV2/R06-R14-accuracy-and-no-fabricated-defaults');

// 2. R22 Secret redaction at ReportModel boundary (URLs, outputs, params, locators, errors)
const cleanUrl = sanitizeUrl('https://user:pass123@erp.example.com/fscmUI?token=abc&org=us1&api_key=xyz');
assert.equal(cleanUrl.includes('pass123'), false);
assert.equal(cleanUrl.includes('abc'), false);
assert.equal(cleanUrl.includes('xyz'), false);
assert.equal(cleanUrl.includes('org=us1'), true);

const model = buildReportModel({
  executionId: 'exec-1',
  runId: 'run-1',
  status: 'PASSED',
  outputs: { poNumber: 'PO-1', bearerToken: 'secret-val', nested: { cookie: 'sid=123' } },
  scriptParameters: [{ key: 'erpPassword', value: 'p@ss' }, { key: 'bu', value: 'US1' }],
  errorMessage: 'Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9',
  results: [
    {
      stepIndex: 0,
      action: 'fill',
      description: 'Enter Password',
      value: 'secret123',
      originalLocator: 'input[name="password"][value="secret123"]',
      status: 'passed',
      durationMs: 120,
    },
  ],
});
assert.equal(model.outputs.find(([k]) => k === 'bearerToken')[1], '[REDACTED]');
assert.equal(model.outputs.find(([k]) => k === 'nested')[1].cookie, '[REDACTED]');
assert.equal(model.parameters.find((p) => p.key === 'erpPassword').value, '[REDACTED]');
assert.equal(model.parameters.find((p) => p.key === 'bu').value, 'US1');
assert.equal(model.run.errorMessage.includes('eyJhbGciOiJIUzI1NiJ9'), false);
assert.equal(model.steps[0].value, '[REDACTED]');
assert.equal(model.steps[0].originalLocator.includes('secret123'), false);
pass('reportV2/R22-redacts-urls-outputs-params-locators-errors');

// 3. R21 Screenshot path containment & R16/R17 severity + evidence states
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-v2-chk-'));
try {
  const shotDir = path.join(tmpDir, 'shots');
  fs.mkdirSync(shotDir, { recursive: true });
  assert.equal(resolveContainedScreenshotPath(shotDir, '../escape.png').reason, 'path_traversal');
  assert.equal(resolveContainedScreenshotPath(shotDir, 'C:\\Windows\\win.ini').reason, 'unsafe_path');

  // Identical bytes shared by a passing step and a failed step -> severity MUST be FAILED (R16)
  const pngStub = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(path.join(shotDir, 'shared.png'), pngStub);
  const sevModel = buildReportModel({
    executionId: 'exec-sev',
    runId: 'run-sev',
    status: 'FAILED',
    results: [
      { stepIndex: 0, action: 'click', description: 'Step 1 ok', status: 'passed', durationMs: 100, screenshotFile: 'shared.png' },
      { stepIndex: 1, action: 'click', description: 'Step 2 fail', status: 'failed', error: 'Boom', durationMs: 200, screenshotFile: 'shared.png' },
      { stepIndex: 2, action: 'click', description: 'Step 3 skip', status: 'unexecuted', screenshotFile: 'step_2.png' },
    ],
  });
  const manifest = await prepareEvidenceManifest(sevModel, shotDir, { screenshotMode: 'all-deduplicated' });
  assert.equal(manifest.uniqueImages.length, 1);
  assert.equal(manifest.uniqueImages[0].severity, 'FAILED', 'R16: shared screenshot preserves FAILED severity');
  assert.equal(manifest.counts.notApplicable, 1, 'R17: unexecuted step is Not applicable, not missing');
  assert.equal(manifest.counts.missingExpected, 0);
  pass('reportV2/R16-R17-R21-containment-severity-and-evidence-states');

  // 4. Compact profile & TIMED_OUT PDF generation
  const gen = new ReportGenerator('exec-chk', 'run-chk', 'CHK-01', tmpDir);
  const out = await gen.generateV2PDFReport({
    executionId: 'exec-chk',
    runId: 'run-chk',
    scriptCode: 'CHK-01',
    scriptName: 'Unicode & Missing Screenshot Check — 日本語 / €100',
    status: 'TIMED_OUT',
    results: [
      { stepIndex: 0, action: 'navigate', description: 'Open URL', status: 'passed', durationMs: 300 },
      { stepIndex: 1, action: 'click', description: 'Submit Order', status: 'failed', error: 'Timed out', durationMs: 30000 },
    ],
  }, { profile: 'compact' });
  assert.ok(fs.existsSync(out.pdfPath));
  assert.ok(out.sizeBytes > 1000);
  assert.equal(out.model.run.status, 'TIMED_OUT');
  pass('reportV2/generates-compact-pdf-with-missing-screenshots-and-timed-out');

  // 5. R23/R24 Fail-closed uploadTarget + conditional cleanup
  const failDir = path.join(tmpDir, 'keep-on-fail');
  fs.mkdirSync(failDir, { recursive: true });
  const failPdf = path.join(failDir, 'test.pdf');
  fs.writeFileSync(failPdf, '%PDF-1.3\n%%EOF');

  await assert.rejects(() =>
    publishReportArtifacts({
      pdfPath: failPdf,
      runId: 'run-chk',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 'invalid-target',
    }),
  );

  const failPub = await publishReportArtifacts({
    pdfPath: failPdf,
    runId: 'run-chk',
    executionToken: 'tok',
    controlPlaneUrl: 'http://127.0.0.1:1',
    uploadTarget: 'control-plane',
    cleanupDir: failDir,
  });
  assert.equal(failPub.cleanedUp, false);
  assert.equal(fs.existsSync(failDir), true);
  pass('reportV2/R23-R24-fail-closed-upload-target-and-retains-on-failure');

  // 6. R30 Immutable evidence counts + R32 Named destinations & GoTo link verification + R37 Partial step reconciliation
  const r3ShotDir = path.join(tmpDir, 'exec-r3');
  fs.mkdirSync(r3ShotDir, { recursive: true });
  fs.writeFileSync(path.join(r3ShotDir, 'img_a.png'), pngStub);
  fs.writeFileSync(path.join(r3ShotDir, 'img_b.png'), Buffer.concat([pngStub, Buffer.from('\x00')]));

  const planned180 = Array.from({ length: 180 }, (_, i) => ({
    stepIndex: i,
    action: i % 2 === 0 ? 'click' : 'fill',
    description: `Planned step ${i + 1}`,
    phase: i < 60 ? 'Phase 1' : i < 120 ? 'Phase 2' : 'Phase 3',
  }));
  const actual45 = Array.from({ length: 45 }, (_, i) => ({
    stepIndex: i,
    action: i % 2 === 0 ? 'click' : 'fill',
    description: `Planned step ${i + 1}`,
    phase: 'Phase 1',
    status: i === 44 ? 'failed' : 'passed',
    durationMs: 250,
    screenshotFile: i % 2 === 0 ? 'img_a.png' : 'img_b.png',
    targetRect: i === 1 ? { x: 10, y: 10, width: 40, height: 20 } : undefined,
  }));

  const genR3 = new ReportGenerator('exec-r3', 'run-r3', 'R3-CHK', tmpDir);
  const t0 = Date.now();
  const outR3 = await genR3.generateV2PDFReport({
    executionId: 'exec-r3',
    runId: 'run-r3',
    scriptCode: 'R3-CHK',
    scriptName: 'Round 3 Verification Run',
    status: 'FAILED',
    environmentUrl: 'https://very-long-enterprise-host.example.com/fscmUI/faces/FuseWelcome?org=VisionOperations&mode=test&cluster=us-west-2',
    plannedSteps: planned180,
    results: actual45,
  });
  const genMs = Date.now() - t0;
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

  // R37 assertions
  assert.equal(outR3.model.metrics.plannedSteps, 180);
  assert.equal(outR3.model.metrics.executedSteps, 45);
  assert.equal(outR3.model.metrics.unexecutedCount, 135);
  assert.equal(outR3.model.steps.length, 180);
  assert.equal(outR3.model.steps[179].status, 'unexecuted');

  // R30 assertions
  assert.equal(outR3.manifest.counts.distinctImages, 2);
  assert.equal(outR3.manifest.counts.stepsWithEvidence, 45);
  assert.equal(outR3.manifest.counts.duplicateReferences, 43);

  // R32 PDF /GoTo -> /Dests verification
  const pdfText = fs.readFileSync(outR3.pdfPath).toString('latin1');
  const destMatches = new Set([...pdfText.matchAll(/\(([a-zA-Z0-9_-]+)\)\s+\[\d+\s+\d+\s+R\s+\/XYZ/g)].map((m) => m[1]));
  const gotoMatches = new Set([...pdfText.matchAll(/\/S\s+\/GoTo\s+\/D\s+\(([^)]+)\)/g)].map((m) => m[1]));
  assert.ok(destMatches.has('section_evidence'), 'R32: section_evidence named destination exists');
  assert.ok(destMatches.has('section_step_details'), 'R32: section_step_details named destination exists');
  assert.ok(gotoMatches.size > 0, 'R32: PDF contains /GoTo links');
  for (const target of gotoMatches) {
    assert.ok(destMatches.has(target), `R32: /GoTo target "${target}" exists in /Dests`);
  }

  // R29 key-value grid non-overlapping Y check
  const layout = require('../src/reporting/reportLayout');
  const PDFDocument = require('pdfkit');
  const probeDoc = new PDFDocument({ size: 'A4', margin: 0 });
  const endY = layout.drawKeyValueGrid(
    probeDoc,
    [
      ['Target URL', 'https://fa-prod-mirror-uswest2-cluster-a.oraclecloud.example.com/fscmUI/faces/FuseWelcome?fndGlobalItemNodeId=itemNode_payables_invoices&sessionLocale=en-US&orgUnit=VisionOperationsUS1'],
      ['Wall-Clock / Step Sum', '8m 42s total · 4m 10s steps'],
    ],
    100,
  );
  assert.ok(endY > 155, `R29: wrapped Target URL expands grid height cleanly (endY=${endY})`);
  assert.ok(genMs < 15000, `Performance: 180-step PDF generated in ${genMs}ms`);
  console.log(`info  180-step R3 PDF: ${outR3.pageCount} pages, ${genMs}ms, RSS ${rssMb}MB, ${gotoMatches.size} verified /GoTo links`);
  pass('reportV2/R29-R30-R32-R37-destinations-counts-reconciliation-and-perf');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed} PDF Report V2 checks passed`);

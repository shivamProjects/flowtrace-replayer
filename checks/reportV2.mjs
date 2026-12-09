import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildReportModel, normalizeRunStatus, sanitizeUrl } = require('../src/reporting/reportModel');
const {
  resolveContainedScreenshotPath,
  prepareEvidenceManifest,
  publishReportArtifacts,
  flushPublicationSpool,
  pruneExpiredDevArtifacts,
  writeAttemptMarker,
  getTotalRecoveryBytes,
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
assert.equal(sparseModel.metrics.executedSteps, 1, 'R37-A: unknown and unexecuted excluded from executedSteps');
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

  // 7. R37-A Stable stepId reconciliation & duplicate stepIndex handling
  const idReconciled = buildReportModel({
    executionId: 'exec-r37a',
    runId: 'run-r37a',
    status: 'FAILED',
    plannedSteps: [
      { stepId: 'st-a', stepIndex: 0, action: 'click', description: 'Step A', status: 'passed' },
      { stepId: 'st-b', stepIndex: 1, action: 'click', description: 'Step B', status: 'passed' },
    ],
    results: [
      { stepId: 'st-a', stepIndex: 0, status: 'passed', durationMs: 100 },
      { stepId: 'st-a', stepIndex: 0, status: 'failed', durationMs: 150, error: 'Retry failed' },
    ],
  });
  assert.equal(idReconciled.steps[1].status, 'unexecuted', 'R37-A: stale planned status must not count as executed');
  assert.equal(idReconciled.metrics.executedSteps, 1);
  pass('reportV2/R37-A-stable-id-and-stale-planned-status');

  // 8. R39 Generated-PDF text extraction across all 3 profiles (Compact, Standard, Audit)
  //    + R43/R44/R45/R46/R47 assertions
  function extractPdfText(pdfBuffer) {
    const raw = pdfBuffer.toString('latin1');
    const chunks = [raw];
    const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let m;
    while ((m = streamRe.exec(raw)) !== null) {
      const buf = Buffer.from(m[1], 'latin1');
      try {
        chunks.push(zlib.inflateSync(buf).toString('latin1'));
      } catch {
        // Non-compressed stream
      }
    }
    const combined = chunks.join('\n');
    const decodedHex = [];
    for (const hm of combined.matchAll(/<([0-9A-Fa-f]{4,})>\s*Tj/g)) {
      const hex = hm[1];
      let out = '';
      for (let i = 0; i < hex.length; i += 2) {
        out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
      }
      decodedHex.push(out);
    }
    for (const tjm of combined.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
      let line = '';
      for (const part of tjm[1].matchAll(/\(([^)\\]*(?:\\.[^)\\]*)*)\)|<([0-9A-Fa-f]+)>/g)) {
        if (part[1] !== undefined) {
          line += part[1].replace(/\\([()\\])/g, '$1');
        } else if (part[2] !== undefined) {
          for (let i = 0; i < part[2].length; i += 2) {
            line += String.fromCharCode(parseInt(part[2].slice(i, i + 2), 16));
          }
        }
      }
      if (line) decodedHex.push(line);
    }
    return combined + '\n' + decodedHex.join('\n');
  }

  const secretA = 'UltraSecretFusionPass99';
  const secretB = 'InputTypeSecretValue42';
  const secretC = 'BearerSecretTokenValue88';
  for (const profileName of ['compact', 'standard', 'audit']) {
    const execId = `exec-r39-${profileName}`;
    const pShotDir = path.join(tmpDir, execId);
    fs.mkdirSync(pShotDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(path.join(pShotDir, `s${i}.png`), Buffer.concat([pngStub, Buffer.from([i])]));
    }
    const genP = new ReportGenerator(execId, `run-r39-${profileName}`, 'SEC-01', tmpDir);
    const outP = await genP.generateV2PDFReport({
      executionId: `exec-r39-${profileName}`,
      runId: `run-r39-${profileName}`,
      scriptCode: 'SEC-01',
      scriptName: `Secret Redaction Check (${profileName})`,
      status: 'FAILED',
      environmentUrl: `https://erp.example.com/app?token=${secretC}`,
      outputs: { apiToken: secretC, invoiceId: 'INV-100' },
      scriptParameters: [{ key: 'erpPassword', value: secretA }],
      auditTrail: [{ timestamp: '2026-12-09T12:00:00Z', username: 'qa', action: 'Executed run' }],
      results: Array.from({ length: 18 }, (_, i) => ({
        stepIndex: i,
        action: 'fill',
        description: i === 2 ? 'Procurement step 3' : `Step ${i + 1}`,
        inputType: i === 3 ? 'password' : 'text',
        value: i === 2 ? secretA : i === 3 ? secretB : `val-${i}`,
        status: i === 4 ? 'failed' : 'passed',
        error: i === 4 ? `Failed with Bearer ${secretC}` : undefined,
        originalLocator: i === 4 ? `input[name="password"][value="${secretA}"]` : undefined,
        targetRect: i === 0 ? { x: 10, y: 10, width: 30, height: 20 } : undefined,
        durationMs: 200,
        screenshotFile: `s${i % 4}.png`,
      })),
    }, { profile: profileName });

    const extracted = extractPdfText(fs.readFileSync(outP.pdfPath));
    assert.equal(extracted.includes(secretA), false, `R39 (${profileName}): secretA must not appear in PDF`);
    assert.equal(extracted.includes(secretB), false, `R39 (${profileName}): secretB must not appear in PDF`);
    assert.equal(extracted.includes(secretC), false, `R39 (${profileName}): secretC must not appear in PDF`);
    assert.equal(outP.manifest.uniqueImages.every((u) => !u.targetCrop), true, 'R45: target crop disabled by default');

    const rawP = fs.readFileSync(outP.pdfPath).toString('latin1');
    const destP = new Set([...rawP.matchAll(/\(([a-zA-Z0-9_-]+)\)\s+\[\d+\s+\d+\s+R\s+\/XYZ/g)].map((m) => m[1]));
    const gotoP = new Set([...rawP.matchAll(/\/S\s+\/GoTo\s+\/D\s+\(([^)]+)\)/g)].map((m) => m[1]));
    for (const t of gotoP) {
      assert.ok(destP.has(t), `R32/R43 (${profileName}): /GoTo target "${t}" exists in /Dests`);
    }
    if (profileName === 'compact') {
      assert.ok(extracted.includes('Omitted'), 'R46-A: Compact profile labels excluded evidence as Omitted');
      assert.equal(extracted.includes('EXCLUDE\nD'), false, 'R46-A: Compact label must not wrap mid-word');
    }
    if (profileName === 'audit') {
      assert.ok(destP.has('section_evidence_index'), 'R44: Shared evidence reference index exists');
    }
  }

  // 9. Dual-artifact PDF + JSON generation & reconciliation
  const dualGen = new ReportGenerator('exec-dual', 'run-dual', 'DUAL-01', tmpDir);
  const dualShotDir = path.join(tmpDir, 'exec-dual');
  fs.mkdirSync(dualShotDir, { recursive: true });
  fs.writeFileSync(path.join(dualShotDir, 'd0.png'), pngStub);
  const dualOut = await dualGen.generateExecutionReports({
    executionId: 'exec-dual',
    runId: 'run-dual',
    scriptCode: 'DUAL-01',
    scriptName: 'Dual Artifact Reconciliation',
    status: 'PASSED',
    duration: 4200,
    scriptParameters: [{ key: 'erpPassword', value: 'DualSecret99!' }],
    outputs: { orderNumber: 'PO-9988' },
    results: [
      {
        stepIndex: 0,
        action: 'click',
        description: 'Select Business Unit',
        status: 'passed',
        healed: true,
        originalLocator: '#volatile-1',
        recoveredLocator: 'role=combobox[name="Business Unit"]',
        healStrategy: 'ACCESSIBLE_NAME',
        durationMs: 1200,
        screenshotFile: 'd0.png',
      },
      {
        stepIndex: 1,
        action: 'fill',
        description: 'Step 2',
        value: 'DualSecret99!',
        status: 'passed',
        durationMs: 300,
        screenshotFile: 'd0.png',
      },
    ],
  }, { profile: 'standard' });

  const dualPdfText = extractPdfText(fs.readFileSync(dualOut.pdf.pdfPath));
  const dualJsonRaw = fs.readFileSync(dualOut.json.jsonPath, 'utf8');
  assert.equal(dualPdfText.includes('Technical Metadata & Evidence Inventory'), false, 'Dual-spec: no standalone Technical Metadata section in PDF');
  assert.equal(dualPdfText.includes('Evidence Hash Manifest'), false, 'Dual-spec: no hash manifest in Standard PDF');
  assert.equal(dualPdfText.includes('#volatile-1'), false, 'Dual-spec: raw locators omitted from Standard PDF');
  assert.equal(dualPdfText.includes('DualSecret99!'), false, 'Dual-spec: no secret canary in PDF');
  assert.equal(dualJsonRaw.includes('DualSecret99!'), false, 'Dual-spec: no secret canary in JSON');
  assert.equal(dualOut.json.diagnostics.integrity.pdfChecksum, dualOut.pdf.sha256, 'Dual-spec: JSON integrity.pdfChecksum matches finalized PDF SHA-256');
  assert.equal(dualOut.json.diagnostics.summary.plannedSteps, dualOut.pdf.model.metrics.plannedSteps);
  assert.equal(dualOut.json.diagnostics.summary.healedSteps, 1);
  assert.equal(dualOut.json.diagnostics.healing[0].originalLocator, '#volatile-1');
  assert.ok(/^[0-9a-f]{64}$/.test(dualOut.json.diagnostics.evidence.items[0].sha256), 'Dual-spec: full 64-hex SHA-256 in JSON');
  assert.equal(dualOut.json.diagnostics.runtime.browser.version, null, 'Dual-spec: unknown browser version stays null');
  pass('reportV2/dual-artifact-pdf-and-json-reconciliation');

  // R39-A: Compact profile WITHOUT scriptParameters still redacts conservative password-like step values
  const compactNoParamsGen = new ReportGenerator('exec-r39-noparams', 'run-r39-noparams', 'SEC-02', tmpDir);
  const compactNoParamsOut = await compactNoParamsGen.generateV2PDFReport({
    executionId: 'exec-r39-noparams',
    runId: 'run-r39-noparams',
    scriptCode: 'SEC-02',
    scriptName: 'Compact No-Params Redaction Check',
    status: 'PASSED',
    results: [
      { stepIndex: 0, action: 'fill', description: 'Procurement step 3', value: 'SuperSecretPassword!', status: 'passed', durationMs: 100 },
      { stepIndex: 1, action: 'fill', description: 'Generic step', inputType: 'password', value: 'MyRawPass987', status: 'passed', durationMs: 100 },
    ],
  }, { profile: 'compact' });
  const compactNoParamsText = extractPdfText(fs.readFileSync(compactNoParamsOut.pdfPath));
  assert.equal(compactNoParamsText.includes('SuperSecretPassword!'), false, 'R39-A: SuperSecretPassword! must be redacted in Compact without scriptParameters');
  assert.equal(compactNoParamsText.includes('MyRawPass987'), false, 'R39-A: inputType=password must be redacted in Compact');
  pass('reportV2/R39-A-R46-A-R47-A-compact-no-params-omitted-and-full-hash');

  // 10. R38: Compact JSON independence + R2/Control Plane dual publication, spooling, fencing & env retention
  const compactDual = await dualGen.generateExecutionReports({
    executionId: 'exec-dual',
    runId: 'run-compact-json',
    scriptCode: 'COMP-01',
    scriptName: 'Compact JSON Completeness',
    status: 'PASSED',
    results: Array.from({ length: 6 }, (_, i) => ({
      stepIndex: i,
      action: 'click',
      description: `Step ${i + 1}`,
      status: 'passed',
      durationMs: 100,
      screenshotFile: 'd0.png',
    })),
  }, { profile: 'compact' });
  assert.equal(compactDual.json.diagnostics.evidence.items.length, 1, 'R38: Compact JSON retains captured evidence even when PDF omits middle steps');
  assert.equal(compactDual.json.diagnostics.evidence.summary.stepsWithEvidence, 6);
  assert.ok(/^[0-9a-f]{64}$/.test(compactDual.json.diagnostics.evidence.items[0].sha256));

  const pubRoot = path.join(tmpDir, 'attempt-pub-1');
  const spoolRoot = path.join(tmpDir, 'spool');
  fs.mkdirSync(pubRoot, { recursive: true });
  const pPdf = path.join(pubRoot, 'execution-report.pdf');
  const pJson = path.join(pubRoot, 'execution-details.json');
  fs.writeFileSync(pPdf, '%PDF-1.3\n%%EOF');
  fs.writeFileSync(pJson, JSON.stringify({ schemaVersion: '1.0' }));

  const { loadRuntimeConfig } = require('../src/config/runtimeConfig');
  const prodPolicy = loadRuntimeConfig({ NODE_ENV: 'production' }).artifactPolicy;
  const devPolicy = loadRuntimeConfig({ NODE_ENV: 'development' }).artifactPolicy;

  const mockS3Keys = [];
  const mockS3 = {
    async uploadFile(_fp, key) {
      mockS3Keys.push(key);
      return { key, bucket: 'flowtrace-test', etag: '"abc123"' };
    },
    async verifyObjectChecksum(_key, expectedSha256) {
      return { ok: true, remoteSha256: expectedSha256, bytes: 100 };
    },
  };

  // 10a. Partial failure (R2 upload succeeds, Control Plane registration fails) -> retains local dir & spools without token
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => null });
    const partialPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'ephemeral-jwt-secret-never-spool',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      spoolDir: spoolRoot,
      s3Helper: mockS3,
    });
    assert.equal(partialPub.cleanedUp, false, 'R38: registration failure blocks cleanup');
    assert.equal(partialPub.spooled, true, 'R38: failed publication writes durable spool');
    assert.equal(fs.existsSync(pubRoot), true);
    assert.ok(mockS3Keys.includes('org-9/run-pub-1/report/attempts/2/execution-report.pdf'));
    assert.ok(mockS3Keys.includes('org-9/run-pub-1/report/attempts/2/execution-details.json'));

    // R38-B: Spool file must NEVER persist executionToken in plaintext
    const spoolFiles = fs.readdirSync(spoolRoot).filter((f) => f.endsWith('.json'));
    assert.equal(spoolFiles.length, 1);
    const spoolRaw = fs.readFileSync(path.join(spoolRoot, spoolFiles[0]), 'utf8');
    assert.equal(spoolRaw.includes('ephemeral-jwt-secret-never-spool'), false, 'R38-B: spool must not persist executionToken');
    assert.ok(getTotalRecoveryBytes(spoolRoot, tmpDir) >= fs.statSync(pPdf).size, 'R38-E: recovery byte counter includes payload bytes');
    // R38-E1: orphaned & deadletter directories are counted in recovery bytes unless marked active
    const orphanDir = path.join(tmpDir, 'orphan-crash-dir');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'orphan.bin'), Buffer.alloc(4096, 1));
    assert.ok(
      getTotalRecoveryBytes(spoolRoot, tmpDir) >= fs.statSync(pPdf).size + 4096,
      'R38-E1: orphaned dir counted in total recovery bytes',
    );
    assert.ok(
      getTotalRecoveryBytes(spoolRoot, tmpDir, [orphanDir]) < getTotalRecoveryBytes(spoolRoot, tmpDir),
      'R38-E1: active dir excluded from recovery bytes',
    );
    fs.rmSync(orphanDir, { recursive: true, force: true });

    // 10a-2. R38-A: Missing remote sha256 in production Control Plane response fails closed
    globalThis.fetch = async () => ({ ok: true, status: 201, json: async () => ({ artifact: { id: 'art-no-hash' } }) });
    const missingHashPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      s3Helper: mockS3,
    });
    assert.equal(missingHashPub.cleanedUp, false, 'R38-A: missing remote sha256 fails closed in production');

    // 10b. Development mode + both succeed with sha256 -> retains local directory
    globalThis.fetch = async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      assert.equal(opts.headers['x-attempt-count'], '2', 'R38-C: x-attempt-count header sent');
      return { ok: true, status: 201, json: async () => ({ artifact: { id: 'art-1', sha256: parsed.sha256 } }) };
    };
    const devPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: devPolicy,
      cleanupDir: pubRoot,
      spoolDir: spoolRoot,
      s3Helper: mockS3,
    });
    assert.equal(devPub.cleanedUp, false, 'R38: development mode retains local artifacts');
    assert.equal(fs.existsSync(pubRoot), true);

    // 10b-2. Spool recovery flushes pending entry using workerApiKey (no stored token)
    const flushRes = await flushPublicationSpool({
      spoolDir: spoolRoot,
      artifactPolicy: { ...prodPolicy, cleanupAfterPublication: false },
      workerApiKey: 'ft_live_worker_recovery_key',
      s3Helper: mockS3,
      forceRetryNow: true,
    });
    assert.equal(flushRes.flushed, 1, 'R38-03/R38-B: spool recovery flushes spooled publication with workerApiKey');

    // 10c. Fenced mid-flight -> aborts without cleanup
    let calls = 0;
    const midFencedPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      checkFenced: () => {
        calls += 1;
        return calls > 2;
      },
      s3Helper: mockS3,
    });
    assert.equal(midFencedPub.fenced, true, 'R38-05: dynamic checkFenced aborts mid-flight');
    assert.equal(midFencedPub.cleanedUp, false);
    assert.equal(fs.existsSync(pubRoot), true);

    // 10c-2. requireBothReports rejects missing jsonPath
    const missingJsonPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: null,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      requireBothReports: true,
      s3Helper: mockS3,
    });
    assert.equal(missingJsonPub.cleanedUp, false, 'R38-06: requireBothReports fails closed when jsonPath missing');

    // 10c-3. Remote checksum mismatch blocks cleanup
    const badS3 = {
      uploadFile: async (fp, key) => ({ key, bucket: 'flowtrace-test', etag: '"abc"' }),
      verifyObjectChecksum: async () => ({ ok: false, remoteSha256: '0'.repeat(64), bytes: 10 }),
    };
    const badVerifyPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      s3Helper: badS3,
    });
    assert.equal(badVerifyPub.cleanedUp, false, 'R38-04: checksum mismatch blocks cleanup');

    // 10c-4. Attempt marker mismatch protects concurrent attempt dir
    writeAttemptMarker(pubRoot, { runId: 'run-pub-1', attemptId: 99, orgId: 'org-9' });
    const mismatchAttemptPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      s3Helper: mockS3,
    });
    assert.equal(mismatchAttemptPub.cleanedUp, false, 'R38-12: attempt marker mismatch prevents cross-attempt cleanup');
    assert.equal(fs.existsSync(pubRoot), true);

    // 10d. Matching attempt marker + Production mode + both succeed -> cleans up attempt directory
    writeAttemptMarker(pubRoot, { runId: 'run-pub-1', attemptId: 2, orgId: 'org-9' });
    const prodPub = await publishReportArtifacts({
      pdfPath: pPdf,
      jsonPath: pJson,
      runId: 'run-pub-1',
      attemptId: 2,
      orgId: 'org-9',
      executionToken: 'tok',
      controlPlaneUrl: 'http://127.0.0.1:1',
      uploadTarget: 's3',
      artifactPolicy: prodPolicy,
      cleanupDir: pubRoot,
      s3Helper: mockS3,
    });
    assert.equal(prodPub.cleanedUp, true, 'R38: production mode deletes attempt dir after verified publication');
    assert.equal(fs.existsSync(pubRoot), false);

    // 10e. 72h dev TTL pruning
    const devPruneBase = path.join(tmpDir, 'dev-prune');
    const oldDir = path.join(devPruneBase, 'old-attempt');
    const freshDir = path.join(devPruneBase, 'fresh-attempt');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'a.txt'), 'old');
    fs.writeFileSync(path.join(freshDir, 'b.txt'), 'fresh');
    const oldDate = new Date(Date.now() - 80 * 3600 * 1000);
    fs.utimesSync(oldDir, oldDate, oldDate);
    const pruned = pruneExpiredDevArtifacts(devPruneBase, 72);
    assert.equal(pruned.prunedCount, 1, 'R38-09: prunes expired dev artifact dir');
    assert.equal(fs.existsSync(oldDir), false);
    assert.equal(fs.existsSync(freshDir), true);
  } finally {
    globalThis.fetch = origFetch;
  }
  pass('reportV2/R38-compact-json-r2-registration-spool-fencing-and-env-cleanup');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed} PDF Report V2 checks passed`);

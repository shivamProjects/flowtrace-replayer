import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildReportModel, normalizeRunStatus, sanitizeUrl } = require('../src/reporting/reportModel');
const { publishReportArtifacts } = require('../src/reporting/reportEvidence');
const ReportGenerator = require('../src/reporting/reportGenerator');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log(`pass  ${name}`);
}

// 1. Canonical status preservation
for (const s of ['PASSED', 'FAILED', 'ERRORED', 'TIMED_OUT', 'CANCELLED']) {
  assert.equal(normalizeRunStatus(s), s);
}
assert.equal(normalizeRunStatus('UNKNOWN_STATUS'), 'UNKNOWN');
pass('reportV2/canonical-run-statuses-preserved');

// 2. Secret redaction at ReportModel boundary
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
  results: [{ stepIndex: 0, action: 'fill', description: 'Enter Password', value: 'secret123', status: 'passed', durationMs: 120 }],
});
assert.equal(model.outputs.find(([k]) => k === 'bearerToken')[1], '[REDACTED]');
assert.equal(model.outputs.find(([k]) => k === 'nested')[1].cookie, '[REDACTED]');
assert.equal(model.parameters.find((p) => p.key === 'erpPassword').value, '[REDACTED]');
assert.equal(model.parameters.find((p) => p.key === 'bu').value, 'US1');
assert.equal(model.run.errorMessage.includes('eyJhbGciOiJIUzI1NiJ9'), false);
assert.equal(model.steps[0].value, '[REDACTED]');
pass('reportV2/redacts-urls-outputs-params-errors-and-steps');

// 3. Profiles + missing screenshot resilience
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-v2-chk-'));
try {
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
  assert.equal(out.pageCount >= 2, true);
  assert.equal(out.model.run.status, 'TIMED_OUT');
  pass('reportV2/generates-compact-pdf-with-missing-screenshots-and-timed-out');

  // 4. Conditional cleanup (PDF-01): failsafe retains dir when upload fails
  const failDir = path.join(tmpDir, 'keep-on-fail');
  fs.mkdirSync(failDir, { recursive: true });
  const failPdf = path.join(failDir, 'test.pdf');
  fs.writeFileSync(failPdf, '%PDF-1.3\n%%EOF');
  const failPub = await publishReportArtifacts({
    pdfPath: failPdf,
    runId: 'run-chk',
    executionToken: 'tok',
    controlPlaneUrl: 'http://127.0.0.1:1', // unreachable port
    uploadTarget: 'control-plane',
    cleanupDir: failDir,
  });
  assert.equal(failPub.cleanedUp, false);
  assert.equal(fs.existsSync(failDir), true);
  pass('reportV2/retains-evidence-dir-when-upload-fails');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed} PDF Report V2 checks passed`);

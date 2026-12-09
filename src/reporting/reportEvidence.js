/**
 * FlowTrace PDF Report V2 — Evidence Processing, Deduplication, Rendering & Lifecycle
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { PAGE, COLORS, FONTS, IMAGE_SETTINGS } = require('./reportConfig');
const layout = require('./reportLayout');
const S3Helper = require('../utils/s3Helper');

async function encodeScreenshot(filePath, precomputedRaw = null, precomputedSha = null) {
  if (!filePath || (!precomputedRaw && !fs.existsSync(filePath))) return null;
  const rawBytes = precomputedRaw || fs.readFileSync(filePath);
  const sha256 = precomputedSha || crypto.createHash('sha256').update(rawBytes).digest('hex');

  const meta = await sharp(rawBytes).metadata();
  const pipeline =
    meta.width && meta.width > IMAGE_SETTINGS.maxWidthPx
      ? sharp(rawBytes).resize({ width: IMAGE_SETTINGS.maxWidthPx, withoutEnlargement: true })
      : sharp(rawBytes);

  const jpgBuf = await pipeline.clone().jpeg({ quality: IMAGE_SETTINGS.jpegQuality, mozjpeg: true }).toBuffer();
  try {
    const pngBuf = await pipeline.clone().png({ compressionLevel: 9, palette: true }).toBuffer();
    if (pngBuf.length <= jpgBuf.length * IMAGE_SETTINGS.pngSizeTolerance) {
      return { buffer: pngBuf, ext: 'png', sha256, width: meta.width || null, height: meta.height || null };
    }
  } catch {
    // Fallback to JPEG
  }
  return { buffer: jpgBuf, ext: 'jpg', sha256, width: meta.width || null, height: meta.height || null };
}

function selectStepsForEvidence(model, profile) {
  if (profile.screenshotMode === 'failures-and-checkpoints') {
    return model.steps.filter((s) => s.status === 'failed' || s.healed || s.checkpoint || s.stepIndex === 0 || s.stepIndex === model.steps.length - 1);
  }
  return model.steps;
}

async function prepareEvidenceManifest(model, screenshotDir, profile) {
  const targetSteps = selectStepsForEvidence(model, profile);
  const hashToEvidence = new Map();
  const entries = [];
  let evidenceSeq = 1;

  for (const step of targetSteps) {
    const candidatePath = screenshotDir ? path.join(screenshotDir, step.screenshotFile) : null;
    if (!candidatePath || !fs.existsSync(candidatePath)) {
      entries.push({
        evidenceId: `E-${step.code}`,
        destName: `ev_step_${step.code}`,
        step,
        missing: true,
        dedupedOf: null,
        encoded: null,
      });
      continue;
    }

    try {
      const rawBytes = fs.readFileSync(candidatePath);
      const rawSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
      const existing = hashToEvidence.get(rawSha);
      if (existing) {
        existing.associatedSteps.push(step.code);
        entries.push({
          evidenceId: existing.evidenceId,
          destName: existing.destName,
          step,
          missing: false,
          dedupedOf: existing.evidenceId,
          encoded: null,
        });
        continue;
      }

      const encoded = await encodeScreenshot(candidatePath, rawBytes, rawSha);
      if (!encoded) {
        entries.push({
          evidenceId: `E-${step.code}`,
          destName: `ev_step_${step.code}`,
          step,
          missing: true,
          dedupedOf: null,
          encoded: null,
        });
        continue;
      }

      const evidenceId = `E-${String(evidenceSeq).padStart(3, '0')}`;
      evidenceSeq += 1;
      const entry = {
        evidenceId,
        destName: `ev_${evidenceId}`,
        step,
        missing: false,
        dedupedOf: null,
        encoded,
        associatedSteps: [step.code],
      };
      hashToEvidence.set(rawSha, entry);
      entries.push(entry);
    } catch {
      entries.push({
        evidenceId: `E-${step.code}`,
        destName: `ev_step_${step.code}`,
        step,
        missing: true,
        dedupedOf: null,
        encoded: null,
      });
    }
  }

  return {
    entries,
    uniqueImages: Array.from(hashToEvidence.values()),
    stepToDest: new Map(entries.map((e) => [e.step.code, { destName: e.destName, evidenceId: e.evidenceId }])),
  };
}

function renderEvidencePages(doc, manifest, model, logoPath = null) {
  const uniqueOrMissing = manifest.entries.filter((e) => !e.dedupedOf);
  if (uniqueOrMissing.length === 0) return new Map();

  layout.addBookmark(doc, 'Visual Execution Evidence');
  layout.addPage(doc, 'Visual Execution Evidence', logoPath);
  layout.drawSectionTitle(
    doc,
    'Visual Execution Evidence',
    `${manifest.uniqueImages.length} unique screenshot(s) captured across ${model.steps.length} steps (SHA-256 deduplicated)`,
  );

  const stepPageMap = new Map();
  let slotsOnPage = 0;

  for (const item of uniqueOrMissing) {
    const isFullPage = item.step.status === 'failed' || item.step.healed;
    const cardHeight = item.missing ? 74 : isFullPage ? 440 : 285;

    if ((isFullPage && slotsOnPage > 0) || doc.y + cardHeight > PAGE.height - PAGE.marginBottom) {
      layout.addPage(doc, 'Visual Execution Evidence', logoPath);
      slotsOnPage = 0;
    }

    const startY = doc.y;
    const pageIndex = doc.bufferedPageRange().count;
    stepPageMap.set(item.step.code, pageIndex);
    try {
      doc.addNamedDestination(item.destName);
    } catch {
      // Ignore if destination already exists
    }

    // Card frame
    doc
      .roundedRect(PAGE.marginLeft, startY, PAGE.contentWidth, cardHeight, 6)
      .lineWidth(0.75)
      .fillAndStroke('#FFFFFF', item.step.status === 'failed' ? COLORS.failed : COLORS.border);

    // Card header bar
    doc.roundedRect(PAGE.marginLeft + 10, startY + 10, 32, 16, 4).fill(COLORS.brandSoft);
    doc
      .font(FONTS.bold)
      .fontSize(8)
      .fillColor(COLORS.brand)
      .text(item.step.code, PAGE.marginLeft + 10, startY + 14, { width: 32, align: 'center' });

    doc
      .font(FONTS.bold)
      .fontSize(10)
      .fillColor(COLORS.text)
      .text(item.step.description, PAGE.marginLeft + 50, startY + 12, {
        width: PAGE.contentWidth - 135,
        ellipsis: true,
      });

    const pillStatus = item.step.healed ? 'HEALED' : item.step.status.toUpperCase();
    layout.drawStatusPill(doc, pillStatus, PAGE.marginLeft + PAGE.contentWidth - 74, startY + 9, 64);

    if (item.missing) {
      doc
        .font(FONTS.oblique)
        .fontSize(9)
        .fillColor(COLORS.textMuted)
        .text(
          `Screenshot unavailable (${item.step.screenshotFile}) — step status: ${item.step.status}`,
          PAGE.marginLeft + 14,
          startY + 40,
        );
    } else {
      const imgMaxW = PAGE.contentWidth - 24;
      const imgMaxH = cardHeight - 64;
      doc.image(item.encoded.buffer, PAGE.marginLeft + 12, startY + 34, {
        fit: [imgMaxW, imgMaxH],
        align: 'center',
        valign: 'center',
      });

      const metaLeft =
        item.associatedSteps && item.associatedSteps.length > 1
          ? `Shared across steps: ${item.associatedSteps.join(', ')}`
          : item.step.value && item.step.value !== 'null'
            ? `Value: ${item.step.value}`
            : `Action: ${item.step.action}`;

      doc
        .font(FONTS.regular)
        .fontSize(7.5)
        .fillColor(COLORS.textMuted)
        .text(metaLeft, PAGE.marginLeft + 12, startY + cardHeight - 20, {
          width: PAGE.contentWidth - 110,
          ellipsis: true,
        });
      doc
        .font(FONTS.bold)
        .fontSize(7.5)
        .fillColor(COLORS.textSecondary)
        .text(`Evidence ${item.evidenceId}`, PAGE.marginLeft, startY + cardHeight - 20, {
          width: PAGE.contentWidth - 12,
          align: 'right',
        });
    }

    doc.y = startY + cardHeight + 12;
    slotsOnPage += 1;
    if (isFullPage || slotsOnPage >= 2) {
      slotsOnPage = 2; // force new page before next image
    }
  }

  return stepPageMap;
}

/**
 * Durable publishing & conditional cleanup lifecycle (PDF-01..PDF-04):
 * Only removes local temporary screenshots/PDF after all configured upload targets succeed.
 */
async function publishReportArtifacts({
  pdfPath,
  runId,
  executionToken,
  controlPlaneUrl,
  uploadTarget = 'control-plane',
  cleanupDir = null,
}) {
  const pdfBytes = fs.readFileSync(pdfPath);
  const sha256 = crypto.createHash('sha256').update(pdfBytes).digest('hex');
  const results = { sha256, bytes: pdfBytes.byteLength, controlPlane: null, s3: null, cleanedUp: false };

  let allSucceeded = true;

  if (uploadTarget === 'control-plane' || uploadTarget === 'both') {
    try {
      const form = new FormData();
      form.append('kind', 'report');
      form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), path.basename(pdfPath));
      const res = await fetch(`${controlPlaneUrl}/api/v1/runs/${runId}/artifacts`, {
        method: 'POST',
        headers: { authorization: `Bearer ${executionToken}` },
        body: form,
      });
      results.controlPlane = { ok: res.ok, status: res.status };
      if (!res.ok) allSucceeded = false;
    } catch (err) {
      results.controlPlane = { ok: false, error: err.message };
      allSucceeded = false;
    }
  }

  if (uploadTarget === 's3' || uploadTarget === 'both') {
    try {
      const s3 = new S3Helper();
      const s3Key = `${runId}/${path.basename(pdfPath)}`;
      const up = await s3.uploadFile(pdfPath, s3Key, { contentType: 'application/pdf' });
      results.s3 = { ok: true, key: up.key, bucket: up.bucket, etag: up.etag };
    } catch (err) {
      results.s3 = { ok: false, error: err.message };
      allSucceeded = false;
    }
  }

  if (allSucceeded && cleanupDir && fs.existsSync(cleanupDir)) {
    fs.rmSync(cleanupDir, { recursive: true, force: true });
    results.cleanedUp = true;
  }

  return results;
}

module.exports = {
  encodeScreenshot,
  prepareEvidenceManifest,
  renderEvidencePages,
  publishReportArtifacts,
};

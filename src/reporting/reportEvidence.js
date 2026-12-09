/**
 * FlowTrace PDF Report V2 — Evidence Processing, Containment, Deduplication & Lifecycle
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { PAGE, COLORS, FONTS, IMAGE_SETTINGS } = require('./reportConfig');
const layout = require('./reportLayout');
const S3Helper = require('../utils/s3Helper');

const EVIDENCE_STATES = {
  CAPTURED: 'Captured',
  SHARED: 'Shared',
  MISSING_EXPECTED: 'Not captured',
  NOT_APPLICABLE: 'Not applicable',
  EXCLUDED: 'Excluded by profile',
  UNREADABLE: 'Unreadable',
  REDACTED: 'Redacted',
};

/**
 * R21: Strict screenshot path containment inside screenshotDir.
 * Rejects path traversal, unexpected absolute paths, and symlinks.
 */
function resolveContainedScreenshotPath(screenshotDir, screenshotFile) {
  if (!screenshotDir || !screenshotFile) return { ok: false, reason: 'missing_path' };
  const raw = String(screenshotFile);
  if (path.isAbsolute(raw) || raw.includes('\0')) {
    return { ok: false, reason: 'unsafe_path' };
  }
  const rootReal = fs.existsSync(screenshotDir) ? fs.realpathSync(screenshotDir) : path.resolve(screenshotDir);
  const candidate = path.resolve(rootReal, raw);
  const rel = path.relative(rootReal, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: 'path_traversal' };
  }
  if (!fs.existsSync(candidate)) {
    return { ok: false, reason: 'not_found', path: candidate };
  }
  const st = fs.lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: 'unsafe_symlink_or_nonfile' };
  }
  const realCandidate = fs.realpathSync(candidate);
  const realRel = path.relative(rootReal, realCandidate);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { ok: false, reason: 'symlink_escape' };
  }
  return { ok: true, path: realCandidate };
}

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
  let finalBuf = jpgBuf;
  let ext = 'jpg';
  try {
    const pngBuf = await pipeline.clone().png({ compressionLevel: 9, palette: true }).toBuffer();
    if (pngBuf.length <= jpgBuf.length * IMAGE_SETTINGS.pngSizeTolerance) {
      finalBuf = pngBuf;
      ext = 'png';
    }
  } catch {
    // Fallback to JPEG
  }

  const outMeta = await sharp(finalBuf).metadata();
  return {
    buffer: finalBuf,
    ext,
    sha256,
    width: outMeta.width || meta.width || 1280,
    height: outMeta.height || meta.height || 720,
  };
}

function selectStepIdsForProfile(model, profile) {
  if (profile.screenshotMode === 'failures-and-checkpoints') {
    const set = new Set();
    model.steps.forEach((s) => {
      if (s.status === 'failed' || s.healed || s.checkpoint || s.stepIndex === 0 || s.stepIndex === model.steps.length - 1) {
        set.add(s.code);
      }
    });
    return set;
  }
  return new Set(model.steps.map((s) => s.code));
}

function highestSeverity(steps) {
  if (steps.some((s) => s.status === 'failed')) return 'FAILED';
  if (steps.some((s) => s.healed)) return 'HEALED';
  if (steps.some((s) => s.status === 'passed')) return 'PASSED';
  return 'UNKNOWN';
}

/**
 * R15/R16/R17/R26: Deduplicate image bytes without losing step severity or context,
 * separate evidence states, and avoid retaining unnecessary duplicate buffers.
 */
async function prepareEvidenceManifest(model, screenshotDir, profile) {
  const includedSet = selectStepIdsForProfile(model, profile);
  const hashToGroup = new Map();
  const entries = [];
  let evidenceSeq = 1;

  for (const step of model.steps) {
    if (step.status === 'unexecuted' || step.status === 'skipped') {
      entries.push({
        evidenceId: null,
        destName: null,
        step,
        state: EVIDENCE_STATES.NOT_APPLICABLE,
        missing: false,
      });
      continue;
    }

    if (!includedSet.has(step.code)) {
      entries.push({
        evidenceId: null,
        destName: null,
        step,
        state: EVIDENCE_STATES.EXCLUDED,
        missing: false,
      });
      continue;
    }

    const contained = resolveContainedScreenshotPath(screenshotDir, step.screenshotFile);
    if (!contained.ok) {
      const state =
        contained.reason === 'not_found' || contained.reason === 'missing_path'
          ? EVIDENCE_STATES.MISSING_EXPECTED
          : EVIDENCE_STATES.UNREADABLE;
      entries.push({
        evidenceId: `E-${step.code}`,
        destName: `ev_${step.code}`,
        step,
        state,
        missing: true,
        reason: contained.reason,
      });
      continue;
    }

    try {
      const rawBytes = fs.readFileSync(contained.path);
      const rawSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
      let group = hashToGroup.get(rawSha);
      if (group) {
        group.associatedSteps.push(step);
        group.severity = highestSeverity(group.associatedSteps);
        group.state = EVIDENCE_STATES.SHARED;
        entries.push({
          evidenceId: group.evidenceId,
          destName: group.destName,
          step,
          state: EVIDENCE_STATES.SHARED,
          missing: false,
          dedupedOf: group.evidenceId,
        });
      } else {
        const encoded = await encodeScreenshot(contained.path, rawBytes, rawSha);
        if (!encoded) {
          entries.push({
            evidenceId: `E-${step.code}`,
            destName: `ev_${step.code}`,
            step,
            state: EVIDENCE_STATES.UNREADABLE,
            missing: true,
          });
          continue;
        }
        const evidenceId = `E-${String(evidenceSeq).padStart(3, '0')}`;
        evidenceSeq += 1;
        group = {
          evidenceId,
          destName: `ev_${evidenceId}`,
          step,
          filePath: contained.path,
          state: EVIDENCE_STATES.CAPTURED,
          missing: false,
          width: encoded.width,
          height: encoded.height,
          sha256: encoded.sha256,
          // R26: only cache encoded buffer for small/medium sets; release after rendering
          encodedBuffer: encoded.buffer,
          associatedSteps: [step],
          severity: highestSeverity([step]),
        };
        hashToGroup.set(rawSha, group);
        entries.push(group);
      }
    } catch {
      entries.push({
        evidenceId: `E-${step.code}`,
        destName: `ev_${step.code}`,
        step,
        state: EVIDENCE_STATES.UNREADABLE,
        missing: true,
      });
    }
  }

  // R16: Prioritize failed & healed evidence cards first, then chronological order
  const uniqueGroups = Array.from(hashToGroup.values()).sort((a, b) => {
    const rank = (sev) => (sev === 'FAILED' ? 0 : sev === 'HEALED' ? 1 : 2);
    const diff = rank(a.severity) - rank(b.severity);
    return diff !== 0 ? diff : a.step.stepIndex - b.step.stepIndex;
  });

  const missingOrUnreadable = entries.filter((e) => e.missing);

  const stepToEvidence = new Map();
  for (const e of entries) {
    if (e.evidenceId && e.destName) {
      stepToEvidence.set(e.step.code, {
        evidenceId: e.evidenceId,
        destName: e.destName,
        state: e.state,
      });
    }
  }

  return {
    entries,
    uniqueImages: uniqueGroups,
    missingOrUnreadable,
    stepToEvidence,
    counts: {
      captured: entries.filter((e) => e.state === EVIDENCE_STATES.CAPTURED).length,
      shared: entries.filter((e) => e.state === EVIDENCE_STATES.SHARED).length,
      missingExpected: entries.filter((e) => e.state === EVIDENCE_STATES.MISSING_EXPECTED).length,
      notApplicable: entries.filter((e) => e.state === EVIDENCE_STATES.NOT_APPLICABLE).length,
      excluded: entries.filter((e) => e.state === EVIDENCE_STATES.EXCLUDED).length,
      unreadable: entries.filter((e) => e.state === EVIDENCE_STATES.UNREADABLE).length,
    },
  };
}

/**
 * R04 / R15 / R16 / R19 / R20: Content-fit evidence cards derived from actual image
 * aspect ratio, bounded associated-step previews, and bidirectional step links.
 */
function renderEvidencePages(doc, manifest, model) {
  const cards = [...manifest.uniqueImages, ...manifest.missingOrUnreadable];
  if (cards.length === 0) return;

  layout.ensurePageSpace(doc, 160);
  layout.addBookmark(doc, 'Visual Execution Evidence');
  layout.drawSectionTitle(
    doc,
    'Visual Execution Evidence',
    `${manifest.uniqueImages.length} unique screenshot(s) · ${manifest.counts.missingExpected} missing expected capture(s) · ${manifest.counts.notApplicable} N/A (unexecuted/skipped)`,
  );

  for (const item of cards) {
    const primaryStep =
      item.associatedSteps?.find((s) => s.status === 'failed') ||
      item.associatedSteps?.find((s) => s.healed) ||
      item.step;

    const isFailed = item.severity === 'FAILED' || primaryStep.status === 'failed';
    const isHealed = item.severity === 'HEALED' || primaryStep.healed;

    // R04: Measure exact card height from scaled image aspect ratio + diagnostics + bounded step preview
    const imgMaxW = PAGE.contentWidth - 24;
    const maxAllowedImgH = isFailed ? 360 : 250;
    let scaledImgH = 0;
    if (!item.missing && item.width && item.height) {
      scaledImgH = Math.min(maxAllowedImgH, Math.round(imgMaxW * (item.height / item.width)));
    }

    const associated = item.associatedSteps || [primaryStep];
    const previewSteps = associated.slice(0, 4);
    const extraCount = Math.max(0, associated.length - previewSteps.length);

    let diagH = 0;
    if (isFailed && (primaryStep.expected || primaryStep.actual || primaryStep.error)) {
      diagH = 34;
    }
    const assocH = associated.length > 1 ? 16 + previewSteps.length * 13 + (extraCount > 0 ? 14 : 0) : 0;
    const cardHeight = item.missing
      ? 68
      : 34 + scaledImgH + 8 + diagH + assocH + 24;

    layout.ensurePageSpace(doc, cardHeight + 10);
    const startY = doc.y;

    try {
      doc.addNamedDestination(item.destName);
    } catch {
      // Ignore duplicate destination
    }

    doc
      .roundedRect(PAGE.marginLeft, startY, PAGE.contentWidth, cardHeight, 6)
      .lineWidth(0.75)
      .fillAndStroke('#FFFFFF', isFailed ? COLORS.failed : COLORS.border);

    // Header
    doc.roundedRect(PAGE.marginLeft + 10, startY + 9, 32, 16, 4).fill(COLORS.brandSoft);
    doc
      .font(FONTS.bold)
      .fontSize(8)
      .fillColor(COLORS.brand)
      .text(primaryStep.code, PAGE.marginLeft + 10, startY + 13, { width: 32, align: 'center' });

    doc
      .font(FONTS.bold)
      .fontSize(9.5)
      .fillColor(COLORS.text)
      .text(primaryStep.description, PAGE.marginLeft + 50, startY + 11, {
        width: PAGE.contentWidth - 138,
        ellipsis: true,
      });

    const pillLabel = isFailed ? 'FAILED' : isHealed ? 'HEALED' : primaryStep.status.toUpperCase();
    layout.drawStatusPill(doc, pillLabel, PAGE.marginLeft + PAGE.contentWidth - 76, startY + 8, 66);

    if (item.missing) {
      doc
        .font(FONTS.oblique)
        .fontSize(8.5)
        .fillColor(COLORS.textMuted)
        .text(
          `${item.state} (${primaryStep.screenshotFile || 'no file'}) — step status: ${primaryStep.status}`,
          PAGE.marginLeft + 12,
          startY + 36,
        );
    } else {
      let cy = startY + 32;
      if (item.encodedBuffer) {
        doc.image(item.encodedBuffer, PAGE.marginLeft + 12, cy, {
          fit: [imgMaxW, scaledImgH],
          align: 'center',
          valign: 'center',
        });
        // R26: release buffer after embedding into PDFKit stream
        item.encodedBuffer = null;
      }
      cy += scaledImgH + 8;

      if (diagH > 0) {
        if (primaryStep.expected || primaryStep.actual) {
          doc
            .font(FONTS.bold)
            .fontSize(8)
            .fillColor(COLORS.text)
            .text(`Expected: ${primaryStep.expected || '—'}`, PAGE.marginLeft + 12, cy, { width: imgMaxW, ellipsis: true });
          doc
            .font(FONTS.regular)
            .fontSize(8)
            .fillColor(COLORS.failed)
            .text(`Actual: ${primaryStep.actual || primaryStep.error || '—'}`, PAGE.marginLeft + 12, cy + 12, { width: imgMaxW, ellipsis: true });
        } else if (primaryStep.error) {
          doc
            .font(FONTS.regular)
            .fontSize(8)
            .fillColor(COLORS.failed)
            .text(primaryStep.error, PAGE.marginLeft + 12, cy, { width: imgMaxW, ellipsis: true });
        }
        cy += diagH;
      }

      // R15: Bounded associated-step preview (never 60 comma-separated numbers!)
      if (associated.length > 1) {
        doc
          .font(FONTS.bold)
          .fontSize(7.5)
          .fillColor(COLORS.textMuted)
          .text(`Shared screenshot · Referenced by ${associated.length} executed steps:`, PAGE.marginLeft + 12, cy);
        cy += 12;
        for (const s of previewSteps) {
          const stLabel = s.healed ? `${s.status.toUpperCase()} · Healed` : s.status.toUpperCase();
          doc
            .font(FONTS.regular)
            .fontSize(7.5)
            .fillColor(COLORS.textSecondary)
            .text(`Step ${s.code} · ${s.description} (${stLabel})`, PAGE.marginLeft + 18, cy, {
              width: imgMaxW - 12,
              ellipsis: true,
            });
          cy += 13;
        }
        if (extraCount > 0) {
          doc
            .font(FONTS.oblique)
            .fontSize(7.5)
            .fillColor(COLORS.link)
            .text(`+ ${extraCount} additional step(s) — see Step Execution Details`, PAGE.marginLeft + 18, cy, {
              goTo: 'section_step_details',
              underline: true,
            });
        }
      }

      // Card footer with Evidence ID & Back-link to step
      const footY = startY + cardHeight - 16;
      doc
        .font(FONTS.bold)
        .fontSize(7.5)
        .fillColor(COLORS.textSecondary)
        .text(`${item.evidenceId} · sha256:${item.sha256.slice(0, 12)}`, PAGE.marginLeft + 12, footY);

      doc
        .font(FONTS.regular)
        .fontSize(7.5)
        .fillColor(COLORS.link)
        .text(`Back to step ${primaryStep.code}`, PAGE.marginLeft, footY, {
          width: PAGE.contentWidth - 12,
          align: 'right',
          goTo: primaryStep.destName,
          underline: true,
        });
    }

    doc.y = startY + cardHeight + 10;
  }
}

/**
 * R23 / R24 / R25: Fail-closed upload-target validation & durable cleanup lifecycle.
 */
async function publishReportArtifacts({
  pdfPath,
  runId,
  executionToken,
  controlPlaneUrl,
  uploadTarget = 'control-plane',
  cleanupDir = null,
}) {
  const validTargets = new Set(['control-plane', 's3', 'both']);
  if (!validTargets.has(uploadTarget)) {
    throw new Error(`Unsupported uploadTarget "${uploadTarget}". Expected control-plane | s3 | both.`);
  }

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
      const body = res.ok ? await res.json().catch(() => null) : null;
      results.controlPlane = {
        ok: res.ok && Boolean(body?.artifact?.id),
        status: res.status,
        artifactId: body?.artifact?.id || null,
      };
      if (!results.controlPlane.ok) allSucceeded = false;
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
  EVIDENCE_STATES,
  resolveContainedScreenshotPath,
  encodeScreenshot,
  prepareEvidenceManifest,
  renderEvidencePages,
  publishReportArtifacts,
};

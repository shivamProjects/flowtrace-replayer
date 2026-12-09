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

/**
 * R36: Optional target-area detail crop derived from recorded element coordinates.
 * Preserves the full original capture intact and returns null if coordinates are invalid.
 */
async function createTargetDetailCrop(filePath, targetRect) {
  if (!filePath || !targetRect || !fs.existsSync(filePath)) return null;
  const { x, y, width, height } = targetRect;
  if (![x, y, width, height].every((v) => Number.isFinite(Number(v)) && Number(v) > 0)) {
    return null;
  }
  try {
    const meta = await sharp(filePath).metadata();
    if (!meta.width || !meta.height) return null;
    const pad = 40;
    const left = Math.max(0, Math.floor(Number(x) - pad));
    const top = Math.max(0, Math.floor(Number(y) - pad));
    const cropW = Math.min(meta.width - left, Math.ceil(Number(width) + pad * 2));
    const cropH = Math.min(meta.height - top, Math.ceil(Number(height) + pad * 2));
    if (cropW < 20 || cropH < 20) return null;
    const buf = await sharp(filePath).extract({ left, top, width: cropW, height: cropH }).png().toBuffer();
    return { buffer: buf, width: cropW, height: cropH };
  } catch {
    return null;
  }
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
 * R30: Separate immutable distinct-image count from step-level reference counts.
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
        // R45: Target-area crop disabled by default until capture coordinate mapping is verified
        const enableTargetCrop = profile?.enableTargetCrop === true;
        const targetCrop =
          enableTargetCrop && step.targetRect
            ? await createTargetDetailCrop(contained.path, step.targetRect)
            : null;
        group = {
          evidenceId,
          destName: `ev_${evidenceId}`,
          step,
          filePath: contained.path,
          state: EVIDENCE_STATES.CAPTURED,
          missing: false,
          width: encoded.width,
          height: encoded.height,
          sha256: rawSha,
          originalSha256: rawSha,
          pdfDerivativeSha256: encoded.sha256,
          encodedBuffer: encoded.buffer,
          targetCrop,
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

  const uniqueGroups = Array.from(hashToGroup.values()).sort((a, b) => {
    const rank = (sev) => (sev === 'FAILED' ? 0 : sev === 'HEALED' ? 1 : 2);
    const diff = rank(a.severity) - rank(b.severity);
    return diff !== 0 ? diff : a.step.stepIndex - b.step.stepIndex;
  });

  const missingOrUnreadable = entries.filter((e) => e.missing);
  const stepToEvidence = new Map();
  for (const e of entries) {
    stepToEvidence.set(e.step.code, {
      evidenceId: e.evidenceId || null,
      destName: e.destName || null,
      state: e.state,
    });
  }

  const distinctImages = uniqueGroups.length;
  const stepsWithEvidence = entries.filter(
    (e) => e.state === EVIDENCE_STATES.CAPTURED || e.state === EVIDENCE_STATES.SHARED,
  ).length;
  const duplicateReferences = Math.max(0, stepsWithEvidence - distinctImages);

  return {
    entries,
    uniqueImages: uniqueGroups,
    missingOrUnreadable,
    stepToEvidence,
    counts: {
      distinctImages,
      stepsWithEvidence,
      duplicateReferences,
      missingExpected: entries.filter((e) => e.state === EVIDENCE_STATES.MISSING_EXPECTED).length,
      notApplicable: entries.filter((e) => e.state === EVIDENCE_STATES.NOT_APPLICABLE).length,
      excluded: entries.filter((e) => e.state === EVIDENCE_STATES.EXCLUDED).length,
      unreadable: entries.filter((e) => e.state === EVIDENCE_STATES.UNREADABLE).length,
    },
  };
}

function computeEvidenceCardGeometry(item) {
  const primaryStep =
    item.associatedSteps?.find((s) => s.status === 'failed') ||
    item.associatedSteps?.find((s) => s.healed) ||
    item.step;

  const isFailed = item.severity === 'FAILED' || primaryStep.status === 'failed';
  const isHealed = item.severity === 'HEALED' || primaryStep.healed;
  const associated = item.associatedSteps || [primaryStep];

  // R42: Adaptive two-up height budget calculated from printable page area
  const printableH = PAGE.height - PAGE.marginTop - PAGE.marginBottom;
  const twoUpMaxImgH = Math.max(215, Math.min(272, Math.floor((printableH - 16) / 2) - 56));
  const imgMaxW = item.targetCrop ? (PAGE.contentWidth - 32) * 0.56 : PAGE.contentWidth - 24;
  const maxAllowedImgH = isFailed ? 320 : twoUpMaxImgH;
  let scaledImgH = 0;
  if (!item.missing && item.width && item.height) {
    scaledImgH = Math.min(maxAllowedImgH, Math.round(imgMaxW * (item.height / item.width)));
  }

  let diagH = 0;
  if (isFailed && (primaryStep.expected || primaryStep.actual || primaryStep.error)) {
    diagH = 30;
  }

  const cardHeight = item.missing ? 62 : 28 + scaledImgH + 6 + diagH + 22;
  return { primaryStep, isFailed, isHealed, associated, imgMaxW, scaledImgH, diagH, cardHeight };
}

/**
 * R28 / R32 / R41 / R42 / R44: Adaptive 2-per-page ordinary screenshot cards,
 * keep-with-next section heading, compact shared reference footer + index, and exact XYZ destinations.
 */
function renderEvidencePages(doc, manifest, model, sectionTracker = null) {
  const cards = [...manifest.uniqueImages, ...manifest.missingOrUnreadable];
  if (cards.length === 0) return;

  const c = manifest.counts;
  const evParts = [
    `${c.distinctImages} distinct image(s)`,
    `${c.stepsWithEvidence} step record(s) with evidence (${c.duplicateReferences} shared ref(s))`,
  ];
  if (c.missingExpected > 0) evParts.push(`${c.missingExpected} missing`);
  if (c.notApplicable > 0) evParts.push(`${c.notApplicable} N/A`);
  if (c.excluded > 0) evParts.push(`${c.excluded} omitted by profile`);
  if (c.unreadable > 0) evParts.push(`${c.unreadable} unreadable`);
  const evSubtitle = evParts.join(' · ');
  const titleH = layout.measureSectionTitleHeight(doc, 'Visual Execution Evidence', evSubtitle);
  const firstGeom = computeEvidenceCardGeometry(cards[0]);

  // R41: Reserve section heading + first card so heading never orphans at bottom of page
  layout.ensurePageSpace(doc, titleH + firstGeom.cardHeight + 12);
  const sectionPage = doc.bufferedPageRange().count;
  const sectionY = doc.y;
  if (sectionTracker?.sections) sectionTracker.sections.set('section_evidence', { pageNum: sectionPage, y: sectionY });
  layout.addBookmark(doc, 'Visual Execution Evidence', 'section_evidence', sectionY);
  layout.drawSectionTitle(doc, 'Visual Execution Evidence', evSubtitle, 'section_evidence', sectionY);

  for (const item of cards) {
    const {
      primaryStep,
      isFailed,
      isHealed,
      associated,
      imgMaxW,
      scaledImgH,
      diagH,
      cardHeight,
    } = computeEvidenceCardGeometry(item);

    layout.ensurePageSpace(doc, cardHeight + 8);
    const startY = doc.y;

    try {
      doc.addNamedDestination(item.destName, 'XYZ', PAGE.marginLeft, Math.max(0, startY - 6), null);
    } catch {
      // Ignore duplicate destination
    }

    doc
      .roundedRect(PAGE.marginLeft, startY, PAGE.contentWidth, cardHeight, 6)
      .lineWidth(0.75)
      .fillAndStroke('#FFFFFF', isFailed ? COLORS.failed : COLORS.border);

    // Compact header
    doc
      .font(FONTS.bold)
      .fontSize(8.5)
      .fillColor(COLORS.brand)
      .text(item.evidenceId, PAGE.marginLeft + 10, startY + 8, { width: 34 });

    doc
      .font(FONTS.bold)
      .fontSize(9.5)
      .fillColor(COLORS.text)
      .text(primaryStep.description, PAGE.marginLeft + 44, startY + 7, {
        width: PAGE.contentWidth - 130,
        ellipsis: true,
      });

    const pillLabel = isFailed ? 'FAILED' : isHealed ? 'HEALED' : primaryStep.status.toUpperCase();
    layout.drawStatusPill(doc, pillLabel, PAGE.marginLeft + PAGE.contentWidth - 76, startY + 6, 66);

    if (item.missing) {
      doc
        .font(FONTS.oblique)
        .fontSize(8.5)
        .fillColor(COLORS.textMuted)
        .text(
          `${item.state} (${primaryStep.screenshotFile || 'no file'}) — step status: ${primaryStep.status}`,
          PAGE.marginLeft + 12,
          startY + 32,
        );
    } else {
      let cy = startY + 28;
      if (item.encodedBuffer) {
        doc.image(item.encodedBuffer, PAGE.marginLeft + 12, cy, {
          fit: [imgMaxW, scaledImgH],
          align: 'center',
          valign: 'center',
        });
        item.encodedBuffer = null;
      }

      if (item.targetCrop) {
        const cropX = PAGE.marginLeft + 12 + imgMaxW + 8;
        const cropW = PAGE.contentWidth - 24 - imgMaxW - 8;
        doc.roundedRect(cropX, cy, cropW, scaledImgH, 4).lineWidth(0.5).strokeColor(COLORS.brand).stroke();
        doc.image(item.targetCrop.buffer, cropX + 4, cy + 4, {
          fit: [cropW - 8, scaledImgH - 18],
          align: 'center',
          valign: 'center',
        });
        doc
          .font(FONTS.bold)
          .fontSize(6.5)
          .fillColor(COLORS.brand)
          .text('Target-area detail', cropX + 4, cy + scaledImgH - 11, { width: cropW - 8, align: 'center' });
        item.targetCrop = null;
      }

      cy += scaledImgH + 6;

      if (diagH > 0) {
        if (primaryStep.expected || primaryStep.actual) {
          doc
            .font(FONTS.bold)
            .fontSize(7.5)
            .fillColor(COLORS.text)
            .text(`Expected: ${primaryStep.expected || '—'}`, PAGE.marginLeft + 12, cy, { width: PAGE.contentWidth - 24, ellipsis: true });
          doc
            .font(FONTS.regular)
            .fontSize(7.5)
            .fillColor(COLORS.failed)
            .text(`Actual: ${primaryStep.actual || primaryStep.error || '—'}`, PAGE.marginLeft + 12, cy + 11, { width: PAGE.contentWidth - 24, ellipsis: true });
        } else if (primaryStep.error) {
          doc
            .font(FONTS.regular)
            .fontSize(7.5)
            .fillColor(COLORS.failed)
            .text(primaryStep.error, PAGE.marginLeft + 12, cy, { width: PAGE.contentWidth - 24, ellipsis: true });
        }
        cy += diagH;
      }

      // Compact single-line footer (R28/R32)
      const footY = startY + cardHeight - 15;
      const refText =
        associated.length > 1
          ? `Referenced by ${associated.length} steps`
          : `Step ${primaryStep.code}`;
      doc.font(FONTS.regular).fontSize(7.5).fillColor(COLORS.textMuted).text(refText, PAGE.marginLeft + 12, footY);

      if (associated.length > 1) {
        doc
          .font(FONTS.regular)
          .fontSize(7.5)
          .fillColor(COLORS.link)
          .text('View associated steps', PAGE.marginLeft, footY, {
            width: PAGE.contentWidth,
            align: 'center',
            goTo: 'section_evidence_index',
            underline: true,
          });
      }

      doc
        .font(FONTS.regular)
        .fontSize(7.5)
        .fillColor(COLORS.link)
        .text(`Step ${primaryStep.code}`, PAGE.marginLeft, footY, {
          width: PAGE.contentWidth - 12,
          align: 'right',
          goTo: primaryStep.destName,
          underline: true,
        });
    }

    doc.y = startY + cardHeight + 8;
  }

  // R44: Compact Shared Evidence Associated-Step Index when duplicate references exist
  const sharedGroups = manifest.uniqueImages.filter((g) => (g.associatedSteps?.length || 0) > 1);
  if (sharedGroups.length > 0) {
    renderSharedEvidenceIndex(doc, sharedGroups, sectionTracker);
  }
}

function renderSharedEvidenceIndex(doc, sharedGroups, sectionTracker = null) {
  const indexSub = `${sharedGroups.length} shared screenshot(s) · Click an Evidence ID or step number to jump`;
  const titleH = layout.measureSectionTitleHeight(doc, 'Shared Evidence Reference Index', indexSub);
  layout.ensurePageSpace(doc, titleH + 46);
  const y0 = doc.y;
  if (sectionTracker?.sections) {
    try {
      const pageNum = Math.max(1, doc.bufferedPageRange()?.count || 1);
      sectionTracker.sections.set('section_evidence_index', { pageNum, y: y0 });
    } catch {
      // Ignore
    }
  }
  try {
    doc.addNamedDestination('section_evidence_index', 'XYZ', PAGE.marginLeft, Math.max(0, y0 - 8), null);
  } catch {
    // Ignore duplicate
  }
  layout.drawSectionTitle(doc, 'Shared Evidence Reference Index', indexSub, 'section_evidence_index', y0);

  const idColW = 68;
  const countColW = 54;
  const stepsColW = PAGE.contentWidth - idColW - countColW;
  const maxY = PAGE.height - PAGE.marginBottom;

  const drawIdxHeader = (y) => {
    doc.rect(PAGE.marginLeft, y, PAGE.contentWidth, 18).fill(COLORS.surface);
    doc.font(FONTS.bold).fontSize(7.5).fillColor(COLORS.textMuted);
    doc.text('Evidence', PAGE.marginLeft + 6, y + 5, { width: idColW - 10 });
    doc.text('Steps', PAGE.marginLeft + idColW + 4, y + 5, { width: countColW - 8, align: 'right' });
    doc.text('Associated steps', PAGE.marginLeft + idColW + countColW + 8, y + 5, { width: stepsColW - 12 });
    return y + 18;
  };

  let y = drawIdxHeader(doc.y);
  for (const g of sharedGroups) {
    const stepLinks = g.associatedSteps.map((s) => ({ code: s.code, destName: s.destName }));
    const stepText = stepLinks.map((s) => s.code).join(', ');
    doc.font(FONTS.regular).fontSize(8);
    const textH = doc.heightOfString(stepText, { width: stepsColW - 14 });
    const rowH = Math.max(20, Math.ceil(textH) + 8);
    if (y + rowH > maxY) {
      y = layout.addPage(doc);
      y = drawIdxHeader(y);
    }

    doc
      .font(FONTS.bold)
      .fontSize(8)
      .fillColor(COLORS.link)
      .text(g.evidenceId, PAGE.marginLeft + 6, y + 4, {
        width: idColW - 10,
        goTo: g.destName,
        underline: true,
      });
    doc
      .font(FONTS.regular)
      .fontSize(8)
      .fillColor(COLORS.textMuted)
      .text(String(stepLinks.length), PAGE.marginLeft + idColW + 4, y + 4, {
        width: countColW - 8,
        align: 'right',
      });

    // Render clickable step codes inline
    const startX = PAGE.marginLeft + idColW + countColW + 8;
    const maxLineX = PAGE.marginLeft + PAGE.contentWidth - 8;
    let cx = startX;
    let cy = y + 4;
    doc.font(FONTS.regular).fontSize(8);
    stepLinks.forEach((lnk, idx) => {
      const suffix = idx < stepLinks.length - 1 ? ', ' : '';
      const codeW = doc.widthOfString(lnk.code);
      const sepW = suffix ? doc.widthOfString(suffix) : 0;
      if (cx + codeW > maxLineX && cx > startX) {
        cx = startX;
        cy += 11;
      }
      doc.fillColor(COLORS.link).text(lnk.code, cx, cy, { goTo: lnk.destName, underline: true });
      cx += codeW;
      if (suffix) {
        doc.fillColor(COLORS.textMuted).text(suffix, cx, cy);
        cx += sepW;
      }
    });

    doc
      .moveTo(PAGE.marginLeft, y + rowH)
      .lineTo(PAGE.marginLeft + PAGE.contentWidth, y + rowH)
      .lineWidth(0.4)
      .strokeColor(COLORS.surfaceAlt)
      .stroke();
    y += rowH;
  }
  doc.y = y + 8;
}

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
  createTargetDetailCrop,
  prepareEvidenceManifest,
  renderEvidencePages,
  publishReportArtifacts,
};

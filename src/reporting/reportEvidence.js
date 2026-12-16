/**
 * FlowTrace PDF Report V2 — Evidence Processing, Containment, Deduplication & Lifecycle
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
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
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw) || raw.includes('\0')) {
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
  const jsonHashToGroup = new Map();
  const jsonStepToEvidence = new Map();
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
      jsonStepToEvidence.set(step.code, {
        evidenceId: null,
        state: EVIDENCE_STATES.NOT_APPLICABLE,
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

      // Decouple JSON diagnostics from PDF profile: still hash & record captured evidence for JSON
      const excludedContained = resolveContainedScreenshotPath(screenshotDir, step.screenshotFile);
      if (excludedContained.ok) {
        try {
          const rawBytes = fs.readFileSync(excludedContained.path);
          const rawSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
          let jGroup = jsonHashToGroup.get(rawSha);
          if (jGroup) {
            jGroup.associatedSteps.push(step);
          } else {
            const evidenceId = `E-${String(evidenceSeq).padStart(3, '0')}`;
            evidenceSeq += 1;
            jGroup = {
              evidenceId,
              originalSha256: rawSha,
              pdfDerivativeSha256: null,
              width: null,
              height: null,
              associatedSteps: [step],
              state: EVIDENCE_STATES.CAPTURED,
              includedInPdf: false,
            };
            jsonHashToGroup.set(rawSha, jGroup);
          }
          jsonStepToEvidence.set(step.code, {
            evidenceId: jGroup.evidenceId,
            state: EVIDENCE_STATES.CAPTURED,
          });
        } catch {
          jsonStepToEvidence.set(step.code, {
            evidenceId: null,
            state: EVIDENCE_STATES.UNREADABLE,
          });
        }
      } else {
        jsonStepToEvidence.set(step.code, {
          evidenceId: null,
          state:
            excludedContained.reason === 'not_found' || excludedContained.reason === 'missing_path'
              ? EVIDENCE_STATES.MISSING_EXPECTED
              : EVIDENCE_STATES.UNREADABLE,
        });
      }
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
      jsonStepToEvidence.set(step.code, { evidenceId: null, state });
      continue;
    }

    try {
      const rawBytes = fs.readFileSync(contained.path);
      const rawSha = crypto.createHash('sha256').update(rawBytes).digest('hex');
      let group = hashToGroup.get(rawSha);
      if (group) {
        group.associatedSteps.push(step);
        group.severity = highestSeverity(group.associatedSteps);
        const jGroup = jsonHashToGroup.get(rawSha);
        if (jGroup && !jGroup.associatedSteps.includes(step)) {
          jGroup.associatedSteps.push(step);
        }
        entries.push({
          evidenceId: group.evidenceId,
          destName: group.destName,
          step,
          state: EVIDENCE_STATES.SHARED,
          missing: false,
          dedupedOf: group.evidenceId,
        });
        jsonStepToEvidence.set(step.code, {
          evidenceId: group.evidenceId,
          state: EVIDENCE_STATES.SHARED,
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
          jsonStepToEvidence.set(step.code, {
            evidenceId: null,
            state: EVIDENCE_STATES.UNREADABLE,
          });
          continue;
        }
        const existingJsonGroup = jsonHashToGroup.get(rawSha);
        const evidenceId = existingJsonGroup?.evidenceId || `E-${String(evidenceSeq).padStart(3, '0')}`;
        if (!existingJsonGroup) evidenceSeq += 1;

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

        if (existingJsonGroup) {
          existingJsonGroup.includedInPdf = true;
          existingJsonGroup.pdfDerivativeSha256 = encoded.sha256;
          existingJsonGroup.width = encoded.width;
          existingJsonGroup.height = encoded.height;
          if (!existingJsonGroup.associatedSteps.includes(step)) {
            existingJsonGroup.associatedSteps.push(step);
          }
        } else {
          jsonHashToGroup.set(rawSha, {
            evidenceId,
            originalSha256: rawSha,
            pdfDerivativeSha256: encoded.sha256,
            width: encoded.width,
            height: encoded.height,
            associatedSteps: [step],
            state: EVIDENCE_STATES.CAPTURED,
            includedInPdf: true,
          });
        }
        jsonStepToEvidence.set(step.code, {
          evidenceId,
          state: EVIDENCE_STATES.CAPTURED,
        });
      }
    } catch {
      entries.push({
        evidenceId: `E-${step.code}`,
        destName: `ev_${step.code}`,
        step,
        state: EVIDENCE_STATES.UNREADABLE,
        missing: true,
      });
      jsonStepToEvidence.set(step.code, {
        evidenceId: null,
        state: EVIDENCE_STATES.UNREADABLE,
      });
    }
  }

  const uniqueGroups = Array.from(hashToGroup.values()).sort((a, b) => {
    const rank = (sev) => (sev === 'FAILED' ? 0 : sev === 'HEALED' ? 1 : 2);
    const diff = rank(a.severity) - rank(b.severity);
    return diff !== 0 ? diff : a.step.stepIndex - b.step.stepIndex;
  });

  const jsonEvidenceItems = Array.from(jsonHashToGroup.values()).sort(
    (a, b) => a.associatedSteps[0].stepIndex - b.associatedSteps[0].stepIndex,
  );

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

  const jsonStepsWithEvidence = Array.from(jsonStepToEvidence.values()).filter(
    (e) => e.state === EVIDENCE_STATES.CAPTURED || e.state === EVIDENCE_STATES.SHARED,
  ).length;

  return {
    entries,
    uniqueImages: uniqueGroups,
    jsonEvidenceItems,
    jsonStepToEvidence,
    missingOrUnreadable,
    stepToEvidence,
    counts: {
      distinctImages,
      stepsWithEvidence,
      duplicateReferences,
      jsonDistinctImages: jsonEvidenceItems.length,
      jsonStepsWithEvidence,
      jsonDuplicateReferences: Math.max(0, jsonStepsWithEvidence - jsonEvidenceItems.length),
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

function getDefaultStateRoot() {
  return process.env.FLOWTRACE_STATE_DIR
    ? path.resolve(process.env.FLOWTRACE_STATE_DIR)
    : path.join(os.homedir(), '.flowtrace');
}

function getDefaultSpoolDir() {
  return path.join(getDefaultStateRoot(), 'publication-spool');
}

function getDefaultWorkerReportsDir() {
  return path.join(getDefaultStateRoot(), 'worker-reports');
}

function getDirSizeBytes(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += getDirSizeBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // Ignore transient stat race
      }
    }
  }
  return total;
}

function getTotalRecoveryBytes(
  spoolDir = null,
  workerReportsDir = getDefaultWorkerReportsDir(),
  activeCleanupDirs = [],
) {
  const targetSpoolDir = spoolDir || getDefaultSpoolDir();
  const activeSet = new Set((activeCleanupDirs || []).map((d) => path.resolve(d)));
  const countedDirs = new Set();
  let total = 0;

  if (fs.existsSync(targetSpoolDir)) {
    // Counts ALL spool metadata including dead-letter files
    total += getDirSizeBytes(targetSpoolDir);
    for (const file of fs.readdirSync(targetSpoolDir)) {
      if (!file.endsWith('.json') || file.endsWith('.deadletter.json')) continue;
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(targetSpoolDir, file), 'utf8'));
        if (entry.cleanupDir) {
          const resolved = path.resolve(entry.cleanupDir);
          if (!activeSet.has(resolved) && !countedDirs.has(resolved) && fs.existsSync(resolved)) {
            countedDirs.add(resolved);
            total += getDirSizeBytes(resolved);
          }
        } else {
          for (const p of [entry.pdfPath, entry.jsonPath]) {
            if (p && fs.existsSync(p)) {
              total += fs.statSync(p).size;
            }
          }
        }
      } catch {
        // Ignore malformed entry
      }
    }
  }

  // Also count ALL retained directories under workerReportsDir (dead-lettered, orphaned, failed-gen, quota-rejected)
  if (workerReportsDir && fs.existsSync(workerReportsDir)) {
    for (const entry of fs.readdirSync(workerReportsDir, { withFileTypes: true })) {
      const full = path.join(workerReportsDir, entry.name);
      const resolved = path.resolve(full);
      if (activeSet.has(resolved) || countedDirs.has(resolved)) continue;
      if (entry.isDirectory()) {
        countedDirs.add(resolved);
        total += getDirSizeBytes(resolved);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(resolved).size;
        } catch {}
      }
    }
  }

  return total;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function writeAttemptMarker(dirPath, { runId, attemptId, orgId }) {
  if (!dirPath) return;
  atomicWriteJson(path.join(dirPath, '.flowtrace-attempt.json'), {
    runId: String(runId || ''),
    attemptId: String(attemptId ?? ''),
    orgId: String(orgId || ''),
    createdAt: new Date().toISOString(),
  });
}

function isSafeAttemptCleanupDir(dirPath, expectedIdentity = null) {
  if (!dirPath) return false;
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return false;
  const base = path.basename(resolved).toLowerCase();
  if (!base || base === 'src' || base === 'flowtrace' || base === 'flowtrace-replayer' || base === 'recordings') {
    return false;
  }

  if (expectedIdentity && typeof expectedIdentity === 'object') {
    if (Array.isArray(expectedIdentity.allowedRoots) && expectedIdentity.allowedRoots.length > 0) {
      const inAllowedRoot = expectedIdentity.allowedRoots.some((root) => {
        const resRoot = path.resolve(root);
        return resolved.startsWith(resRoot + path.sep);
      });
      if (!inAllowedRoot) return false;
    }

    const markerPath = path.join(resolved, '.flowtrace-attempt.json');
    if (!fs.existsSync(markerPath)) {
      return false;
    }
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (
        expectedIdentity.orgId != null &&
        String(marker.orgId) !== String(expectedIdentity.orgId)
      ) {
        return false;
      }
      if (
        expectedIdentity.runId != null &&
        String(marker.runId) !== String(expectedIdentity.runId)
      ) {
        return false;
      }
      if (
        expectedIdentity.attemptId != null &&
        String(marker.attemptId) !== String(expectedIdentity.attemptId)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function pruneExpiredDevArtifacts(baseDir, maxAgeHours = 72, options = {}) {
  if (!baseDir || !fs.existsSync(baseDir)) {
    return { prunedCount: 0, freedBytes: 0 };
  }
  const protectedDirs = new Set(
    (options.activeCleanupDirs || []).map((d) => path.resolve(d)),
  );
  const targetSpoolDir = options.spoolDir || getDefaultSpoolDir();
  if (fs.existsSync(targetSpoolDir)) {
    for (const file of fs.readdirSync(targetSpoolDir)) {
      if (!file.endsWith('.json') || file.endsWith('.deadletter.json')) continue;
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(targetSpoolDir, file), 'utf8'));
        if (entry.cleanupDir) protectedDirs.add(path.resolve(entry.cleanupDir));
      } catch {}
    }
  }

  const cutoffMs = Date.now() - Math.max(1, Number(maxAgeHours) || 72) * 3600 * 1000;
  let prunedCount = 0;
  let freedBytes = 0;
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(baseDir, entry.name);
    if (protectedDirs.has(path.resolve(dirPath))) continue;
    if (!isSafeAttemptCleanupDir(dirPath)) continue;
    try {
      const stat = fs.statSync(dirPath);
      if (stat.mtimeMs < cutoffMs) {
        freedBytes += getDirSizeBytes(dirPath);
        fs.rmSync(dirPath, { recursive: true, force: true });
        prunedCount += 1;
      }
    } catch {
      // Best-effort per directory
    }
  }
  return { prunedCount, freedBytes };
}

async function uploadSingleArtifact({
  filePath,
  filename,
  contentType,
  runId,
  attemptId,
  orgId,
  authToken,
  controlPlaneUrl,
  uploadTarget,
  s3Helper,
  checkFenced = null,
  requireRemoteChecksum = true,
}) {
  const bytes = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const safeOrg = String(orgId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeRun = String(runId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeAttempt = String(attemptId || 1).replace(/[^a-zA-Z0-9_-]/g, '_');
  const storageKey = `${safeOrg}/${safeRun}/report/attempts/${safeAttempt}/${filename}`;

  const out = {
    sha256,
    bytes: bytes.byteLength,
    storageKey,
    controlPlane: null,
    s3: null,
    registration: null,
    published: false,
    fenced: false,
    terminalAuthError: false,
  };

  if (typeof checkFenced === 'function' && checkFenced()) {
    out.fenced = true;
    return out;
  }

  let ok = true;
  const authHeaders = {
    ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
    'x-attempt-count': String(attemptId || 1),
  };

  if (uploadTarget === 'control-plane' || uploadTarget === 'both') {
    try {
      const form = new FormData();
      form.append('kind', 'report');
      form.append('file', new Blob([bytes], { type: contentType }), filename);
      const res = await fetch(`${controlPlaneUrl}/api/v1/runs/${runId}/artifacts`, {
        method: 'POST',
        headers: authHeaders,
        body: form,
      });
      if (res.status === 409) {
        const errBody = await res.json().catch(() => null);
        const code = String(errBody?.error?.code || '');
        if (code === 'FENCING_CONFLICT') {
          out.fenced = true;
          out.terminalAuthError = true;
        }
      } else if (res.status === 403 || res.status === 404) {
        out.terminalAuthError = true;
      }
      const body = res.ok ? await res.json().catch(() => null) : null;
      const checksumMatch = requireRemoteChecksum
        ? Boolean(body?.artifact?.sha256) && String(body.artifact.sha256).toLowerCase() === sha256
        : !body?.artifact?.sha256 || String(body.artifact.sha256).toLowerCase() === sha256;
      out.controlPlane = {
        ok: res.ok && Boolean(body?.artifact?.id) && checksumMatch,
        status: res.status,
        artifactId: body?.artifact?.id || null,
        checksumMatch,
      };
      if (!out.controlPlane.ok) ok = false;
    } catch (err) {
      out.controlPlane = { ok: false, error: err.message };
      ok = false;
    }
  }

  if (typeof checkFenced === 'function' && checkFenced()) {
    out.fenced = true;
    out.published = false;
    return out;
  }

  if (uploadTarget === 's3' || uploadTarget === 'both') {
    try {
      const s3 = s3Helper || new S3Helper();
      const up = await s3.uploadFile(filePath, storageKey, {
        contentType,
        skipFolderPrefix: true,
        ifNoneMatch: true,
      });
      const uploadAccepted = Boolean(up && (up.etag || up.key));
      let checksumOk = false;
      let remoteSha256 = null;
      if (uploadAccepted && typeof s3.verifyObjectChecksum === 'function') {
        const verify = await s3.verifyObjectChecksum(up?.key || storageKey, sha256);
        checksumOk = Boolean(verify && verify.ok);
        remoteSha256 = verify?.remoteSha256 || null;
      } else if (uploadAccepted && !requireRemoteChecksum) {
        checksumOk = true;
      }
      out.s3 = {
        ok: checksumOk,
        key: up?.key || storageKey,
        bucket: up?.bucket || null,
        etag: up?.etag || null,
        remoteSha256,
      };
      if (!checksumOk) ok = false;
    } catch (err) {
      out.s3 = { ok: false, error: err.message };
      ok = false;
    }

    if (typeof checkFenced === 'function' && checkFenced()) {
      out.fenced = true;
      out.published = false;
      return out;
    }

    // R38: Register R2-stored report artifact in Control Plane (idempotent metadata registration)
    if (uploadTarget === 's3' && ok) {
      try {
        const regRes = await fetch(`${controlPlaneUrl}/api/v1/runs/${runId}/artifacts`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'report',
            storageKey,
            filename,
            mimeType: contentType,
            bytes: bytes.byteLength,
            sha256,
          }),
        });
        if (regRes.status === 409) {
          const errBody = await regRes.json().catch(() => null);
          if (errBody?.error?.code === 'FENCING_CONFLICT') {
            out.fenced = true;
            out.terminalAuthError = true;
          }
        } else if (regRes.status === 403 || regRes.status === 404) {
          out.terminalAuthError = true;
        }
        const regBody = regRes.ok ? await regRes.json().catch(() => null) : null;
        const checksumMatch = requireRemoteChecksum
          ? Boolean(regBody?.artifact?.sha256) && String(regBody.artifact.sha256).toLowerCase() === sha256
          : !regBody?.artifact?.sha256 || String(regBody.artifact.sha256).toLowerCase() === sha256;
        out.registration = {
          ok: regRes.ok && Boolean(regBody?.artifact?.id) && checksumMatch,
          status: regRes.status,
          artifactId: regBody?.artifact?.id || null,
          checksumMatch,
        };
        if (!out.registration.ok) ok = false;
      } catch (err) {
        out.registration = { ok: false, error: err.message };
        ok = false;
      }
    }
  }

  out.published = ok && !out.fenced;
  return out;
}

async function publishReportArtifacts({
  pdfPath,
  jsonPath = null,
  runId,
  attemptId = 1,
  orgId = 'default',
  executionToken = null,
  workerApiKey = null,
  controlPlaneUrl,
  uploadTarget = 'control-plane',
  artifactPolicy = null,
  cleanupDir = null,
  allowedCleanupRoots = null,
  spoolDir = null,
  isFenced = false,
  checkFenced = null,
  requireBothReports = false,
  s3Helper = null,
}) {
  const validTargets = new Set(['control-plane', 's3', 'both']);
  if (!validTargets.has(uploadTarget)) {
    throw new Error(`Unsupported uploadTarget "${uploadTarget}". Expected control-plane | s3 | both.`);
  }
  const effectiveMode = artifactPolicy?.mode || 'production';
  const requireRemoteChecksum = effectiveMode === 'production';
  const shouldCleanup = artifactPolicy ? Boolean(artifactPolicy.cleanupAfterPublication) : true;
  const authToken = executionToken || workerApiKey || process.env.FLOWTRACE_WORKER_API_KEY || null;

  if ((uploadTarget === 's3' || uploadTarget === 'both') && effectiveMode === 'production' && (!orgId || orgId === 'default')) {
    throw new Error('Explicit orgId is required for production S3/R2 report publication.');
  }

  const fencedNow = () => Boolean(isFenced || (typeof checkFenced === 'function' && checkFenced()));
  if (fencedNow()) {
    return {
      fenced: true,
      pdf: null,
      json: null,
      cleanedUp: false,
      spooled: false,
      retentionMode: effectiveMode,
    };
  }

  if (requireBothReports && (!pdfPath || !jsonPath)) {
    return {
      fenced: false,
      pdf: null,
      json: null,
      cleanedUp: false,
      spooled: false,
      error: 'Both pdfPath and jsonPath are required when requireBothReports is true.',
      retentionMode: effectiveMode,
    };
  }

  const pdfResult = pdfPath
    ? await uploadSingleArtifact({
        filePath: pdfPath,
        filename: 'execution-report.pdf',
        contentType: 'application/pdf',
        runId,
        attemptId,
        orgId,
        authToken,
        controlPlaneUrl,
        uploadTarget,
        s3Helper,
        checkFenced: fencedNow,
        requireRemoteChecksum,
      })
    : null;

  if (fencedNow() || pdfResult?.fenced) {
    return {
      fenced: true,
      pdf: pdfResult,
      json: null,
      cleanedUp: false,
      spooled: false,
      retentionMode: effectiveMode,
    };
  }

  const jsonResult = jsonPath
    ? await uploadSingleArtifact({
        filePath: jsonPath,
        filename: 'execution-details.json',
        contentType: 'application/json',
        runId,
        attemptId,
        orgId,
        authToken,
        controlPlaneUrl,
        uploadTarget,
        s3Helper,
        checkFenced: fencedNow,
        requireRemoteChecksum,
      })
    : null;

  if (fencedNow() || jsonResult?.fenced) {
    return {
      fenced: true,
      pdf: pdfResult,
      json: jsonResult,
      cleanedUp: false,
      spooled: false,
      retentionMode: effectiveMode,
    };
  }

  const pdfOk = !pdfPath || Boolean(pdfResult?.published);
  const jsonOk = requireBothReports ? Boolean(jsonResult?.published) : (!jsonResult || Boolean(jsonResult.published));
  const allSucceeded = pdfOk && jsonOk;
  let cleanedUp = false;
  let spooled = false;
  let spoolQuotaExceeded = false;

  const identity = { orgId, runId, attemptId, allowedRoots: allowedCleanupRoots };

  if (allSucceeded && shouldCleanup && isSafeAttemptCleanupDir(cleanupDir, identity) && fs.existsSync(cleanupDir)) {
    fs.rmSync(cleanupDir, { recursive: true, force: true });
    cleanedUp = true;
  } else if (!allSucceeded && !pdfResult?.terminalAuthError && !jsonResult?.terminalAuthError) {
    const targetSpoolDir = spoolDir || getDefaultSpoolDir();
    try {
      const maxSpoolBytes = artifactPolicy?.maxSpoolBytes || 256 * 1024 * 1024;
      const incomingBytes = (cleanupDir && fs.existsSync(cleanupDir))
        ? getDirSizeBytes(cleanupDir)
        : ((pdfPath && fs.existsSync(pdfPath) ? fs.statSync(pdfPath).size : 0) +
           (jsonPath && fs.existsSync(jsonPath) ? fs.statSync(jsonPath).size : 0));
      if (getTotalRecoveryBytes(targetSpoolDir) + incomingBytes > maxSpoolBytes) {
        spoolQuotaExceeded = true;
      } else {
        const safeOrg = String(orgId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeRun = String(runId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeAttempt = String(attemptId || 1).replace(/[^a-zA-Z0-9_-]/g, '_');
        const spoolFile = path.join(
          targetSpoolDir,
          `${safeOrg}__${safeRun}__attempt-${safeAttempt}.json`,
        );
        // R38-B: NEVER persist executionToken or any credential in spool files
        atomicWriteJson(spoolFile, {
          runId,
          attemptId,
          orgId,
          uploadTarget,
          controlPlaneUrl,
          pdfPath: pdfOk ? null : pdfPath,
          jsonPath: jsonOk ? null : jsonPath,
          cleanupDir,
          retentionMode: effectiveMode,
          cleanupAfterPublication: shouldCleanup,
          retryCount: 0,
          nextRetryAt: new Date(Date.now() + 2000).toISOString(),
          createdAt: new Date().toISOString(),
        });
        spooled = true;
      }
    } catch {
      // Spool best-effort; cleanupDir remains intact
    }
  }

  return {
    fenced: false,
    sha256: pdfResult?.sha256 || null,
    bytes: pdfResult?.bytes || 0,
    controlPlane: pdfResult?.controlPlane || null,
    s3: pdfResult?.s3 || null,
    pdf: pdfResult,
    json: jsonResult,
    cleanedUp,
    spooled,
    spoolQuotaExceeded,
    retentionMode: effectiveMode,
  };
}

async function flushPublicationSpool({
  spoolDir = null,
  artifactPolicy = null,
  workerApiKey = null,
  allowedCleanupRoots = null,
  s3Helper = null,
  checkFenced = null,
  forceRetryNow = false,
} = {}) {
  const targetSpoolDir = spoolDir || getDefaultSpoolDir();
  if (!fs.existsSync(targetSpoolDir)) {
    return { processed: 0, flushed: 0, deferred: 0, deadLettered: 0 };
  }
  const files = fs
    .readdirSync(targetSpoolDir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.deadletter.json'));
  let processed = 0;
  let flushed = 0;
  let deferred = 0;
  let deadLettered = 0;
  const recoveryToken = workerApiKey || process.env.FLOWTRACE_WORKER_API_KEY || null;

  for (const file of files) {
    if (typeof checkFenced === 'function' && checkFenced()) break;
    const fullPath = path.join(targetSpoolDir, file);
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      continue;
    }
    if (!forceRetryNow && entry.nextRetryAt && Date.parse(entry.nextRetryAt) > Date.now()) {
      deferred += 1;
      continue;
    }
    processed += 1;

    const missingPdf = entry.pdfPath && !fs.existsSync(entry.pdfPath);
    const missingJson = entry.jsonPath && !fs.existsSync(entry.jsonPath);
    if (missingPdf || missingJson) {
      atomicWriteJson(`${fullPath}.deadletter.json`, {
        ...entry,
        reason: 'Artifact file missing during spool recovery',
        deadLetteredAt: new Date().toISOString(),
      });
      fs.rmSync(fullPath, { force: true });
      deadLettered += 1;
      continue;
    }

    const effectivePolicy = {
      ...(artifactPolicy || {}),
      mode: entry.retentionMode || artifactPolicy?.mode || 'production',
      cleanupAfterPublication:
        entry.cleanupAfterPublication !== undefined
          ? Boolean(entry.cleanupAfterPublication)
          : (artifactPolicy ? Boolean(artifactPolicy.cleanupAfterPublication) : true),
    };

    const res = await publishReportArtifacts({
      pdfPath: entry.pdfPath || null,
      jsonPath: entry.jsonPath || null,
      runId: entry.runId,
      attemptId: entry.attemptId,
      orgId: entry.orgId,
      workerApiKey: recoveryToken,
      controlPlaneUrl: entry.controlPlaneUrl,
      uploadTarget: entry.uploadTarget || 'control-plane',
      artifactPolicy: { ...effectivePolicy, cleanupAfterPublication: false },
      cleanupDir: null,
      spoolDir: null,
      requireBothReports: false,
      s3Helper,
      checkFenced,
    });

    const identity = {
      orgId: entry.orgId,
      runId: entry.runId,
      attemptId: entry.attemptId,
      allowedRoots: allowedCleanupRoots,
    };

    if (res.fenced || res.pdf?.terminalAuthError || res.json?.terminalAuthError) {
      atomicWriteJson(`${fullPath}.deadletter.json`, {
        ...entry,
        reason: res.fenced ? 'Attempt fenced/superseded' : 'Terminal authorization rejection',
        deadLetteredAt: new Date().toISOString(),
      });
      if (effectivePolicy.cleanupAfterPublication && isSafeAttemptCleanupDir(entry.cleanupDir, identity) && fs.existsSync(entry.cleanupDir)) {
        fs.rmSync(entry.cleanupDir, { recursive: true, force: true });
      }
      fs.rmSync(fullPath, { force: true });
      deadLettered += 1;
      continue;
    }

    const pdfDone = !entry.pdfPath || Boolean(res.pdf?.published);
    const jsonDone = !entry.jsonPath || Boolean(res.json?.published);
    if (pdfDone && jsonDone) {
      if (effectivePolicy.cleanupAfterPublication && isSafeAttemptCleanupDir(entry.cleanupDir, identity) && fs.existsSync(entry.cleanupDir)) {
        fs.rmSync(entry.cleanupDir, { recursive: true, force: true });
      }
      fs.rmSync(fullPath, { force: true });
      flushed += 1;
    } else {
      const nextRetryCount = (Number(entry.retryCount) || 0) + 1;
      if (nextRetryCount >= 20) {
        atomicWriteJson(`${fullPath}.deadletter.json`, {
          ...entry,
          retryCount: nextRetryCount,
          deadLetteredAt: new Date().toISOString(),
        });
        fs.rmSync(fullPath, { force: true });
        deadLettered += 1;
      } else {
        const delayMs = Math.min(300000, 2000 * Math.pow(2, nextRetryCount));
        atomicWriteJson(fullPath, {
          ...entry,
          pdfPath: pdfDone ? null : entry.pdfPath,
          jsonPath: jsonDone ? null : entry.jsonPath,
          retryCount: nextRetryCount,
          nextRetryAt: new Date(Date.now() + delayMs).toISOString(),
        });
        deferred += 1;
      }
    }
  }

  return { processed, flushed, deferred, deadLettered };
}

module.exports = {
  EVIDENCE_STATES,
  resolveContainedScreenshotPath,
  encodeScreenshot,
  createTargetDetailCrop,
  prepareEvidenceManifest,
  renderEvidencePages,
  publishReportArtifacts,
  flushPublicationSpool,
  pruneExpiredDevArtifacts,
  writeAttemptMarker,
  isSafeAttemptCleanupDir,
  getDefaultStateRoot,
  getDefaultSpoolDir,
  getDefaultWorkerReportsDir,
  getDirSizeBytes,
  getTotalRecoveryBytes,
};

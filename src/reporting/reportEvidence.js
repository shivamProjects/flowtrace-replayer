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

function isSafeAttemptCleanupDir(dirPath) {
  if (!dirPath) return false;
  const resolved = path.resolve(dirPath);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return false;
  const base = path.basename(resolved).toLowerCase();
  if (!base || base === 'src' || base === 'flowtrace' || base === 'flowtrace-replayer' || base === 'recordings') {
    return false;
  }
  return true;
}

async function uploadSingleArtifact({
  filePath,
  filename,
  contentType,
  runId,
  attemptId,
  orgId,
  executionToken,
  controlPlaneUrl,
  uploadTarget,
  s3Helper,
}) {
  const bytes = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const safeOrg = String(orgId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeRun = String(runId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeAttempt = String(attemptId || 1).replace(/[^a-zA-Z0-9_-]/g, '_');
  const storageKey = `organizations/${safeOrg}/runs/${safeRun}/attempts/${safeAttempt}/${filename}`;

  const out = {
    sha256,
    bytes: bytes.byteLength,
    storageKey,
    controlPlane: null,
    s3: null,
    registration: null,
    published: false,
  };

  let ok = true;

  if (uploadTarget === 'control-plane' || uploadTarget === 'both') {
    try {
      const form = new FormData();
      form.append('kind', 'report');
      form.append('file', new Blob([bytes], { type: contentType }), filename);
      const res = await fetch(`${controlPlaneUrl}/api/v1/runs/${runId}/artifacts`, {
        method: 'POST',
        headers: { authorization: `Bearer ${executionToken}` },
        body: form,
      });
      const body = res.ok ? await res.json().catch(() => null) : null;
      out.controlPlane = {
        ok: res.ok && Boolean(body?.artifact?.id),
        status: res.status,
        artifactId: body?.artifact?.id || null,
      };
      if (!out.controlPlane.ok) ok = false;
    } catch (err) {
      out.controlPlane = { ok: false, error: err.message };
      ok = false;
    }
  }

  if (uploadTarget === 's3' || uploadTarget === 'both') {
    try {
      const s3 = s3Helper || new S3Helper();
      const up = await s3.uploadFile(filePath, storageKey, { contentType });
      const verified = Boolean(up && (up.etag || up.key));
      out.s3 = { ok: verified, key: up?.key || storageKey, bucket: up?.bucket || null, etag: up?.etag || null };
      if (!verified) ok = false;
    } catch (err) {
      out.s3 = { ok: false, error: err.message };
      ok = false;
    }

    // R38: Register R2-stored report artifact in Control Plane (idempotent metadata registration)
    if (uploadTarget === 's3' && ok) {
      try {
        const regRes = await fetch(`${controlPlaneUrl}/api/v1/runs/${runId}/artifacts`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${executionToken}`,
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
        const regBody = regRes.ok ? await regRes.json().catch(() => null) : null;
        out.registration = {
          ok: regRes.ok && Boolean(regBody?.artifact?.id),
          status: regRes.status,
          artifactId: regBody?.artifact?.id || null,
        };
        if (!out.registration.ok) ok = false;
      } catch (err) {
        out.registration = { ok: false, error: err.message };
        ok = false;
      }
    }
  }

  out.published = ok;
  return out;
}

async function publishReportArtifacts({
  pdfPath,
  jsonPath = null,
  runId,
  attemptId = 1,
  orgId = 'default',
  executionToken,
  controlPlaneUrl,
  uploadTarget = 'control-plane',
  artifactPolicy = null,
  cleanupDir = null,
  spoolDir = null,
  isFenced = false,
  s3Helper = null,
}) {
  const validTargets = new Set(['control-plane', 's3', 'both']);
  if (!validTargets.has(uploadTarget)) {
    throw new Error(`Unsupported uploadTarget "${uploadTarget}". Expected control-plane | s3 | both.`);
  }
  if (isFenced) {
    return {
      fenced: true,
      pdf: null,
      json: null,
      cleanedUp: false,
      spooled: false,
      retentionMode: artifactPolicy?.mode || 'production',
    };
  }

  const pdfResult = await uploadSingleArtifact({
    filePath: pdfPath,
    filename: 'execution-report.pdf',
    contentType: 'application/pdf',
    runId,
    attemptId,
    orgId,
    executionToken,
    controlPlaneUrl,
    uploadTarget,
    s3Helper,
  });

  const jsonResult = jsonPath
    ? await uploadSingleArtifact({
        filePath: jsonPath,
        filename: 'execution-details.json',
        contentType: 'application/json',
        runId,
        attemptId,
        orgId,
        executionToken,
        controlPlaneUrl,
        uploadTarget,
        s3Helper,
      })
    : null;

  const allSucceeded = pdfResult.published && (!jsonResult || jsonResult.published);
  const shouldCleanup = artifactPolicy ? Boolean(artifactPolicy.cleanupAfterPublication) : true;
  let cleanedUp = false;
  let spooled = false;

  if (allSucceeded && shouldCleanup && isSafeAttemptCleanupDir(cleanupDir) && fs.existsSync(cleanupDir)) {
    fs.rmSync(cleanupDir, { recursive: true, force: true });
    cleanedUp = true;
  } else if (!allSucceeded && spoolDir) {
    try {
      fs.mkdirSync(spoolDir, { recursive: true });
      const spoolFile = path.join(spoolDir, `${String(runId).replace(/[^a-zA-Z0-9_-]/g, '_')}-attempt-${attemptId}.json`);
      fs.writeFileSync(
        spoolFile,
        JSON.stringify(
          {
            runId,
            attemptId,
            orgId,
            uploadTarget,
            pdfPath: pdfResult.published ? null : pdfPath,
            jsonPath: jsonResult && !jsonResult.published ? jsonPath : null,
            cleanupDir,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );
      spooled = true;
    } catch {
      // Spool best-effort; cleanupDir remains intact
    }
  }

  return {
    fenced: false,
    sha256: pdfResult.sha256,
    bytes: pdfResult.bytes,
    controlPlane: pdfResult.controlPlane,
    s3: pdfResult.s3,
    pdf: pdfResult,
    json: jsonResult,
    cleanedUp,
    spooled,
    retentionMode: artifactPolicy?.mode || 'production',
  };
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

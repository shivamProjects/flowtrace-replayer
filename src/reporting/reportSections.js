/**
 * FlowTrace PDF Report V2 — Cohesive Section Renderers (R01–R38)
 */

const { PAGE, COLORS, FONTS } = require('./reportConfig');
const layout = require('./reportLayout');

function recordSectionLocation(doc, sectionTracker, destName) {
  if (!sectionTracker || !destName) return;
  try {
    const range = doc.bufferedPageRange();
    const pageIndex = Math.max(0, (range?.count || 1) - 1);
    sectionTracker.sections.set(destName, { pageNum: pageIndex + 1, y: doc.y });
  } catch {
    // Ignore if bufferPages not active
  }
}

function renderExecutiveSummary(doc, model, evidenceManifest, sectionTracker = null, profile = null) {
  layout.setRunningHeaderRunId(model.run.runId);
  layout.drawHeader(doc);
  doc.y = PAGE.marginTop - 4;
  layout.addBookmark(doc, 'Executive Summary', 'section_summary', doc.y);
  recordSectionLocation(doc, sectionTracker, 'section_summary');

  // R02: Compact header block with eyebrow + title
  const topY = doc.y;
  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(COLORS.brand)
    .text(String(model.run.applicationLabel).toUpperCase(), PAGE.marginLeft, topY, {
      width: PAGE.contentWidth,
    });

  doc.y = topY + 13;
  doc
    .font(FONTS.bold)
    .fontSize(17.5)
    .fillColor(COLORS.text)
    .text(model.run.flowName, PAGE.marginLeft, doc.y, { width: PAGE.contentWidth });
  doc.y += 22;

  const subParts = [
    model.run.suiteName,
    model.run.recordingVersion !== '—' ? `Recording ${model.run.recordingVersion}` : null,
  ].filter(Boolean);
  const subText = subParts.length > 0 ? subParts.join(' · ') : `Flow ${model.run.flowCode}`;
  doc.font(FONTS.regular).fontSize(9).fillColor(COLORS.textMuted).text(subText, PAGE.marginLeft, doc.y);
  doc.y += 16;

  // R34: Unified Execution Outcome Card (status headline + duration + 4 inline metrics + outcome bar)
  const outcomeTheme = layout.statusTheme(model.run.status);
  const outcomeHeadline =
    model.run.status === 'PASSED'
      ? 'Execution passed'
      : model.run.status === 'FAILED'
        ? 'Execution failed'
        : `Execution ${String(model.run.status || 'completed').toLowerCase()}`;
  const outcomeSub =
    model.metrics.plannedSteps > 0
      ? `${model.metrics.passedCount} of ${model.metrics.plannedSteps} planned steps completed successfully`
      : 'No planned steps recorded';

  const cardY = doc.y;
  const cardH = 104;
  doc.roundedRect(PAGE.marginLeft, cardY, PAGE.contentWidth, cardH, 6).lineWidth(0.75).fillAndStroke(COLORS.surface, COLORS.border);

  // Status dot + headline on left; duration on right
  doc.circle(PAGE.marginLeft + 16, cardY + 18, 6).lineWidth(1.5).strokeColor(outcomeTheme.fg).stroke();
  doc
    .font(FONTS.bold)
    .fontSize(11)
    .fillColor(outcomeTheme.fg)
    .text(outcomeHeadline, PAGE.marginLeft + 28, cardY + 11, { width: PAGE.contentWidth - 130 });
  doc
    .font(FONTS.regular)
    .fontSize(8)
    .fillColor(COLORS.textSecondary)
    .text(outcomeSub, PAGE.marginLeft + 28, cardY + 25, { width: PAGE.contentWidth - 130 });

  doc
    .font(FONTS.bold)
    .fontSize(11.5)
    .fillColor(COLORS.text)
    .text(model.run.durationLabel, PAGE.marginLeft, cardY + 11, { width: PAGE.contentWidth - 12, align: 'right' });
  doc
    .font(FONTS.regular)
    .fontSize(7.5)
    .fillColor(COLORS.textMuted)
    .text('Total duration', PAGE.marginLeft, cardY + 25, { width: PAGE.contentWidth - 12, align: 'right' });

  doc
    .moveTo(PAGE.marginLeft + 12, cardY + 40)
    .lineTo(PAGE.marginLeft + PAGE.contentWidth - 12, cardY + 40)
    .lineWidth(0.5)
    .strokeColor(COLORS.border)
    .stroke();

  // 4 inline metrics
  const inlineMetrics = [
    { label: 'Planned', value: String(model.metrics.plannedSteps), color: COLORS.text },
    { label: 'Passed', value: String(model.metrics.passedCount), color: COLORS.passed },
    { label: 'Failed', value: String(model.metrics.failedCount), color: model.metrics.failedCount > 0 ? COLORS.failed : COLORS.text },
    { label: 'Recovered', value: String(model.metrics.healedCount), color: model.metrics.healedCount > 0 ? COLORS.warning : COLORS.text },
  ];
  const mColW = (PAGE.contentWidth - 24) / 4;
  inlineMetrics.forEach((m, i) => {
    const mx = PAGE.marginLeft + 12 + i * mColW;
    doc.font(FONTS.regular).fontSize(7.5).fillColor(COLORS.textMuted).text(m.label, mx, cardY + 46, { width: mColW - 6 });
    doc.font(FONTS.bold).fontSize(12.5).fillColor(m.color).text(m.value, mx, cardY + 57, { width: mColW - 6 });
  });

  // Proportional outcome bar inside card
  const barW = PAGE.contentWidth - 24;
  const barH = 5;
  const barX = PAGE.marginLeft + 12;
  const barY = cardY + 76;
  const total = Math.max(1, model.metrics.plannedSteps);
  const directPassed = Math.max(0, model.metrics.passedCount - model.metrics.healedCount);
  const passW = (directPassed / total) * barW;
  const healW = (model.metrics.healedCount / total) * barW;
  const failW = (model.metrics.failedCount / total) * barW;
  const remW = Math.max(0, barW - passW - healW - failW);

  doc.roundedRect(barX, barY, barW, barH, 2.5).fill(COLORS.surfaceAlt);
  if (passW > 0) doc.rect(barX, barY, passW, barH).fill(COLORS.passed);
  if (healW > 0) doc.rect(barX + passW, barY, healW, barH).fill(COLORS.warning);
  if (failW > 0) doc.rect(barX + passW + healW, barY, failW, barH).fill(COLORS.failed);
  if (remW > 0) doc.rect(barX + passW + healW + failW, barY, remW, barH).fill('#CBD5E1');

  const distParts = [
    model.metrics.healedCount > 0
      ? `${directPassed} passed without healing`
      : `${model.metrics.passedCount} passed`,
  ];
  if (model.metrics.failedCount > 0) distParts.push(`${model.metrics.failedCount} failed`);
  if (model.metrics.skippedCount > 0) distParts.push(`${model.metrics.skippedCount} skipped`);
  if (model.metrics.unexecutedCount > 0) distParts.push(`${model.metrics.unexecutedCount} not executed`);
  doc
    .font(FONTS.regular)
    .fontSize(7.5)
    .fillColor(COLORS.passed)
    .text(distParts.join('  ·  '), barX, barY + 9, { width: barW * 0.72 });
  if (model.metrics.healedCount > 0) {
    doc
      .font(FONTS.bold)
      .fontSize(7.5)
      .fillColor(COLORS.warning)
      .text(`${model.metrics.healedCount} recovered`, barX, barY + 9, { width: barW, align: 'right' });
  }

  doc.y = cardY + cardH + 12;

  // R02 / R07: Prominent failure callout directly on Page 1 for failed runs
  if (model.failedSteps.length > 0 || (model.run.status !== 'PASSED' && model.run.errorMessage)) {
    const firstFailed = model.failedSteps[0];
    const headline = firstFailed
      ? `Execution stopped at step ${firstFailed.code} — ${firstFailed.description}`
      : `Execution ended with status ${model.run.status}`;
    const detail = firstFailed?.error || model.run.errorMessage || 'No failure diagnostic message recorded.';
    const ev = firstFailed ? evidenceManifest?.stepToEvidence?.get(firstFailed.code) : null;

    const detailH = doc.heightOfString(detail, { width: PAGE.contentWidth - 20 });
    const boxH = 38 + detailH + 14;
    layout.ensurePageSpace(doc, boxH + 8);
    const fy = doc.y;

    doc.roundedRect(PAGE.marginLeft, fy, PAGE.contentWidth, boxH, 5).fillAndStroke(COLORS.failedBg, COLORS.failed);
    doc
      .font(FONTS.bold)
      .fontSize(9)
      .fillColor(COLORS.failed)
      .text(headline, PAGE.marginLeft + 10, fy + 8, { width: PAGE.contentWidth - 20 });
    doc
      .font(FONTS.regular)
      .fontSize(8.5)
      .fillColor(COLORS.textSecondary)
      .text(detail, PAGE.marginLeft + 10, fy + 22, { width: PAGE.contentWidth - 20 });

    const footY = fy + boxH - 14;
    if (ev) {
      doc
        .font(FONTS.bold)
        .fontSize(8)
        .fillColor(COLORS.link)
        .text(`View failure evidence ${ev.evidenceId}`, PAGE.marginLeft + 10, footY, {
          goTo: ev.destName,
          underline: true,
        });
    }
    if (model.metrics.unexecutedCount > 0) {
      doc
        .font(FONTS.regular)
        .fontSize(7.5)
        .fillColor(COLORS.textMuted)
        .text(`${model.metrics.unexecutedCount} subsequent step(s) not executed`, PAGE.marginLeft, footY, {
          width: PAGE.contentWidth - 10,
          align: 'right',
        });
    }
    doc.y = fy + boxH + 10;
  }

  // Execution context grid (includes Execution coverage & Executed-step pass rate)
  doc.y = layout.drawKeyValueGrid(
    doc,
    [
      ['Environment', model.run.environmentName],
      ['Execution coverage', `${model.metrics.executionCoverageLabel} (${model.metrics.executedPassRateLabel} executed pass)`],
      ['Triggered by', model.run.triggeredBy],
      ['Trigger type', model.run.triggerType],
      ['Started', model.run.startedAt],
      ['Completed', model.run.completedAt],
      ['Worker', model.run.workerNode],
      ['Browser / Protocol', `${model.run.browser} · ${model.run.protocolVersion}`],
    ],
    doc.y,
  ) + 4;

  // Business outputs (when present)
  if (model.outputs.length > 0) {
    renderBusinessOutputsBox(doc, model);
  }

  // R34: Execution observations bullets
  renderExecutionObservations(doc, model, evidenceManifest);

  // R33 / R43: Compact dynamic consecutively-numbered Report Contents index for long reports (> 15 steps)
  if (model.steps.length > 15) {
    renderReportContentsIndex(doc, model, evidenceManifest, sectionTracker, profile);
  }
}

function renderExecutionObservations(doc, model, evidenceManifest) {
  const bullets = [];
  if (model.metrics.failedCount === 0 && model.metrics.unexecutedCount === 0) {
    bullets.push({ color: COLORS.passed, text: 'No failed or unexecuted steps.' });
  } else {
    const parts = [];
    if (model.metrics.failedCount > 0) parts.push(`${model.metrics.failedCount} failed`);
    if (model.metrics.unexecutedCount > 0) parts.push(`${model.metrics.unexecutedCount} not executed`);
    bullets.push({ color: COLORS.failed, text: `Incomplete or failed steps: ${parts.join(', ')}.` });
  }
  if (model.metrics.healedCount > 0) {
    bullets.push({ color: COLORS.warning, text: `${model.metrics.healedCount} step(s) required locator recovery.` });
  }
  const distinct = evidenceManifest?.counts?.distinctImages ?? 0;
  bullets.push({
    color: COLORS.textSecondary,
    text: `${distinct} distinct screenshot(s) across ${model.steps.length} step record(s).`,
  });

  const blockH = 22 + bullets.length * 14;
  if (doc.y + blockH > PAGE.height - PAGE.marginBottom) return;

  const y = doc.y;
  doc.font(FONTS.bold).fontSize(8.5).fillColor(COLORS.text).text('Execution observations', PAGE.marginLeft, y);
  let cy = y + 14;
  for (const b of bullets) {
    doc.circle(PAGE.marginLeft + 4, cy + 4, 2.2).fill(b.color);
    doc.font(FONTS.regular).fontSize(8).fillColor(COLORS.textSecondary).text(b.text, PAGE.marginLeft + 12, cy, {
      width: PAGE.contentWidth - 14,
    });
    cy += 13.5;
  }
  doc.y = cy + 6;
}

function renderReportContentsIndex(doc, model, evidenceManifest, sectionTracker, profile = null) {
  const hasAnalysis =
    (profile ? profile.includeAnalysis !== false : true) &&
    (model.phases.length > 0 || model.slowestSteps.length > 0);
  const hasHealing = model.healedSteps.length > 0;
  const hasEvidence =
    (evidenceManifest?.uniqueImages?.length || 0) + (evidenceManifest?.missingOrUnreadable?.length || 0) > 0;
  const hasParams = Boolean(profile?.includeParameters) && model.parameters.length > 0;
  const hasAudit =
    Boolean(profile?.includeAuditTrail) &&
    (model.auditTrail.length > 0 || (evidenceManifest?.uniqueImages?.length || 0) > 0);

  // R33 / R43: Derive directly from the enabled & rendered section registry
  const rawItems = [
    ['Executive summary', 'section_summary'],
    hasAnalysis ? ['Execution analysis & slowest steps', 'section_analysis'] : null,
    hasHealing ? ['AI self-healing evidence', 'section_healing'] : null,
    ['Step execution details', 'section_step_details'],
    hasEvidence ? ['Visual execution evidence', 'section_evidence'] : null,
    hasParams ? ['Execution parameters', 'section_parameters'] : null,
    hasAudit ? ['Audit trail & evidence hashes', 'section_audit'] : null,
    ['Technical metadata & integrity', 'section_metadata'],
  ].filter(Boolean);

  const items = rawItems.map((pair, idx) => [String(idx + 1).padStart(2, '0'), pair[0], pair[1]]);

  const boxH = 24 + items.length * 15 + 6;
  layout.ensurePageSpace(doc, boxH + 8);
  const y = doc.y;
  const pageIdx = Math.max(0, (doc.bufferedPageRange()?.count || 1) - 1);

  doc.roundedRect(PAGE.marginLeft, y, PAGE.contentWidth, boxH, 5).fillAndStroke(COLORS.surface, COLORS.border);
  doc.font(FONTS.bold).fontSize(8).fillColor(COLORS.textMuted).text('REPORT CONTENTS (CLICK TO JUMP)', PAGE.marginLeft + 12, y + 8);
  let cy = y + 23;
  for (const [num, label, dest] of items) {
    doc.font(FONTS.bold).fontSize(8).fillColor(COLORS.textMuted).text(num, PAGE.marginLeft + 12, cy, { width: 22 });
    doc
      .font(FONTS.bold)
      .fontSize(8.5)
      .fillColor(COLORS.link)
      .text(label, PAGE.marginLeft + 34, cy, { goTo: dest, underline: true });
    if (sectionTracker) {
      sectionTracker.contentsRows.push({ pageIndex: pageIdx, y: cy, dest });
    }
    cy += 15;
  }
  doc.y = y + boxH + 10;
}

function renderBusinessOutputsBox(doc, model) {
  const rowH = 16;
  const boxH = 24 + model.outputs.length * rowH + 8;
  layout.ensurePageSpace(doc, boxH + 8);
  const y = doc.y;
  doc.roundedRect(PAGE.marginLeft, y, PAGE.contentWidth, boxH, 5).fillAndStroke(COLORS.surface, COLORS.border);
  doc.font(FONTS.bold).fontSize(8).fillColor(COLORS.textMuted).text('BUSINESS OUTCOME', PAGE.marginLeft + 12, y + 8);
  let cy = y + 24;
  for (const [key, val] of model.outputs) {
    const valStr = typeof val === 'object' && val !== null ? JSON.stringify(val) : String(val ?? '—');
    doc.font(FONTS.regular).fontSize(8.5).fillColor(COLORS.textSecondary).text(String(key), PAGE.marginLeft + 12, cy, { width: 220, ellipsis: true });
    doc.font(FONTS.bold).fontSize(8.5).fillColor(COLORS.text).text(valStr, PAGE.marginLeft + 235, cy, { width: PAGE.contentWidth - 247, align: 'right', ellipsis: true });
    cy += rowH;
  }
  doc.y = y + boxH + 10;
}

function renderExecutionAnalysis(doc, model, sectionTracker = null) {
  if (model.phases.length === 0 && model.slowestSteps.length === 0) return;

  // R03 / R19: Share page space naturally and register bookmark AFTER ensurePageSpace
  layout.ensurePageSpace(doc, 130);
  layout.addBookmark(doc, 'Execution Analysis', 'section_analysis', doc.y);
  recordSectionLocation(doc, sectionTracker, 'section_analysis');
  layout.drawSectionTitle(
    doc,
    'Execution Analysis',
    `${model.metrics.plannedSteps} planned · ${model.metrics.executedSteps} executed · Wall-clock ${model.run.durationLabel}`,
  );

  if (model.phases.length > 0) {
    const maxPhaseMs = Math.max(1, ...model.phases.map((p) => p.durationMs));
    model.phases.forEach((p, idx) => {
      layout.ensurePageSpace(doc, 38);
      const y = doc.y;
      doc.font(FONTS.bold).fontSize(9).fillColor(COLORS.text).text(`${idx + 1}. ${p.name}`, PAGE.marginLeft, y);
      const durText = p.hasMeasuredDuration ? `${(p.durationMs / 1000).toFixed(1)}s` : '—';
      doc.font(FONTS.bold).fontSize(8.5).fillColor(COLORS.textMuted).text(durText, PAGE.marginLeft, y, {
        width: PAGE.contentWidth,
        align: 'right',
      });
      const barY = y + 13;
      const fillW = p.hasMeasuredDuration ? Math.max(6, (p.durationMs / maxPhaseMs) * PAGE.contentWidth) : 0;
      doc.roundedRect(PAGE.marginLeft, barY, PAGE.contentWidth, 5, 2.5).fill(COLORS.surfaceAlt);
      if (fillW > 0) doc.roundedRect(PAGE.marginLeft, barY, fillW, 5, 2.5).fill(COLORS.brand);

      // R10: Accurate phase counts (never label failed/unexecuted as "completed")
      const statusParts = [`${p.passed}/${p.steps.length} passed`];
      if (p.failed > 0) statusParts.push(`${p.failed} failed`);
      if (p.unexecuted > 0) statusParts.push(`${p.unexecuted} not executed`);
      doc.font(FONTS.regular).fontSize(7.5).fillColor(COLORS.textMuted).text(statusParts.join(' · '), PAGE.marginLeft, barY + 8);
      doc.y = barY + 22;
    });
    doc.y += 4;
  }

  if (model.slowestSteps.length > 0) {
    // R41: Reserve heading + table header + entire short table so heading never orphans
    const neededH = 14 + 20 + Math.min(8, model.slowestSteps.length) * 24 + 8;
    layout.ensurePageSpace(doc, neededH);
    doc.font(FONTS.bold).fontSize(10).fillColor(COLORS.text).text('Slowest Executed Steps', PAGE.marginLeft, doc.y);
    doc.y += 14;
    layout.drawTable(doc, {
      keepShortTogether: true,
      columns: [
        { key: 'code', label: 'Step', width: 50, font: FONTS.bold },
        { key: 'description', label: 'Action', width: PAGE.contentWidth - 120 },
        { key: 'durationLabel', label: 'Duration', width: 70, align: 'right', font: FONTS.bold },
      ],
      rows: model.slowestSteps,
    });
  }
}

function renderHealingSummary(doc, model, evidenceManifest, sectionTracker = null) {
  if (model.healedSteps.length === 0) return;

  layout.ensurePageSpace(doc, 100);
  layout.addBookmark(doc, 'AI Self-Healing', 'section_healing', doc.y);
  recordSectionLocation(doc, sectionTracker, 'section_healing');
  layout.drawSectionTitle(doc, 'AI Self-Healing Evidence', `${model.healedSteps.length} locator recovery event(s)`);

  layout.drawTable(doc, {
    columns: [
      { key: 'code', label: 'Step', width: 42, font: FONTS.bold },
      { key: 'description', label: 'Action', width: 120 },
      { key: 'originalLocator', label: 'Original Locator', width: 135, fontSize: 7.5 },
      { key: 'recoveredLocator', label: 'Recovered Locator', width: 145, fontSize: 7.5 },
      {
        key: 'evidenceLabel',
        label: 'Evidence',
        width: PAGE.contentWidth - 442,
        align: 'right',
        color: (r) => (r.destName ? COLORS.link : COLORS.textMuted),
        goTo: (r) => r.destName,
      },
    ],
    rows: model.healedSteps.map((s) => {
      const ev = evidenceManifest?.stepToEvidence?.get(s.code);
      return {
        code: s.code,
        description: s.description,
        originalLocator: s.originalLocator || '—',
        recoveredLocator: s.recoveredLocator || s.healStrategy || 'Recovered',
        evidenceLabel: ev ? ev.evidenceId : '—',
        destName: ev ? ev.destName : undefined,
      };
    }),
  });
}

function renderStepTimeline(doc, model, evidenceManifest, sectionTracker = null) {
  const phaseSub = model.phases.length > 0 ? ` · ${model.phases.length} execution phase(s)` : '';
  const hasExcluded = Array.from(evidenceManifest?.stepToEvidence?.values() || []).some(
    (e) => e.state === 'Excluded by profile',
  );
  const legendSuffix = hasExcluded ? ' · EXCLUDED = omitted by profile · N/A = unexecuted' : '';
  const stepSubtitle = `${model.steps.length} step(s)${phaseSub} · Click E-XXX to jump to screenshot${legendSuffix}`;

  // R41: Reserve heading + table header + phase header (if any) + first row so heading never orphans
  const titleH = layout.measureSectionTitleHeight(doc, 'Step Execution Details', stepSubtitle);
  const firstStepReserve = model.phases.length > 0 ? 20 + 22 + 34 : 20 + 34;
  layout.ensurePageSpace(doc, titleH + firstStepReserve);

  layout.addBookmark(doc, 'Step Execution Details', 'section_step_details', doc.y);
  recordSectionLocation(doc, sectionTracker, 'section_step_details');
  layout.drawSectionTitle(doc, 'Step Execution Details', stepSubtitle, 'section_step_details', doc.y);

  // R35: Build phase-grouped rows when phases exist, with subtle failed/healed row backgrounds
  const phaseMap = new Map();
  model.phases.forEach((p, idx) => {
    const durText = p.hasMeasuredDuration ? `${(p.durationMs / 1000).toFixed(1)}s` : '—';
    const summaryParts = [`${p.passed}/${p.steps.length} passed`];
    if (p.failed > 0) summaryParts.push(`${p.failed} failed`);
    if (p.unexecuted > 0) summaryParts.push(`${p.unexecuted} not executed`);
    summaryParts.push(durText);
    phaseMap.set(p.name, {
      title: `${String(idx + 1).padStart(2, '0')} · ${p.name}`,
      summary: summaryParts.join(' · '),
    });
  });

  const rows = [];
  let lastPhase = null;
  for (const s of model.steps) {
    if (model.phases.length > 0 && s.phase && s.phase !== lastPhase) {
      lastPhase = s.phase;
      const pInfo = phaseMap.get(s.phase) || { title: s.phase, summary: '' };
      rows.push({
        isGroupHeader: true,
        phaseTitle: pInfo.title,
        phaseSummary: pInfo.summary,
      });
    }

    const ev = evidenceManifest?.stepToEvidence?.get(s.code);
    // R46: Distinguish excluded-by-profile, N/A, missing, and unreadable from captured evidence
    let evidenceLabel = '—';
    let evDestName = undefined;
    if (ev?.destName && ev?.evidenceId) {
      evidenceLabel = ev.evidenceId;
      evDestName = ev.destName;
    } else if (ev?.state === 'Excluded by profile') {
      evidenceLabel = 'EXCLUDED';
    } else if (ev?.state === 'Not applicable') {
      evidenceLabel = 'N/A';
    } else if (ev?.state === 'Missing expected capture') {
      evidenceLabel = 'MISSING';
    } else if (ev?.state === 'Unreadable') {
      evidenceLabel = 'UNREAD';
    }

    const statusText =
      s.status === 'unexecuted'
        ? 'NOT EXECUTED'
        : s.healed
          ? `${s.status.toUpperCase()} · HEALED`
          : s.status.toUpperCase();

    const detailParts = [];
    if (s.value && s.value !== '—') detailParts.push(`Value: ${s.value}`);
    else if (s.target && s.target !== '—') detailParts.push(`Target: ${s.target}`);

    rows.push({
      code: s.code,
      destName: s.destName,
      description: s.description,
      detailSubtitle: detailParts.length > 0 ? detailParts[0] : null,
      action: s.action,
      resultLabel: statusText,
      status: s.status,
      healed: s.healed,
      rowBg: s.status === 'failed' ? COLORS.failedBg : s.healed ? COLORS.warningBg : null,
      durationLabel: s.durationLabel,
      evidenceLabel,
      evDestName,
    });
  }

  layout.drawTable(doc, {
    keepShortTogether: rows.length <= 8,
    continuationLabel: 'Step Execution Details (Continuation)',
    columns: [
      { key: 'code', label: 'Step', width: 42, font: FONTS.bold, color: () => COLORS.textMuted },
      { key: 'description', subtitleKey: 'detailSubtitle', label: 'Recorded action', width: PAGE.contentWidth - 236 },
      {
        key: 'resultLabel',
        label: 'Result',
        width: 92,
        font: FONTS.bold,
        // R08: UNEXECUTED and SKIPPED in neutral slate gray, never green
        color: (r) =>
          r.status === 'failed'
            ? COLORS.failed
            : r.status === 'unexecuted' || r.status === 'skipped' || r.status === 'unknown'
              ? COLORS.neutral
              : r.healed
                ? COLORS.warning
                : COLORS.passed,
      },
      { key: 'durationLabel', label: 'Time', width: 50, align: 'right' },
      {
        key: 'evidenceLabel',
        label: 'Evidence',
        width: 52,
        align: 'right',
        color: (r) => (r.evDestName ? COLORS.link : COLORS.textMuted),
        goTo: (r) => r.evDestName,
      },
    ],
    rows,
  });
}

function renderExecutionParameters(doc, model, profile, sectionTracker = null) {
  if (!profile.includeParameters || model.parameters.length === 0) return;

  const titleH = layout.measureSectionTitleHeight(doc, 'Execution Parameters', 'Sanitized run input inventory');
  const reserveRows = Math.min(8, model.parameters.length);
  layout.ensurePageSpace(doc, titleH + 20 + reserveRows * 22 + 8);
  layout.addBookmark(doc, 'Execution Parameters', 'section_parameters', doc.y);
  recordSectionLocation(doc, sectionTracker, 'section_parameters');
  layout.drawSectionTitle(doc, 'Execution Parameters', 'Sanitized run input inventory', 'section_parameters', doc.y);

  layout.drawTable(doc, {
    keepShortTogether: true,
    columns: [
      { key: 'key', label: 'Parameter', width: 180, font: FONTS.bold },
      { key: 'value', label: 'Value', width: PAGE.contentWidth - 180 },
    ],
    rows: model.parameters,
  });
}

function renderAuditAndIntegrity(doc, model, manifest, profile, sectionTracker = null) {
  const hasAuditEvents = profile.includeAuditTrail && model.auditTrail.length > 0;
  const hasEvidenceHashes = profile.includeAuditTrail && (manifest?.uniqueImages?.length || 0) > 0;

  if (hasAuditEvents || hasEvidenceHashes) {
    const auditTitle = hasAuditEvents ? 'Audit Trail & Evidence Hashes' : 'Evidence Hash Manifest';
    const auditSub = hasAuditEvents
      ? `${model.auditTrail.length} reported activity record(s) (external verification/signing tracked separately)`
      : 'SHA-256 checksums computed from captured evidence bytes';
    const titleH = layout.measureSectionTitleHeight(doc, auditTitle, auditSub);
    const auditTableReserve = hasAuditEvents ? 20 + Math.min(8, model.auditTrail.length) * 22 + 8 : 20 + 24;
    layout.ensurePageSpace(doc, titleH + auditTableReserve);
    layout.addBookmark(doc, 'Audit Trail', 'section_audit', doc.y);
    recordSectionLocation(doc, sectionTracker, 'section_audit');
    layout.drawSectionTitle(doc, auditTitle, auditSub, 'section_audit', doc.y);

    if (hasAuditEvents) {
      layout.drawTable(doc, {
        keepShortTogether: true,
        columns: [
          { key: 'timestamp', label: 'Timestamp', width: 130 },
          { key: 'username', label: 'Actor', width: 100 },
          { key: 'action', label: 'Reported Action', width: PAGE.contentWidth - 230 },
        ],
        rows: model.auditTrail.map((a) => ({
          timestamp: a.timestamp || a.created_at || '—',
          username: a.username || '—',
          action: a.action || a.description || '—',
        })),
      });
    }

    // R47: Authoritative SHA-256 manifest computed directly from captured evidence bytes
    if (hasEvidenceHashes) {
      layout.drawTable(doc, {
        keepShortTogether: manifest.uniqueImages.length <= 8,
        continuationLabel: 'Evidence Hash Manifest (Continuation)',
        columns: [
          { key: 'evidenceId', label: 'Evidence', width: 64, font: FONTS.bold },
          { key: 'stepCode', label: 'Primary Step', width: 72 },
          { key: 'shaPrefix', label: 'SHA-256 (computed)', width: PAGE.contentWidth - 236, fontSize: 7.5 },
          { key: 'state', label: 'Capture State', width: 100, align: 'right' },
        ],
        rows: manifest.uniqueImages.map((g) => ({
          evidenceId: g.evidenceId,
          stepCode: `Step ${g.step.code}`,
          shaPrefix: g.sha256 ? `${g.sha256.slice(0, 24)}…` : '—',
          state: g.state,
        })),
      });
    }
  }

  const c = manifest?.counts || {};
  const missingParts = [
    `${c.missingExpected ?? 0} missing`,
    `${c.notApplicable ?? 0} N/A`,
    `${c.excluded ?? 0} excluded`,
  ];
  if ((c.unreadable ?? 0) > 0) missingParts.push(`${c.unreadable} unreadable`);

  const metaPairs = [
    ['Report Profile', profile.label],
    ['Generated At', model.generatedAt],
    ['Recording ID / Version', `${model.run.recordingId} / ${model.run.recordingVersion}`],
    ['Execution Attempt', model.run.attempt],
    ['Target URL', model.run.targetUrl],
    ['Browser / Protocol', `${model.run.browser} (${model.run.browserVersion}) · ${model.run.protocolVersion}`],
    ['Wall-Clock / Step Sum', `${model.run.durationLabel} total · ${model.run.measuredStepLabel} steps`],
    ['Unattributed Overhead', model.run.unattributedOverheadLabel],
    [
      'Distinct Evidence Images',
      `${c.distinctImages ?? 0} unique (${c.stepsWithEvidence ?? 0} steps · ${c.duplicateReferences ?? 0} shared refs)`,
    ],
    ['Missing / N/A / Excluded', missingParts.join(' · ')],
  ];

  // R40: Measure complete metadata block before rendering so 1-2 rows never spill onto an orphan trailing page
  const metaSub = 'Note: Final whole-file PDF SHA-256 is computed externally post-write.';
  const metaTitleH = layout.measureSectionTitleHeight(doc, 'Technical Metadata & Evidence Inventory', metaSub);
  const metaGridH = layout.measureKeyValueGridHeight(doc, metaPairs);
  layout.ensurePageSpace(doc, metaTitleH + metaGridH + 8);

  layout.addBookmark(doc, 'Technical Metadata & Evidence Inventory', 'section_metadata', doc.y);
  recordSectionLocation(doc, sectionTracker, 'section_metadata');
  layout.drawSectionTitle(
    doc,
    'Technical Metadata & Evidence Inventory',
    metaSub,
    'section_metadata',
    doc.y,
  );
  doc.y = layout.drawKeyValueGrid(doc, metaPairs, doc.y);
}

module.exports = {
  renderExecutiveSummary,
  renderExecutionAnalysis,
  renderHealingSummary,
  renderStepTimeline,
  renderExecutionParameters,
  renderAuditAndIntegrity,
};

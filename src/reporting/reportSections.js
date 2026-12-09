/**
 * FlowTrace PDF Report V2 — Cohesive Section Renderers (R01–R27)
 */

const { PAGE, COLORS, FONTS } = require('./reportConfig');
const layout = require('./reportLayout');

function renderExecutiveSummary(doc, model, evidenceManifest) {
  layout.setRunningHeaderRunId(model.run.runId);
  layout.drawHeader(doc);
  doc.y = PAGE.marginTop - 4;
  layout.addBookmark(doc, 'Executive Summary', 'section_summary');

  // R02: Compact header block with eyebrow + title + status badge on right
  const topY = doc.y;
  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(COLORS.textMuted)
    .text(String(model.run.applicationLabel).toUpperCase(), PAGE.marginLeft, topY, {
      width: PAGE.contentWidth - 100,
    });

  // Status badge + duration on top right
  const badgeTheme = layout.statusTheme(model.run.status);
  const badgeW = 90;
  const badgeX = PAGE.marginLeft + PAGE.contentWidth - badgeW;
  doc.roundedRect(badgeX, topY, badgeW, 34, 5).fill(badgeTheme.bg);
  doc
    .font(FONTS.bold)
    .fontSize(9.5)
    .fillColor(badgeTheme.fg)
    .text(badgeTheme.label, badgeX, topY + 6, { width: badgeW, align: 'center' });
  doc
    .font(FONTS.regular)
    .fontSize(7.5)
    .fillColor(COLORS.textSecondary)
    .text(model.run.durationLabel, badgeX, topY + 20, { width: badgeW, align: 'center' });

  doc.y = topY + 13;
  doc
    .font(FONTS.bold)
    .fontSize(17.5)
    .fillColor(COLORS.text)
    .text(model.run.flowName, PAGE.marginLeft, doc.y, { width: PAGE.contentWidth - 100 });
  doc.y += 22;

  const subParts = [model.run.suiteName, model.run.recordingVersion !== '—' ? `Recording ${model.run.recordingVersion}` : null].filter(Boolean);
  const subText = subParts.length > 0 ? subParts.join(' · ') : `Flow ${model.run.flowCode}`;
  doc.font(FONTS.regular).fontSize(9).fillColor(COLORS.textMuted).text(subText, PAGE.marginLeft, doc.y);
  doc.y += 18;

  // R02 / R06: 4 KPI cards (Planned, Executed, Passed, Failed)
  doc.y = layout.drawKpiRow(
    doc,
    [
      { label: 'Planned', value: String(model.metrics.plannedSteps), color: COLORS.text },
      { label: 'Executed', value: String(model.metrics.executedSteps), color: COLORS.text },
      { label: 'Passed', value: String(model.metrics.passedCount), color: COLORS.passed },
      { label: 'Failed', value: String(model.metrics.failedCount), color: model.metrics.failedCount > 0 ? COLORS.failed : COLORS.text },
    ],
    doc.y,
  ) + 10;

  // R11: Outcome bar representing ALL planned steps (passed, failed, skipped/unexecuted)
  if (model.metrics.plannedSteps > 0) {
    const barW = PAGE.contentWidth;
    const barH = 6;
    const barY = doc.y;
    const total = Math.max(1, model.metrics.plannedSteps);
    const passW = (model.metrics.passedCount / total) * barW;
    const failW = (model.metrics.failedCount / total) * barW;
    const remW = Math.max(0, barW - passW - failW);

    doc.roundedRect(PAGE.marginLeft, barY, barW, barH, 3).fill(COLORS.surfaceAlt);
    if (passW > 0) doc.rect(PAGE.marginLeft, barY, passW, barH).fill(COLORS.passed);
    if (failW > 0) doc.rect(PAGE.marginLeft + passW, barY, failW, barH).fill(COLORS.failed);
    if (remW > 0) doc.rect(PAGE.marginLeft + passW + failW, barY, remW, barH).fill('#CBD5E1');

    doc.y += 10;
    const distParts = [
      `${model.metrics.passedCount} passed`,
      `${model.metrics.failedCount} failed`,
    ];
    if (model.metrics.skippedCount > 0) distParts.push(`${model.metrics.skippedCount} skipped`);
    if (model.metrics.unexecutedCount > 0) distParts.push(`${model.metrics.unexecutedCount} not executed`);
    doc
      .font(FONTS.regular)
      .fontSize(8)
      .fillColor(COLORS.textSecondary)
      .text(distParts.join('  ·  '), PAGE.marginLeft, doc.y);
    doc.y += 15;
  }

  // 3 Sub-metrics row: Executed-step pass rate, Execution coverage, Recovered steps
  const subW = PAGE.contentWidth / 3;
  const subY = doc.y;
  const subMetrics = [
    ['Executed-step pass rate', model.metrics.executedPassRateLabel],
    ['Execution coverage', model.metrics.executionCoverageLabel],
    ['Recovered steps', String(model.metrics.healedCount)],
  ];
  subMetrics.forEach(([lbl, val], i) => {
    const sx = PAGE.marginLeft + i * subW;
    doc.font(FONTS.regular).fontSize(7.5).fillColor(COLORS.textMuted).text(lbl, sx, subY);
    doc.font(FONTS.bold).fontSize(12).fillColor(COLORS.text).text(val, sx, subY + 11);
  });
  doc.y = subY + 32;

  doc
    .moveTo(PAGE.marginLeft, doc.y)
    .lineTo(PAGE.marginLeft + PAGE.contentWidth, doc.y)
    .lineWidth(0.5)
    .strokeColor(COLORS.border)
    .stroke();
  doc.y += 10;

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

  // Execution context grid
  doc.y = layout.drawKeyValueGrid(
    doc,
    [
      ['Environment', model.run.environmentName],
      ['Triggered by', `${model.run.triggerType} · ${model.run.triggeredBy}`],
      ['Started', model.run.startedAt],
      ['Completed', model.run.completedAt],
      ['Worker', model.run.workerNode],
      ['Browser / Protocol', `${model.run.browser} · ${model.run.protocolVersion}`],
    ],
    doc.y,
  ) + 6;

  // Business outputs (when present)
  if (model.outputs.length > 0) {
    renderBusinessOutputsBox(doc, model);
  }

  // R20: Compact clickable Report Contents index for long reports (> 15 steps)
  if (model.steps.length > 15) {
    renderReportContentsIndex(doc, model);
  }
}

function renderReportContentsIndex(doc, model) {
  const items = [
    ['01', 'Executive summary', 'section_summary'],
    model.phases.length > 0 || model.slowestSteps.length > 0
      ? ['02', 'Execution analysis & slowest steps', 'section_analysis']
      : null,
    model.healedSteps.length > 0 ? ['03', 'AI self-healing evidence', 'section_healing'] : null,
    ['04', 'Step execution details', 'section_step_details'],
    ['05', 'Visual execution evidence', 'section_evidence'],
    ['06', 'Technical metadata & integrity', 'section_metadata'],
  ].filter(Boolean);

  const boxH = 24 + items.length * 15 + 6;
  layout.ensurePageSpace(doc, boxH + 8);
  const y = doc.y;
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

function renderExecutionAnalysis(doc, model) {
  if (model.phases.length === 0 && model.slowestSteps.length === 0) return;

  // R03 / R19: Share page space naturally and register bookmark AFTER ensurePageSpace
  layout.ensurePageSpace(doc, 130);
  layout.addBookmark(doc, 'Execution Analysis', 'section_analysis');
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
    layout.ensurePageSpace(doc, 90);
    doc.font(FONTS.bold).fontSize(10).fillColor(COLORS.text).text('Slowest Executed Steps', PAGE.marginLeft, doc.y);
    doc.y += 14;
    layout.drawTable(doc, {
      columns: [
        { key: 'code', label: 'Step', width: 50, font: FONTS.bold },
        { key: 'description', label: 'Action', width: PAGE.contentWidth - 120 },
        { key: 'durationLabel', label: 'Duration', width: 70, align: 'right', font: FONTS.bold },
      ],
      rows: model.slowestSteps,
    });
  }
}

function renderHealingSummary(doc, model, evidenceManifest) {
  if (model.healedSteps.length === 0) return;

  layout.ensurePageSpace(doc, 100);
  layout.addBookmark(doc, 'AI Self-Healing', 'section_healing');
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

function renderStepTimeline(doc, model, evidenceManifest) {
  layout.ensurePageSpace(doc, 100);
  layout.addBookmark(doc, 'Step Execution Details', 'section_step_details');
  layout.drawSectionTitle(
    doc,
    'Step Execution Details',
    `${model.steps.length} step(s) · Click an Evidence ID to jump to its screenshot`,
    'section_step_details',
  );

  const rows = model.steps.map((s) => {
    const ev = evidenceManifest?.stepToEvidence?.get(s.code);
    const statusText =
      s.status === 'unexecuted'
        ? 'NOT EXECUTED'
        : s.healed
          ? `${s.status.toUpperCase()} · HEALED`
          : s.status.toUpperCase();

    return {
      code: s.code,
      destName: s.destName,
      description: s.description,
      action: s.action,
      resultLabel: statusText,
      status: s.status,
      healed: s.healed,
      durationLabel: s.durationLabel,
      evidenceLabel: ev ? ev.evidenceId : '—',
      evDestName: ev ? ev.destName : undefined,
    };
  });

  layout.drawTable(doc, {
    keepShortTogether: rows.length <= 8,
    columns: [
      { key: 'code', label: 'Step', width: 42, font: FONTS.bold, color: () => COLORS.textMuted },
      { key: 'description', label: 'Recorded action', width: PAGE.contentWidth - 236 },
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

function renderExecutionParameters(doc, model, profile) {
  if (!profile.includeParameters || model.parameters.length === 0) return;

  layout.ensurePageSpace(doc, 90);
  layout.addBookmark(doc, 'Execution Parameters', 'section_parameters');
  layout.drawSectionTitle(doc, 'Execution Parameters', 'Sanitized run input inventory');

  layout.drawTable(doc, {
    keepShortTogether: true,
    columns: [
      { key: 'key', label: 'Parameter', width: 180, font: FONTS.bold },
      { key: 'value', label: 'Value', width: PAGE.contentWidth - 180 },
    ],
    rows: model.parameters,
  });
}

function renderAuditAndIntegrity(doc, model, manifest, profile) {
  if (profile.includeAuditTrail && model.auditTrail.length > 0) {
    layout.ensurePageSpace(doc, 90);
    layout.addBookmark(doc, 'Audit Trail', 'section_audit');
    layout.drawSectionTitle(doc, 'Audit Trail', `${model.auditTrail.length} authorized activity record(s)`);
    layout.drawTable(doc, {
      keepShortTogether: true,
      columns: [
        { key: 'timestamp', label: 'Timestamp', width: 130 },
        { key: 'username', label: 'Actor', width: 100 },
        { key: 'action', label: 'Action', width: PAGE.contentWidth - 230 },
      ],
      rows: model.auditTrail.map((a) => ({
        timestamp: a.timestamp || a.created_at || '—',
        username: a.username || '—',
        action: a.action || a.description || '—',
      })),
    });
  }

  layout.ensurePageSpace(doc, 160);
  layout.addBookmark(doc, 'Technical Metadata & Evidence Inventory', 'section_metadata');
  layout.drawSectionTitle(
    doc,
    'Technical Metadata & Evidence Inventory',
    'Note: Final whole-file PDF SHA-256 checksum is recorded in external artifact metadata.',
    'section_metadata',
  );
  const c = manifest?.counts || {};
  doc.y = layout.drawKeyValueGrid(
    doc,
    [
      ['Report Profile', profile.label],
      ['Generated At', model.generatedAt],
      ['Recording ID / Version', `${model.run.recordingId} / ${model.run.recordingVersion}`],
      ['Execution Attempt', model.run.attempt],
      ['Target URL', model.run.targetUrl],
      ['Browser / Protocol', `${model.run.browser} (${model.run.browserVersion}) · ${model.run.protocolVersion}`],
      ['Wall-Clock / Step Sum', `${model.run.durationLabel} total · ${model.run.measuredStepLabel} steps`],
      ['Unattributed Overhead', model.run.unattributedOverheadLabel],
      ['Evidence Captured / Shared', `${c.captured ?? 0} unique · ${c.shared ?? 0} shared`],
      ['Missing / N/A / Excluded', `${c.missingExpected ?? 0} missing · ${c.notApplicable ?? 0} N/A · ${c.excluded ?? 0} excluded`],
    ],
    doc.y,
  );
}

module.exports = {
  renderExecutiveSummary,
  renderExecutionAnalysis,
  renderHealingSummary,
  renderStepTimeline,
  renderExecutionParameters,
  renderAuditAndIntegrity,
};

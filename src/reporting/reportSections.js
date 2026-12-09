/**
 * FlowTrace PDF Report V2 — Cohesive Section Renderers
 */

const { PAGE, COLORS, FONTS } = require('./reportConfig');
const layout = require('./reportLayout');

function renderExecutiveSummary(doc, model, logoPath = null) {
  layout.addBookmark(doc, 'Executive Summary');
  layout.drawHeader(doc, 'EXECUTION EVIDENCE / V2', logoPath);
  doc.y = PAGE.marginTop;

  // Eyebrow + Flow title + Status pill
  doc
    .font(FONTS.bold)
    .fontSize(8.5)
    .fillColor(COLORS.brand)
    .text(String(model.run.applicationLabel).toUpperCase(), PAGE.marginLeft, doc.y);
  doc.y += 14;

  doc
    .font(FONTS.bold)
    .fontSize(20)
    .fillColor(COLORS.text)
    .text(model.run.flowName, PAGE.marginLeft, doc.y, { width: PAGE.contentWidth });
  doc.y += 26;

  const subText = model.run.suiteName
    ? `Execution report · ${model.run.suiteName}`
    : `Execution report · Flow ${model.run.flowCode}`;
  doc.font(FONTS.regular).fontSize(10).fillColor(COLORS.textMuted).text(subText, PAGE.marginLeft, doc.y);
  doc.y += 18;

  layout.drawStatusPill(doc, model.run.status, PAGE.marginLeft, doc.y, 72);
  doc
    .font(FONTS.regular)
    .fontSize(9)
    .fillColor(COLORS.textMuted)
    .text(`Completed · ${model.run.completedDateShort}`, PAGE.marginLeft + 82, doc.y + 5);
  doc.y += 28;

  // 6 KPI cards (2 rows x 3 cols)
  const kpis = [
    { label: 'Total steps', value: String(model.metrics.plannedSteps), color: COLORS.text },
    { label: 'Passed', value: String(model.metrics.passedCount), color: COLORS.passed },
    { label: 'Failed', value: String(model.metrics.failedCount), color: model.metrics.failedCount > 0 ? COLORS.failed : COLORS.text },
    { label: 'Healed', value: String(model.metrics.healedCount), color: model.metrics.healedCount > 0 ? COLORS.warning : COLORS.textSecondary },
    { label: 'Execution time', value: model.run.durationLabel, color: COLORS.text },
    { label: 'Pass rate', value: model.metrics.passRateLabel, color: model.metrics.failedCount > 0 ? COLORS.failed : COLORS.passed },
  ];
  doc.y = layout.drawMetricCards(doc, kpis, doc.y) + 14;

  // Step Outcome Proportion Bar
  if (model.metrics.executedSteps > 0) {
    doc.font(FONTS.bold).fontSize(8).fillColor(COLORS.textMuted).text('STEP OUTCOME', PAGE.marginLeft, doc.y);
    doc.y += 12;
    const barW = PAGE.contentWidth;
    const barH = 6;
    const barY = doc.y;
    const total = Math.max(1, model.metrics.executedSteps);
    const cleanW = (model.metrics.passedCleanCount / total) * barW;
    const healW = (model.metrics.healedCount / total) * barW;
    const failW = Math.max(0, barW - cleanW - healW);

    doc.roundedRect(PAGE.marginLeft, barY, barW, barH, 3).fill(COLORS.surfaceAlt);
    if (cleanW > 0) doc.rect(PAGE.marginLeft, barY, cleanW, barH).fill(COLORS.passed);
    if (healW > 0) doc.rect(PAGE.marginLeft + cleanW, barY, healW, barH).fill(COLORS.warning);
    if (failW > 0 && model.metrics.failedCount > 0) {
      doc.rect(PAGE.marginLeft + cleanW + healW, barY, failW, barH).fill(COLORS.failed);
    }

    doc.y += 11;
    doc
      .font(FONTS.regular)
      .fontSize(8)
      .fillColor(COLORS.passed)
      .text(`${model.metrics.passedCleanCount} passed without healing`, PAGE.marginLeft, doc.y);
    if (model.metrics.healedCount > 0) {
      doc
        .font(FONTS.regular)
        .fontSize(8)
        .fillColor(COLORS.warning)
        .text(`${model.metrics.healedCount} healed`, PAGE.marginLeft, doc.y, { width: barW, align: 'right' });
    }
    doc.y += 18;
  }

  // Execution Context 2-column grid
  doc.font(FONTS.bold).fontSize(11).fillColor(COLORS.text).text('Execution context', PAGE.marginLeft, doc.y);
  doc.y += 16;
  doc.y = layout.drawKeyValueGrid(
    doc,
    [
      ['Environment', model.run.environmentName],
      ['Trigger', `${model.run.triggerType} (${model.run.triggeredBy})`],
      ['Recording version', model.run.recordingVersion],
      ['Worker', model.run.workerNode],
      ['Browser', model.run.browser],
      ['Protocol', model.run.protocolVersion],
      ['Started', model.run.startedAt],
      ['Completed', model.run.completedAt],
    ],
    doc.y,
  ) + 10;

  // Business Outcome Summary Box (only when outputs or authoritative error exist)
  if (model.outputs.length > 0) {
    renderBusinessOutputsBox(doc, model);
  }
}

function renderBusinessOutputsBox(doc, model) {
  const boxH = 26 + model.outputs.length * 16 + 10;
  layout.ensurePageSpace(doc, boxH + 10, 'EXECUTION EVIDENCE / V2');
  const y = doc.y;
  doc.roundedRect(PAGE.marginLeft, y, PAGE.contentWidth, boxH, 5).fillAndStroke(COLORS.surface, COLORS.border);
  doc.font(FONTS.bold).fontSize(8).fillColor(COLORS.textMuted).text('BUSINESS OUTCOME', PAGE.marginLeft + 12, y + 10);
  let cy = y + 26;
  for (const [key, val] of model.outputs) {
    doc.font(FONTS.regular).fontSize(9).fillColor(COLORS.textSecondary).text(String(key), PAGE.marginLeft + 12, cy, { width: 240, ellipsis: true });
    doc.font(FONTS.bold).fontSize(9).fillColor(COLORS.text).text(String(val ?? '—'), PAGE.marginLeft + 250, cy, { width: PAGE.contentWidth - 262, align: 'right', ellipsis: true });
    cy += 16;
  }
  doc.y = y + boxH + 12;
}

function renderFailureAnalysis(doc, model, logoPath = null) {
  if (model.failedSteps.length === 0 && !model.run.errorMessage && model.run.status === 'PASSED') return;

  layout.addBookmark(doc, 'Failure Analysis');
  layout.ensurePageSpace(doc, 130, 'Failure Analysis', logoPath);
  layout.drawSectionTitle(doc, 'Failure Analysis', 'Root cause and failed step diagnostics');

  if (model.run.errorMessage) {
    const errH = Math.max(42, doc.heightOfString(model.run.errorMessage, { width: PAGE.contentWidth - 24 }) + 24);
    layout.ensurePageSpace(doc, errH + 10, 'Failure Analysis', logoPath);
    const y = doc.y;
    doc.roundedRect(PAGE.marginLeft, y, PAGE.contentWidth, errH, 5).fillAndStroke(COLORS.failedBg, COLORS.failed);
    doc.font(FONTS.bold).fontSize(8.5).fillColor(COLORS.failed).text('RUN ERROR', PAGE.marginLeft + 12, y + 8);
    doc.font(FONTS.regular).fontSize(9).fillColor(COLORS.text).text(model.run.errorMessage, PAGE.marginLeft + 12, y + 22, { width: PAGE.contentWidth - 24 });
    doc.y = y + errH + 12;
  }

  for (const step of model.failedSteps) {
    const errText = step.error || 'Step failed without detailed error message.';
    const cardH = Math.max(58, doc.heightOfString(errText, { width: PAGE.contentWidth - 24 }) + 44);
    layout.ensurePageSpace(doc, cardH + 10, 'Failure Analysis', logoPath);
    const y = doc.y;
    doc.roundedRect(PAGE.marginLeft, y, PAGE.contentWidth, cardH, 5).fillAndStroke('#FFFFFF', COLORS.failed);
    doc.font(FONTS.bold).fontSize(9.5).fillColor(COLORS.failed).text(`Step ${step.code}: ${step.description}`, PAGE.marginLeft + 12, y + 10, { width: PAGE.contentWidth - 24 });
    doc.font(FONTS.regular).fontSize(8.5).fillColor(COLORS.textSecondary).text(errText, PAGE.marginLeft + 12, y + 26, { width: PAGE.contentWidth - 24 });
    if (step.expected || step.actual) {
      doc.font(FONTS.regular).fontSize(8).fillColor(COLORS.textMuted).text(
        `Expected: ${step.expected || '—'}   |   Actual: ${step.actual || '—'}`,
        PAGE.marginLeft + 12,
        y + cardH - 16,
      );
    }
    doc.y = y + cardH + 10;
  }
}

function renderExecutionAnalysis(doc, model, logoPath = null) {
  if (model.phases.length === 0 && model.slowestSteps.length === 0 && model.healedSteps.length === 0) return;

  layout.addBookmark(doc, 'Execution Analysis');
  layout.addPage(doc, 'Execution Analysis', logoPath);
  layout.drawSectionTitle(
    doc,
    'Execution breakdown',
    `${model.metrics.executedSteps} recorded steps · ${model.run.durationLabel}`,
  );

  if (model.phases.length > 0) {
    const maxPhaseMs = Math.max(1, ...model.phases.map((p) => p.durationMs));
    model.phases.forEach((p, idx) => {
      layout.ensurePageSpace(doc, 42, 'Execution Analysis', logoPath);
      const y = doc.y;
      doc.font(FONTS.bold).fontSize(9.5).fillColor(COLORS.text).text(`${idx + 1}. ${p.name}`, PAGE.marginLeft, y);
      doc
        .font(FONTS.bold)
        .fontSize(9)
        .fillColor(COLORS.textMuted)
        .text(
          `${Math.round(p.durationMs / 1000)}s`,
          PAGE.marginLeft,
          y,
          { width: PAGE.contentWidth, align: 'right' },
        );
      const barY = y + 14;
      const fillW = Math.max(8, (p.durationMs / maxPhaseMs) * PAGE.contentWidth);
      doc.roundedRect(PAGE.marginLeft, barY, PAGE.contentWidth, 6, 3).fill(COLORS.surfaceAlt);
      doc.roundedRect(PAGE.marginLeft, barY, fillW, 6, 3).fill(COLORS.brand);
      doc
        .font(FONTS.regular)
        .fontSize(8)
        .fillColor(COLORS.textMuted)
        .text(`${p.steps.length} steps completed`, PAGE.marginLeft, barY + 9);
      doc.y = barY + 26;
    });
    doc.y += 6;
  }

  if (model.healedSteps.length > 0) {
    layout.ensurePageSpace(doc, 54, 'Execution Analysis', logoPath);
    const y = doc.y;
    doc.roundedRect(PAGE.marginLeft, y, PAGE.contentWidth, 44, 5).fillAndStroke(COLORS.warningBg, COLORS.warningBorder);
    doc
      .font(FONTS.bold)
      .fontSize(9.5)
      .fillColor(COLORS.warning)
      .text(`${model.healedSteps.length} step(s) recovered through self-healing`, PAGE.marginLeft + 12, y + 10);
    doc
      .font(FONTS.regular)
      .fontSize(8.5)
      .fillColor(COLORS.textSecondary)
      .text(
        `Steps ${model.healedSteps.map((s) => s.code).join(', ')} completed using recovered locators.`,
        PAGE.marginLeft + 12,
        y + 25,
        { width: PAGE.contentWidth - 24, ellipsis: true },
      );
    doc.y = y + 56;
  }

  if (model.slowestSteps.length > 0) {
    layout.ensurePageSpace(doc, 90, 'Execution Analysis', logoPath);
    doc.font(FONTS.bold).fontSize(11).fillColor(COLORS.text).text('Slowest steps', PAGE.marginLeft, doc.y);
    doc.y += 16;
    layout.drawTable(doc, {
      sectionLabel: 'Execution Analysis',
      logoPath,
      columns: [
        { key: 'code', label: 'Step', width: 55, font: FONTS.bold },
        { key: 'description', label: 'Action', width: PAGE.contentWidth - 130 },
        { key: 'durationLabel', label: 'Duration', width: 75, align: 'right', font: FONTS.bold },
      ],
      rows: model.slowestSteps,
    });
  }
}

function renderHealingSummary(doc, model, logoPath = null) {
  if (model.healedSteps.length === 0) return;

  layout.addBookmark(doc, 'AI Self-Healing');
  layout.ensurePageSpace(doc, 100, 'AI Self-Healing', logoPath);
  layout.drawSectionTitle(doc, 'AI Self-Healing Evidence', `${model.healedSteps.length} locator recovery event(s)`);

  layout.drawTable(doc, {
    sectionLabel: 'AI Self-Healing',
    logoPath,
    columns: [
      { key: 'code', label: 'Step', width: 48, font: FONTS.bold },
      { key: 'description', label: 'Action', width: 150 },
      { key: 'originalLocator', label: 'Original Locator', width: 155, fontSize: 7.5 },
      { key: 'recoveredLocator', label: 'Recovered Locator', width: PAGE.contentWidth - 353, fontSize: 7.5 },
    ],
    rows: model.healedSteps.map((s) => ({
      code: s.code,
      description: s.description,
      originalLocator: s.originalLocator || '—',
      recoveredLocator: s.recoveredLocator || s.healStrategy || 'Recovered',
    })),
  });
}

function renderStepTimeline(doc, model, evidenceManifest, logoPath = null) {
  layout.addBookmark(doc, 'Step Execution Details');
  layout.addPage(doc, 'STEP EXECUTION DETAILS', logoPath);
  layout.drawSectionTitle(
    doc,
    'Step Execution Details',
    `${model.steps.length} step(s) · Click an Evidence link to jump directly to its screenshot`,
  );

  const rows = model.steps.map((s) => {
    const ev = evidenceManifest?.stepToDest?.get(s.code);
    return {
      code: s.code,
      description: s.description,
      resultLabel: s.healed ? `${s.status.toUpperCase()} (Healed)` : s.status.toUpperCase(),
      status: s.status,
      healed: s.healed,
      durationLabel: s.durationLabel,
      evidenceLabel: ev ? ev.evidenceId : '—',
      destName: ev ? ev.destName : undefined,
    };
  });

  layout.drawTable(doc, {
    sectionLabel: 'STEP EXECUTION DETAILS',
    logoPath,
    columns: [
      { key: 'code', label: 'Step', width: 46, font: FONTS.bold, color: () => COLORS.textMuted },
      { key: 'description', label: 'Recorded action', width: PAGE.contentWidth - 236 },
      {
        key: 'resultLabel',
        label: 'Result',
        width: 82,
        font: FONTS.bold,
        color: (r) => (r.status === 'failed' ? COLORS.failed : r.healed ? COLORS.warning : COLORS.passed),
      },
      { key: 'durationLabel', label: 'Time', width: 52, align: 'right' },
      {
        key: 'evidenceLabel',
        label: 'Evidence',
        width: 56,
        align: 'right',
        color: (r) => (r.destName ? COLORS.link : COLORS.textMuted),
        goTo: (r) => r.destName,
      },
    ],
    rows,
  });
}

function renderExecutionParameters(doc, model, profile, logoPath = null) {
  if (!profile.includeParameters || model.parameters.length === 0) return;

  layout.addBookmark(doc, 'Execution Parameters');
  layout.ensurePageSpace(doc, 90, 'Execution Parameters', logoPath);
  layout.drawSectionTitle(doc, 'Execution Parameters', 'Sanitized run input inventory');

  layout.drawTable(doc, {
    sectionLabel: 'Execution Parameters',
    logoPath,
    columns: [
      { key: 'key', label: 'Parameter', width: 180, font: FONTS.bold },
      { key: 'value', label: 'Value', width: PAGE.contentWidth - 180 },
    ],
    rows: model.parameters,
  });
}

function renderAuditAndIntegrity(doc, model, manifest, profile, logoPath = null) {
  if (profile.includeAuditTrail && model.auditTrail.length > 0) {
    layout.addBookmark(doc, 'Audit Trail');
    layout.ensurePageSpace(doc, 90, 'Audit Trail', logoPath);
    layout.drawSectionTitle(doc, 'Audit Trail', `${model.auditTrail.length} authorized activity record(s)`);
    layout.drawTable(doc, {
      sectionLabel: 'Audit Trail',
      logoPath,
      columns: [
        { key: 'timestamp', label: 'Timestamp', width: 120 },
        { key: 'username', label: 'Actor', width: 100 },
        { key: 'action', label: 'Action', width: PAGE.contentWidth - 220 },
      ],
      rows: model.auditTrail.map((a) => ({
        timestamp: a.timestamp || a.created_at || '—',
        username: a.username || '—',
        action: a.action || a.description || '—',
      })),
    });
  }

  layout.addBookmark(doc, 'Technical Metadata & Evidence Integrity');
  layout.ensurePageSpace(doc, 130, 'Technical Metadata', logoPath);
  layout.drawSectionTitle(doc, 'Technical Metadata & Evidence Integrity');
  doc.y = layout.drawKeyValueGrid(
    doc,
    [
      ['Report Profile', profile.label],
      ['Generated At', model.generatedAt],
      ['Target URL', model.run.targetUrl],
      ['Protocol Version', model.run.protocolVersion],
      ['Unique Screenshots', String(manifest?.uniqueImages?.length ?? 0)],
      ['Missing Screenshots', String(manifest?.entries?.filter((e) => e.missing).length ?? 0)],
    ],
    doc.y,
  );
}

module.exports = {
  renderExecutiveSummary,
  renderFailureAnalysis,
  renderExecutionAnalysis,
  renderHealingSummary,
  renderStepTimeline,
  renderExecutionParameters,
  renderAuditAndIntegrity,
};

/**
 * FlowTrace PDF Report V2 — Reusable Layout, Dynamic Pagination & Navigation
 */

const { PAGE, COLORS, FONTS } = require('./reportConfig');

let currentHeaderRunId = '';

function setRunningHeaderRunId(runId) {
  currentHeaderRunId = runId && runId !== '—' ? String(runId) : '';
}

function statusTheme(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'PASSED' || s === 'SUCCESS') {
    return { fg: COLORS.passed, bg: COLORS.passedBg, label: 'PASSED' };
  }
  if (s === 'FAILED' || s === 'FAIL' || s === 'ERRORED' || s === 'ERROR' || s === 'TIMED_OUT') {
    return { fg: COLORS.failed, bg: COLORS.failedBg, label: s };
  }
  if (s === 'HEALED') {
    return { fg: COLORS.warning, bg: COLORS.warningBg, label: 'HEALED' };
  }
  return { fg: COLORS.neutral, bg: COLORS.neutralBg, label: s || 'UNKNOWN' };
}

/**
 * R01 / R05: Properly sized FlowTrace brand lockup + consistent running header.
 */
function drawHeader(doc) {
  const y = PAGE.headerY;
  const x = PAGE.marginLeft;

  // Connected-nodes vector brand mark (18x18)
  doc.roundedRect(x, y, 18, 18, 4).fill(COLORS.brand);
  doc.circle(x + 6, y + 6, 1.8).fill('#FFFFFF');
  doc.circle(x + 12, y + 12, 1.8).fill('#FFFFFF');
  doc.circle(x + 12, y + 6, 1.4).fill('#C7D2FE');
  doc.moveTo(x + 6, y + 6).lineTo(x + 12, y + 6).lineTo(x + 12, y + 12).lineWidth(1.1).strokeColor('#FFFFFF').stroke();

  doc.font(FONTS.bold).fontSize(12.5).fillColor(COLORS.text).text('FlowTrace', x + 24, y + 2);

  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(COLORS.textSecondary)
    .text('Execution Report', x, y + 1, { width: PAGE.contentWidth, align: 'right' });

  if (currentHeaderRunId) {
    doc
      .font(FONTS.regular)
      .fontSize(7.5)
      .fillColor(COLORS.textMuted)
      .text(`Run ${currentHeaderRunId}`, x, y + 11, { width: PAGE.contentWidth, align: 'right' });
  }

  doc
    .moveTo(x, y + 24)
    .lineTo(x + PAGE.contentWidth, y + 24)
    .lineWidth(1)
    .strokeColor(COLORS.brand)
    .stroke();
}

function drawFooter(doc, pageNum, totalPages, runId = '', profileLabel = '') {
  const y = PAGE.footerY;
  doc
    .moveTo(PAGE.marginLeft, y - 8)
    .lineTo(PAGE.marginLeft + PAGE.contentWidth, y - 8)
    .lineWidth(0.5)
    .strokeColor(COLORS.border)
    .stroke();

  const parts = ['Confidential · FlowTrace'];
  if (runId && runId !== '—') parts.push(`Run ${runId}`);
  if (profileLabel) parts.push(`${profileLabel} Profile`);
  const leftText = parts.join(' · ');
  doc.font(FONTS.regular).fontSize(8).fillColor(COLORS.textMuted).text(leftText, PAGE.marginLeft, y);

  const pageLabel = `${pageNum} / ${totalPages}`;
  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(COLORS.textSecondary)
    .text(pageLabel, PAGE.marginLeft, y, { width: PAGE.contentWidth, align: 'right' });
}

function addPage(doc) {
  doc.addPage({ size: PAGE.size, margin: 0 });
  drawHeader(doc);
  doc.y = PAGE.marginTop;
  return PAGE.marginTop;
}

function ensurePageSpace(doc, requiredHeight) {
  const maxY = PAGE.height - PAGE.marginBottom;
  if (doc.y + requiredHeight > maxY) {
    return addPage(doc);
  }
  return doc.y;
}

function addBookmark(doc, title, destName = null, destY = null) {
  if (destName) {
    try {
      const yCoord = Math.max(0, (destY ?? doc.y) - 8);
      doc.addNamedDestination(destName, 'XYZ', PAGE.marginLeft, yCoord, null);
    } catch {
      // Ignore duplicate destination
    }
  }
  try {
    if (doc.outline && typeof doc.outline.addItem === 'function') {
      doc.outline.addItem(title);
    }
  } catch {
    // Outline optional
  }
}

function measureSectionTitleHeight(doc, title, subtitle = null) {
  let h = 16;
  if (subtitle) {
    doc.font(FONTS.regular).fontSize(8.5);
    h += doc.heightOfString(subtitle, { width: PAGE.contentWidth }) + 6;
  }
  return h;
}

function drawSectionTitle(doc, title, subtitle = null, destName = null, destY = null) {
  if (destName) {
    try {
      const yCoord = Math.max(0, (destY ?? doc.y) - 8);
      doc.addNamedDestination(destName, 'XYZ', PAGE.marginLeft, yCoord, null);
    } catch {
      // Ignore duplicate
    }
  }
  doc.font(FONTS.bold).fontSize(12.5).fillColor(COLORS.text).text(title, PAGE.marginLeft, doc.y);
  doc.y += 16;
  if (subtitle) {
    doc.font(FONTS.regular).fontSize(8.5).fillColor(COLORS.textMuted).text(subtitle, PAGE.marginLeft, doc.y, {
      width: PAGE.contentWidth,
    });
    doc.y += doc.heightOfString(subtitle, { width: PAGE.contentWidth }) + 6;
  }
}

function drawStatusPill(doc, status, x, y, width = 66) {
  const theme = statusTheme(status);
  doc.roundedRect(x, y, width, 18, 9).fill(theme.bg);
  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(theme.fg)
    .text(theme.label, x, y + 5, { width, align: 'center' });
}

function drawKpiRow(doc, cards, y) {
  const cols = cards.length;
  const gap = 8;
  const cardW = (PAGE.contentWidth - gap * (cols - 1)) / cols;
  const cardH = 42;

  cards.forEach((card, i) => {
    const cx = PAGE.marginLeft + i * (cardW + gap);
    doc.roundedRect(cx, y, cardW, cardH, 5).lineWidth(0.75).fillAndStroke(COLORS.surface, COLORS.border);
    doc
      .font(FONTS.regular)
      .fontSize(7.5)
      .fillColor(COLORS.textMuted)
      .text(card.label, cx + 10, y + 7, { width: cardW - 20 });
    doc
      .font(FONTS.bold)
      .fontSize(14)
      .fillColor(card.color || COLORS.text)
      .text(card.value, cx + 10, y + 19, { width: cardW - 20, ellipsis: true });
  });

  return y + cardH;
}

/**
 * R29 / R40: Measure 2-column key-value grid height before rendering so we can
 * keep metadata blocks intact and avoid 1-row orphan trailing pages.
 */
function measureKeyValueGridHeight(doc, pairs) {
  const colW = PAGE.contentWidth / 2;
  const textW = colW - 16;
  let totalH = 0;

  for (let i = 0; i < pairs.length; i += 2) {
    const left = pairs[i];
    const right = pairs[i + 1];

    doc.font(FONTS.regular).fontSize(7.5);
    const leftLabelH = left ? doc.heightOfString(String(left[0] ?? ''), { width: textW }) : 0;
    const rightLabelH = right ? doc.heightOfString(String(right[0] ?? ''), { width: textW }) : 0;
    const labelH = Math.max(9.5, Math.ceil(Math.max(leftLabelH, rightLabelH)));

    doc.font(FONTS.bold).fontSize(8.5);
    const leftValH = left ? doc.heightOfString(String(left[1] ?? '—'), { width: textW }) : 0;
    const rightValH = right ? doc.heightOfString(String(right[1] ?? '—'), { width: textW }) : 0;
    const valH = Math.max(11, Math.ceil(Math.max(leftValH, rightValH)));

    totalH += Math.max(23, labelH + 2 + valH + 8);
  }
  return totalH;
}

function drawKeyValueGrid(doc, pairs, y) {
  const colW = PAGE.contentWidth / 2;
  const textW = colW - 16;
  let cy = y;

  for (let i = 0; i < pairs.length; i += 2) {
    const left = pairs[i];
    const right = pairs[i + 1];

    doc.font(FONTS.regular).fontSize(7.5);
    const leftLabelH = left ? doc.heightOfString(String(left[0] ?? ''), { width: textW }) : 0;
    const rightLabelH = right ? doc.heightOfString(String(right[0] ?? ''), { width: textW }) : 0;
    const labelH = Math.max(9.5, Math.ceil(Math.max(leftLabelH, rightLabelH)));

    doc.font(FONTS.bold).fontSize(8.5);
    const leftValH = left ? doc.heightOfString(String(left[1] ?? '—'), { width: textW }) : 0;
    const rightValH = right ? doc.heightOfString(String(right[1] ?? '—'), { width: textW }) : 0;
    const valH = Math.max(11, Math.ceil(Math.max(leftValH, rightValH)));

    const rowH = Math.max(23, labelH + 2 + valH + 8);
    doc.y = cy;
    cy = ensurePageSpace(doc, rowH);

    if (left) {
      doc.font(FONTS.regular).fontSize(7.5).fillColor(COLORS.textMuted).text(String(left[0] ?? ''), PAGE.marginLeft, cy, { width: textW });
      doc.font(FONTS.bold).fontSize(8.5).fillColor(COLORS.text).text(String(left[1] ?? '—'), PAGE.marginLeft, cy + labelH + 2, { width: textW });
    }
    if (right) {
      doc.font(FONTS.regular).fontSize(7.5).fillColor(COLORS.textMuted).text(String(right[0] ?? ''), PAGE.marginLeft + colW, cy, { width: textW });
      doc.font(FONTS.bold).fontSize(8.5).fillColor(COLORS.text).text(String(right[1] ?? '—'), PAGE.marginLeft + colW, cy + labelH + 2, { width: textW });
    }
    cy += rowH;
  }

  return cy;
}

function measureTableRow(doc, columns, row, rowPadY = 5, groupHeaderH = 22) {
  if (row.isGroupHeader) return groupHeaderH;
  let maxTextH = 11;
  for (const col of columns) {
    const val = String(row[col.key] ?? '—');
    doc.font(col.font || FONTS.regular).fontSize(col.fontSize || 8.5);
    let h = doc.heightOfString(val, { width: col.width - 10 });
    if (col.subtitleKey && row[col.subtitleKey]) {
      doc.font(FONTS.regular).fontSize(7.2);
      h += 2 + doc.heightOfString(String(row[col.subtitleKey]), { width: col.width - 10 });
    }
    if (h > maxTextH) maxTextH = h;
  }
  return Math.max(20, Math.ceil(maxTextH) + rowPadY * 2);
}

function measureTableReservation(doc, { columns, rows, keepShortTogether = true }) {
  const headerH = 20;
  const maxY = PAGE.height - PAGE.marginBottom;
  if (!rows || rows.length === 0) return headerH + 20;

  let firstBatchH = headerH + measureTableRow(doc, columns, rows[0]);
  if (rows[0].isGroupHeader && rows[1]) {
    firstBatchH += measureTableRow(doc, columns, rows[1]);
  }
  if (keepShortTogether && rows.length <= 8) {
    const totalH = headerH + rows.reduce((acc, r) => acc + measureTableRow(doc, columns, r), 0);
    if (totalH <= maxY - PAGE.marginTop) {
      return totalH + 6;
    }
  }
  return firstBatchH + 4;
}

/**
 * R41-A: Central keep-with-next section + table renderer.
 * Sequence: measure heading -> measure subtitle -> measure table reservation ->
 * reserve combined space -> register destination -> render heading & table.
 */
function drawSectionWithTable(doc, { title, subtitle = null, destName = null, bookmarkTitle = null, sectionTracker = null, tableOptions }) {
  const titleH = measureSectionTitleHeight(doc, title, subtitle);
  const tableReserveH = measureTableReservation(doc, tableOptions);
  ensurePageSpace(doc, titleH + tableReserveH);

  if (destName && sectionTracker?.sections) {
    try {
      const range = doc.bufferedPageRange();
      const pageNum = Math.max(1, range?.count || 1);
      sectionTracker.sections.set(destName, { pageNum, y: doc.y });
    } catch {
      // Ignore
    }
  }
  if (bookmarkTitle || destName) {
    addBookmark(doc, bookmarkTitle || title, destName, doc.y);
  }
  drawSectionTitle(doc, title, subtitle, destName, doc.y);
  return drawTable(doc, { ...tableOptions, skipInitialEnsure: true });
}

function drawTable(doc, { columns, rows, keepShortTogether = true, continuationLabel = null, skipInitialEnsure = false }) {
  const headerH = 20;
  const rowPadY = 5;
  const groupHeaderH = 22;
  const maxY = PAGE.height - PAGE.marginBottom;

  const measureRow = (row) => measureTableRow(doc, columns, row, rowPadY, groupHeaderH);

  const drawTableHeader = (y) => {
    doc.rect(PAGE.marginLeft, y, PAGE.contentWidth, headerH).fill(COLORS.surface);
    doc
      .moveTo(PAGE.marginLeft, y + headerH)
      .lineTo(PAGE.marginLeft + PAGE.contentWidth, y + headerH)
      .lineWidth(0.75)
      .strokeColor(COLORS.borderStrong)
      .stroke();
    let cx = PAGE.marginLeft;
    for (const col of columns) {
      doc
        .font(FONTS.bold)
        .fontSize(7.5)
        .fillColor(COLORS.textMuted)
        .text(col.label, cx + 5, y + 6, { width: col.width - 10, align: col.align || 'left' });
      cx += col.width;
    }
    return y + headerH;
  };

  if (!skipInitialEnsure) {
    const reserveH = measureTableReservation(doc, { columns, rows, keepShortTogether });
    ensurePageSpace(doc, reserveH);
  }

  let y = drawTableHeader(doc.y);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowH = measureRow(row);
    const nextStepH = row.isGroupHeader && rows[i + 1] ? measureRow(rows[i + 1]) : 0;
    if (y + rowH + nextStepH > maxY) {
      y = addPage(doc);
      if (continuationLabel) {
        doc.font(FONTS.bold).fontSize(9.5).fillColor(COLORS.textSecondary).text(continuationLabel, PAGE.marginLeft, y);
        y += 16;
      }
      y = drawTableHeader(y);
    }

    if (row.isGroupHeader) {
      doc.roundedRect(PAGE.marginLeft, y + 2, PAGE.contentWidth, groupHeaderH - 4, 3).fill(COLORS.brandSoft);
      doc
        .font(FONTS.bold)
        .fontSize(8)
        .fillColor(COLORS.brand)
        .text(String(row.phaseTitle || ''), PAGE.marginLeft + 8, y + 6, { width: PAGE.contentWidth * 0.6 });
      if (row.phaseSummary) {
        doc
          .font(FONTS.regular)
          .fontSize(7.5)
          .fillColor(COLORS.brand)
          .text(String(row.phaseSummary), PAGE.marginLeft + 8, y + 6.5, {
            width: PAGE.contentWidth - 16,
            align: 'right',
          });
      }
      y += groupHeaderH;
      continue;
    }

    if (row.rowBg) {
      doc.rect(PAGE.marginLeft, y, PAGE.contentWidth, rowH).fill(row.rowBg);
    }

    if (row.destName) {
      try {
        doc.addNamedDestination(row.destName, 'XYZ', PAGE.marginLeft, Math.max(0, y - 6), null);
      } catch {
        // Ignore duplicate
      }
    }

    let cx = PAGE.marginLeft;
    for (const col of columns) {
      const val = String(row[col.key] ?? '—');
      const color = col.color ? col.color(row) : COLORS.text;
      const targetDest = col.goTo ? col.goTo(row) : undefined;
      doc
        .font(col.font || FONTS.regular)
        .fontSize(col.fontSize || 8.5)
        .fillColor(color)
        .text(val, cx + 5, y + rowPadY, {
          width: col.width - 10,
          align: col.align || 'left',
          goTo: targetDest,
          underline: Boolean(targetDest),
        });

      if (col.subtitleKey && row[col.subtitleKey]) {
        doc.font(col.font || FONTS.regular).fontSize(col.fontSize || 8.5);
        const primaryH = doc.heightOfString(val, { width: col.width - 10 });
        doc
          .font(FONTS.regular)
          .fontSize(7.2)
          .fillColor(COLORS.textMuted)
          .text(String(row[col.subtitleKey]), cx + 5, y + rowPadY + primaryH + 1.5, {
            width: col.width - 10,
          });
      }
      cx += col.width;
    }

    doc
      .moveTo(PAGE.marginLeft, y + rowH)
      .lineTo(PAGE.marginLeft + PAGE.contentWidth, y + rowH)
      .lineWidth(0.4)
      .strokeColor(COLORS.surfaceAlt)
      .stroke();

    y += rowH;
  }

  doc.y = y + 8;
  return doc.y;
}

module.exports = {
  setRunningHeaderRunId,
  statusTheme,
  drawHeader,
  drawFooter,
  addPage,
  ensurePageSpace,
  addBookmark,
  measureSectionTitleHeight,
  drawSectionTitle,
  drawStatusPill,
  drawKpiRow,
  measureKeyValueGridHeight,
  drawKeyValueGrid,
  measureTableReservation,
  drawSectionWithTable,
  drawTable,
};

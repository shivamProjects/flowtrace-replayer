/**
 * FlowTrace PDF Report V2 — Reusable Layout, Pagination, Tables & Navigation Helpers
 */

const { PAGE, COLORS, FONTS } = require('./reportConfig');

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

function drawHeader(doc, sectionLabel, logoPath = null) {
  const y = PAGE.headerY;
  if (logoPath) {
    try {
      doc.image(logoPath, PAGE.marginLeft, y - 2, { fit: [16, 16] });
    } catch {
      // Fallback vector mark below
    }
  }
  const textX = logoPath ? PAGE.marginLeft + 22 : PAGE.marginLeft;
  if (!logoPath) {
    doc.roundedRect(PAGE.marginLeft, y, 14, 14, 3).fill(COLORS.brand);
    doc.font(FONTS.bold).fontSize(8.5).fillColor('#FFFFFF').text('F', PAGE.marginLeft + 4.2, y + 3);
  }
  doc.font(FONTS.bold).fontSize(10.5).fillColor(COLORS.text).text('FlowTrace', textX, y + 1);
  doc
    .font(FONTS.regular)
    .fontSize(8)
    .fillColor(COLORS.textMuted)
    .text(String(sectionLabel || 'EXECUTION REPORT').toUpperCase(), PAGE.marginLeft, y + 2, {
      width: PAGE.contentWidth,
      align: 'right',
    });
  doc
    .moveTo(PAGE.marginLeft, y + 22)
    .lineTo(PAGE.marginLeft + PAGE.contentWidth, y + 22)
    .lineWidth(0.5)
    .strokeColor(COLORS.border)
    .stroke();
}

function drawFooter(doc, pageNum, totalPages, runId = '') {
  const y = PAGE.footerY;
  doc
    .moveTo(PAGE.marginLeft, y - 8)
    .lineTo(PAGE.marginLeft + PAGE.contentWidth, y - 8)
    .lineWidth(0.5)
    .strokeColor(COLORS.border)
    .stroke();

  const leftText = runId && runId !== '—'
    ? `Confidential · FlowTrace · Run ${runId}`
    : 'Confidential · FlowTrace';
  doc.font(FONTS.regular).fontSize(8).fillColor(COLORS.textMuted).text(leftText, PAGE.marginLeft, y);

  const pageLabel = `${String(pageNum).padStart(2, '0')} / ${String(totalPages).padStart(2, '0')}`;
  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(COLORS.textSecondary)
    .text(pageLabel, PAGE.marginLeft, y, { width: PAGE.contentWidth, align: 'right' });
}

function addPage(doc, sectionLabel, logoPath = null) {
  doc.addPage({ size: PAGE.size, margin: 0 });
  drawHeader(doc, sectionLabel, logoPath);
  doc.y = PAGE.marginTop;
  return PAGE.marginTop;
}

function ensurePageSpace(doc, requiredHeight, sectionLabel, logoPath = null) {
  const maxY = PAGE.height - PAGE.marginBottom;
  if (doc.y + requiredHeight > maxY) {
    return addPage(doc, sectionLabel, logoPath);
  }
  return doc.y;
}

function addBookmark(doc, title) {
  try {
    if (doc.outline && typeof doc.outline.addItem === 'function') {
      doc.outline.addItem(title);
    }
  } catch {
    // Outline optional
  }
}

function drawSectionTitle(doc, title, subtitle = null) {
  doc.font(FONTS.bold).fontSize(14).fillColor(COLORS.text).text(title, PAGE.marginLeft, doc.y);
  doc.y += 18;
  if (subtitle) {
    doc.font(FONTS.regular).fontSize(9).fillColor(COLORS.textMuted).text(subtitle, PAGE.marginLeft, doc.y);
    doc.y += 15;
  }
}

function drawStatusPill(doc, status, x, y, width = 64) {
  const theme = statusTheme(status);
  doc.roundedRect(x, y, width, 18, 9).fill(theme.bg);
  doc
    .font(FONTS.bold)
    .fontSize(8)
    .fillColor(theme.fg)
    .text(theme.label, x, y + 5, { width, align: 'center' });
}

function drawMetricCards(doc, cards, y) {
  const cols = 3;
  const gap = 10;
  const cardW = (PAGE.contentWidth - gap * (cols - 1)) / cols;
  const cardH = 48;

  cards.forEach((card, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const cx = PAGE.marginLeft + col * (cardW + gap);
    const cy = y + row * (cardH + gap);

    doc.roundedRect(cx, cy, cardW, cardH, 5).lineWidth(0.75).fillAndStroke('#FFFFFF', COLORS.border);
    doc
      .font(FONTS.regular)
      .fontSize(8)
      .fillColor(COLORS.textMuted)
      .text(card.label, cx + 12, cy + 9, { width: cardW - 24 });
    doc
      .font(FONTS.bold)
      .fontSize(15)
      .fillColor(card.color || COLORS.text)
      .text(card.value, cx + 12, cy + 23, { width: cardW - 24, ellipsis: true });
  });

  const rows = Math.ceil(cards.length / cols);
  return y + rows * cardH + Math.max(0, rows - 1) * gap;
}

function drawKeyValueGrid(doc, pairs, y) {
  const colW = PAGE.contentWidth / 2;
  const rowH = 32;
  const rows = Math.ceil(pairs.length / 2);

  pairs.forEach(([label, value], idx) => {
    const row = Math.floor(idx / 2);
    const col = idx % 2;
    const x = PAGE.marginLeft + col * colW;
    const cy = y + row * rowH;

    doc.font(FONTS.regular).fontSize(8).fillColor(COLORS.textMuted).text(label, x, cy, { width: colW - 14 });
    doc
      .font(FONTS.bold)
      .fontSize(9)
      .fillColor(COLORS.text)
      .text(String(value ?? '—'), x, cy + 12, { width: colW - 14, ellipsis: true });
  });

  return y + rows * rowH;
}

function drawTable(doc, { columns, rows, sectionLabel, logoPath = null }) {
  const headerH = 22;
  const rowPadY = 6;
  const maxY = PAGE.height - PAGE.marginBottom;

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
        .fontSize(8)
        .fillColor(COLORS.textMuted)
        .text(col.label, cx + 6, y + 7, { width: col.width - 12, align: col.align || 'left' });
      cx += col.width;
    }
    return y + headerH;
  };

  ensurePageSpace(doc, headerH + 26, sectionLabel, logoPath);
  let y = drawTableHeader(doc.y);

  for (const row of rows) {
    // Measure dynamic row height
    let maxTextH = 12;
    for (const col of columns) {
      const val = String(row[col.key] ?? '—');
      doc.font(col.font || FONTS.regular).fontSize(col.fontSize || 8.5);
      const h = doc.heightOfString(val, { width: col.width - 12 });
      if (h > maxTextH) maxTextH = h;
    }
    const rowH = Math.max(22, Math.ceil(maxTextH) + rowPadY * 2);

    if (y + rowH > maxY) {
      y = addPage(doc, sectionLabel, logoPath);
      y = drawTableHeader(y);
    }

    let cx = PAGE.marginLeft;
    for (const col of columns) {
      const val = String(row[col.key] ?? '—');
      const color = col.color ? col.color(row) : COLORS.text;
      doc
        .font(col.font || FONTS.regular)
        .fontSize(col.fontSize || 8.5)
        .fillColor(color)
        .text(val, cx + 6, y + rowPadY, {
          width: col.width - 12,
          align: col.align || 'left',
          link: undefined,
          goTo: col.goTo ? col.goTo(row) : undefined,
          underline: Boolean(col.goTo && col.goTo(row)),
        });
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

  doc.y = y + 10;
  return doc.y;
}

module.exports = {
  statusTheme,
  drawHeader,
  drawFooter,
  addPage,
  ensurePageSpace,
  addBookmark,
  drawSectionTitle,
  drawStatusPill,
  drawMetricCards,
  drawKeyValueGrid,
  drawTable,
};

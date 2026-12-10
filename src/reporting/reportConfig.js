/**
 * FlowTrace PDF Report V2 — Design Tokens, Profiles & Page Geometry
 */

const PAGE = {
  size: 'A4',
  width: 595.28,
  height: 841.89,
  marginTop: 58,
  marginBottom: 46,
  marginLeft: 42,
  marginRight: 42,
  contentWidth: 595.28 - 84, // 511.28 pt
  headerY: 22,
  footerY: 810,
};

const COLORS = {
  bg: '#FFFFFF',
  surface: '#F8FAFC',
  surfaceAlt: '#F1F5F9',
  border: '#E2E8F0',
  borderStrong: '#CBD5E1',
  text: '#0F172A',
  textSecondary: '#334155',
  textMuted: '#64748B',
  brand: '#4F46E5',
  brandSoft: '#EEF2FF',
  passed: '#059669',
  passedBg: '#ECFDF5',
  failed: '#DC2626',
  failedBg: '#FEF2F2',
  warning: '#D97706',
  warningBg: '#FFFBEB',
  warningBorder: '#FDE68A',
  neutral: '#475569',
  neutralBg: '#F1F5F9',
  link: '#4338CA',
};

const FONTS = {
  regular: 'Helvetica',
  bold: 'Helvetica-Bold',
  oblique: 'Helvetica-Oblique',
  mono: 'Courier',
};

const JSON_SCHEMA_VERSION = '1.0';
const REPORT_GENERATOR_VERSION = '2.0';

const PROFILES = {
  compact: {
    name: 'compact',
    label: 'Compact',
    includeAnalysis: true,
    includeParameters: false,
    includeAuditTrail: false,
    includeRawLocatorsInPdf: false,
    includeEvidenceHashAppendix: false,
    screenshotMode: 'failures-and-checkpoints',
    screenshotsPerPage: 2,
  },
  standard: {
    name: 'standard',
    label: 'Standard',
    includeAnalysis: true,
    includeParameters: true,
    includeAuditTrail: false,
    includeRawLocatorsInPdf: false,
    includeEvidenceHashAppendix: false,
    screenshotMode: 'all-deduplicated',
    screenshotsPerPage: 2,
  },
  audit: {
    name: 'audit',
    label: 'Audit',
    includeAnalysis: true,
    includeParameters: true,
    includeAuditTrail: true,
    includeRawLocatorsInPdf: true,
    includeEvidenceHashAppendix: false,
    screenshotMode: 'all-deduplicated',
    screenshotsPerPage: 2,
  },
};

const IMAGE_SETTINGS = {
  maxWidthPx: parseInt(process.env.REPORT_SCREENSHOT_WIDTH || '1600', 10),
  jpegQuality: parseInt(process.env.REPORT_JPEG_QUALITY || '82', 10),
  pngSizeTolerance: 1.2,
};

function resolveProfile(profileName) {
  const key = String(profileName || process.env.REPORT_PROFILE || 'standard').toLowerCase();
  return PROFILES[key] || PROFILES.standard;
}

module.exports = {
  PAGE,
  COLORS,
  FONTS,
  JSON_SCHEMA_VERSION,
  REPORT_GENERATOR_VERSION,
  PROFILES,
  IMAGE_SETTINGS,
  resolveProfile,
};

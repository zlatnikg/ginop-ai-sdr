/**
 * scoring.js — Lead and record scoring before spend.
 *
 * Record score (before Apollo): industry fit + grant fit + project size.
 * Lead score (before Bouncer): title confidence + domain quality + record score.
 *
 * Scores 0–100. Only process above threshold to save credits.
 */

import { SEGMENTS } from './config.js';

// Industries that align with digital/AI/software services (target fit)
const DIGITAL_FIT_KEYWORDS = [
  'informatika', 'szoftver', 'web', 'digitális', 'automatizál', 'AI', 'gépi tanulás',
  'ERP', 'CRM', 'platform', 'fejlesztés', 'IT', 'telekom', 'elektronika',
  'adatelemzés', 'üzleti intelligencia', 'marketing', 'online',
];

// Grant size tiers (HUF) — larger grants = more likely serious buyer
const GRANT_SIZE_TIERS = [
  { min: 50_000_000, points: 10 },
  { min: 20_000_000, points: 7 },
  { min: 10_000_000, points: 5 },
  { min: 5_000_000, points: 3 },
  { min: 1_000_000, points: 1 },
];

// Title keywords for decision-maker confidence
const TITLE_KEYWORDS = {
  c: ['ceo', 'cto', 'cfo', 'coo', 'cmo', 'founder', 'tulajdonos', 'ügyvezető', 'owner'],
  vp: ['vp', 'vice president', 'alelnök'],
  director: ['director', 'igazgató', 'head'],
  manager: ['manager', 'vezető', 'lead'],
  senior: ['senior', 'sr.'],
};

// Domain quality indicators (free domains, suspicious)
const LOW_QUALITY_DOMAIN_PATTERNS = [
  /^gmail\.com$/i, /^yahoo\./i, /^outlook\./i, /^hotmail\./i,
  /^temp\./i, /^test\./i, /^example\./i, /^mail\./i,
];

/**
 * Score a record (company) before Apollo spend.
 * @param {object} record - Row from records sheet
 * @returns {{ score: number, reason: string }}
 */
export function scoreRecord(record) {
  let score = 50; // base
  const reasons = [];

  const economicActivity = (record.economic_activity || '').toLowerCase();
  const fokusz1 = (record.fokusz_1 || '').toLowerCase();
  const fokusz2 = (record.fokusz_2 || '').toLowerCase();
  const fokusz3 = (record.fokusz_3 || '').toLowerCase();
  const fokuszAll = `${fokusz1} ${fokusz2} ${fokusz3}`;
  const awarded = parseInt(record.awarded_amount_huf || record.contract_awarded_amount_huf || 0, 10);

  // Industry fit
  const hasDigitalFit = DIGITAL_FIT_KEYWORDS.some(kw =>
    economicActivity.includes(kw) || fokuszAll.includes(kw)
  );
  if (hasDigitalFit) {
    score += 20;
    reasons.push('digital-fit');
  } else if (economicActivity || fokuszAll) {
    score += 5;
    reasons.push('partial-fit');
  }

  // Grant size
  for (const tier of GRANT_SIZE_TIERS) {
    if (awarded >= tier.min) {
      score += tier.points;
      reasons.push(`grant-${tier.min / 1e6}M`);
      break;
    }
  }

  // Fokusz quality (has at least 2 meaningful fokusz)
  const fokuszCount = [fokusz1, fokusz2, fokusz3].filter(f => f && f.length > 5).length;
  if (fokuszCount >= 2) {
    score += 5;
    reasons.push('fokusz-rich');
  }

  score = Math.min(100, Math.max(0, score));
  return { score, reasons: reasons.join(',') };
}

/**
 * Score a lead before Bouncer spend.
 * @param {object} lead - Lead row (has title, company_website, etc.)
 * @param {number} recordScore - Pre-computed record score
 * @returns {{ score: number, reasons: string }}
 */
export function scoreLead(lead, recordScore = 50) {
  let score = Math.floor(recordScore * 0.4); // 40% from record
  const reasons = [];

  const title = (lead.title || '').toLowerCase();
  const domain = (lead.company_website || lead.email || '')
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]
    .split('@').pop() || '';

  // Title confidence
  for (const [tier, keywords] of Object.entries(TITLE_KEYWORDS)) {
    if (keywords.some(kw => title.includes(kw))) {
      const tierPoints = { c: 25, vp: 20, director: 15, manager: 10, senior: 5 }[tier];
      score += tierPoints;
      reasons.push(`title-${tier}`);
      break;
    }
  }

  // Domain quality
  if (domain) {
    const isLowQuality = LOW_QUALITY_DOMAIN_PATTERNS.some(p => p.test(domain));
    if (isLowQuality) {
      score -= 15;
      reasons.push('domain-low');
    } else if (domain.includes('.hu') || domain.includes('.eu')) {
      score += 5;
      reasons.push('domain-hu');
    }
  }

  score = Math.min(100, Math.max(0, score));
  return { score, reasons: reasons.join(',') };
}

/**
 * Assign segment from fokusz + industry.
 * @param {object} lead - Lead row (fokusz_1/2/3, industry)
 * @returns {string} segment id
 */
export function assignSegment(lead) {
  const text = [
    lead.fokusz_1, lead.fokusz_2, lead.fokusz_3,
    lead.industry, lead.economic_activity,
  ].filter(Boolean).join(' ').toLowerCase();

  for (const seg of SEGMENTS) {
    if (seg.id === 'default') continue;
    if (seg.keywords.some(kw => text.includes(kw.toLowerCase()))) {
      return seg.id;
    }
  }
  return 'default';
}

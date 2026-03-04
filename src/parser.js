import { cleanCompanyName } from './company-name.js';

/**
 * Parse date formats to ISO YYYY-MM-DD.
 * Handles:
 *   - Hungarian: "2025. 09. 23.", "2026.02.06"
 *   - ISO timestamps: "2025-04-28T23:58:27.000Z"
 */
export function parseDate(str) {
  if (!str) return '';
  const s = String(str).trim();

  // ISO timestamp (from __NEXT_DATA__ JSON)
  if (s.includes('T') && s.includes('-')) {
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
  }

  // Hungarian format: "2025. 09. 23." or "2026.02.06"
  const m = s.match(/(\d{4})\.?\s*(\d{1,2})\.?\s*(\d{1,2})\.?/);
  if (!m) return s;
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

/**
 * Parse Hungarian formatted amounts: "49 707 534" -> 49707534
 */
export function parseAmount(str) {
  if (str === null || str === undefined) return '';
  if (typeof str === 'number') return str;
  const cleaned = String(str).replace(/\s/g, '').replace(/,/g, '');
  const num = parseInt(cleaned, 10);
  return isNaN(num) ? '' : num;
}

/**
 * Parse percent: "70" -> 70
 */
export function parsePercent(str) {
  if (str === null || str === undefined) return '';
  if (typeof str === 'number') return str;
  const num = parseFloat(String(str).replace(/,/g, '.').replace(/%/g, '').trim());
  return isNaN(num) ? '' : num;
}

/**
 * Parse "Pályázati felhívás azonosítója és neve" into call_code and call_name.
 * Input: "GINOP_PLUSZ-2.1.1-21 - Mikro-, kis- és középvállalkozások..."
 * Output: { call_code: "GINOP_PLUSZ-2.1.1-21", call_name: "Mikro-, kis-..." }
 */
export function parseCallFull(str) {
  if (!str || typeof str !== 'string') return { call_code: '', call_name: '' };
  const idx = str.indexOf(' - ');
  if (idx === -1) {
    return { call_code: str.trim(), call_name: '' };
  }
  return {
    call_code: str.slice(0, idx).trim(),
    call_name: str.slice(idx + 3).trim(),
  };
}

// KV label -> schema field mapping
// Note: 'leiras' is populated from projectData.projekt_osszefoglalas (raw __NEXT_DATA__)
// and is not a KV label — handled separately in mapKvToSchema.
const FIELD_MAP = {
  'Pályázati felhívás azonosítója és neve': '_call_full',
  'Projekt azonosítója': 'project_id',
  'Kedvezményezett neve': 'beneficiary_name',
  'A projekt címe': 'project_title',
  'Régió': 'region',
  'Vármegye': 'county',
  'Járás': 'district',
  'Település': 'city',
  'Támogatási kérelem benyújtásának dátuma': 'application_date',
  'Támogatás megítélésének dátuma': 'decision_date',
  'Támogatási szerződés hatályba lépése': 'contract_effective_date',
  'Projekt tervezett kezdése': 'planned_start_date',
  'Projekt tervezett befejezése': 'planned_end_date',
  'Megítélt támogatás összege (Ft)': 'awarded_amount_huf',
  'Szerződésben megítélt támogatás összege (Ft)': 'contract_awarded_amount_huf',
  'Projekt összköltsége (Ft)': 'total_project_cost_huf',
  'Támogatási arány (%)': 'funding_ratio_percent',
  'Gazdasági tevékenység': 'economic_activity',
  'Támogatási forma': 'funding_form',
  'Forrás': 'source_fund',
};

const DATE_FIELDS = new Set([
  'application_date', 'decision_date', 'contract_effective_date',
  'planned_start_date', 'planned_end_date',
]);

const AMOUNT_FIELDS = new Set([
  'awarded_amount_huf', 'contract_awarded_amount_huf', 'total_project_cost_huf',
]);

/**
 * Map raw KV (Hungarian labels) to clean schema record.
 */
export function mapKvToSchema(kv, sourceUrl, runId) {
  const record = {};

  for (const [huLabel, field] of Object.entries(FIELD_MAP)) {
    const rawValue = kv[huLabel];

    if (field === '_call_full') {
      const { call_code, call_name } = parseCallFull(rawValue);
      record.call_code = call_code;
      record.call_name = call_name;
    } else if (DATE_FIELDS.has(field)) {
      record[field] = parseDate(rawValue);
    } else if (AMOUNT_FIELDS.has(field)) {
      record[field] = parseAmount(rawValue);
    } else if (field === 'funding_ratio_percent') {
      record[field] = parsePercent(rawValue);
    } else {
      record[field] = rawValue !== undefined && rawValue !== null ? String(rawValue).trim() : '';
    }
  }

  record.record_uid = record.project_id || '';
  record.source_url = sourceUrl;
  record.scraped_at = new Date().toISOString();
  record.run_id = runId;

  // Capture raw project description from __NEXT_DATA__ projectData
  // kv may contain this under the internal key if extracted via the discovery path
  record.leiras = kv['_projekt_osszefoglalas'] || '';

  // AI enrichment columns — populated later by enrich.js
  record.osszefoglalo = '';
  record.fokusz_1 = '';
  record.fokusz_2 = '';
  record.fokusz_3 = '';

  // Cleaned name for Apollo/org search (avoids re-cleaning and wasted tokens)
  record.cleaned_company_name = cleanCompanyName(record.beneficiary_name || '');

  // Scraper never has website/contacts — these are populated later by Apollo pipeline
  record.company_website = '';
  record.contacts_found = '';
  record.apollo_status = '';

  return record;
}

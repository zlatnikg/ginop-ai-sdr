import 'dotenv/config';

export const CALLS = [
  {
    id: '211',
    callCode: 'GINOP_PLUSZ-2.1.1-21',
    url: 'https://www.palyazat.gov.hu/eredmenyek/tamogatott-projektek?op=GINOP_PLUSZ&program=Sz%C3%A9chenyi+terv+plusz&konstrukcio=GINOP_PLUSZ-2.1.1-21',
  },
  {
    id: '213',
    callCode: 'GINOP_PLUSZ-2.1.3-24',
    url: 'https://www.palyazat.gov.hu/eredmenyek/tamogatott-projektek?op=GINOP_PLUSZ&program=Sz%C3%A9chenyi+terv+plusz&konstrukcio=GINOP_PLUSZ-2.1.3-24',
  },
];

export const SORT_OPTION = 'Tám. megítélésének dátuma szerint csökkenő';

export const GOOGLE_SHEET_ID = process.env.GOOGLE_SHEET_ID || '';
export const GOOGLE_SERVICE_ACCOUNT_KEY_PATH = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH || './credentials/service-account.json';
export const HEADLESS = process.env.HEADLESS !== 'false';
export const EARLY_STOP_THRESHOLD = parseInt(process.env.EARLY_STOP_THRESHOLD || '3', 10);
export const INITIAL_MONTHS_BACK = parseInt(process.env.INITIAL_MONTHS_BACK || '12', 10);

export const RECORDS_TAB = 'records';
export const RUNS_TAB = 'runs';

export const RECORDS_HEADERS = [
  'record_uid', 'source_url', 'call_code', 'call_name',
  'beneficiary_name', 'cleaned_company_name', 'company_website', 'contacts_found', 'apollo_status', 'project_title', 'project_id',
  'region', 'county', 'district', 'city',
  'application_date', 'decision_date', 'contract_effective_date',
  'planned_start_date', 'planned_end_date',
  'awarded_amount_huf', 'contract_awarded_amount_huf',
  'total_project_cost_huf', 'funding_ratio_percent',
  'economic_activity', 'funding_form', 'source_fund',
  'scraped_at', 'run_id',
  'leiras',
  'osszefoglalo', 'fokusz_1', 'fokusz_2', 'fokusz_3',
];

export const RUNS_HEADERS = [
  'run_id', 'mode', 'started_at', 'finished_at', 'status',
  'url_211_total', 'url_211_new', 'url_211_updated', 'url_211_skipped',
  'url_213_total', 'url_213_new', 'url_213_updated', 'url_213_skipped',
  'error_message',
];

// ── Lead generation pipeline ──────────────────────────────────────────────────

export const LEADS_TAB = 'leads';

/** Canonical lifecycle states. Valid transitions enforced in db.js */
export const LEAD_LIFECYCLE = {
  NEW: 'new',
  EMAIL_PENDING_VERIFICATION: 'email_pending_verification',
  VERIFIED: 'verified',
  QUEUED_INSTANTLY: 'queued_instantly',
  SENT: 'sent',
  REPLIED: 'replied',
  MEETING_BOOKED: 'meeting_booked',
  QUALIFIED: 'qualified',
  DISQUALIFIED: 'disqualified',
  LINKEDIN_ONLY: 'linkedin_only',
};

export const LEADS_HEADERS = [
  'lead_id', 'record_uid', 'company_name',
  'first_name', 'last_name', 'email', 'email_status',
  'title', 'seniority', 'department', 'linkedin_url',
  'company_website', 'company_linkedin', 'company_hq', 'industry',
  'fokusz_1', 'fokusz_2', 'fokusz_3', 'osszefoglalo',
  'apollo_person_id', 'apollo_org_id', 'source',
  'domain_has_mx', 'bouncer_status', 'bouncer_score',
  'outreach_status', 'instantly_campaign_id', 'linkedin_status',
  'added_to_instantly_at', 'added_to_linkedin_at',
  'replied_at', 'reply_sentiment', 'notes',
  'created_at', 'updated_at',
  'record_score', 'lead_score', 'segment',
  'cleaned_company_name',
];

/** Min score (0-100) to spend Apollo credits. Below = queued for later. 0 = disabled (reach everyone). */
export const APOLLO_SCORE_THRESHOLD = parseInt(process.env.APOLLO_SCORE_THRESHOLD || '0', 10);

/** Min score (0-100) to spend Bouncer credits. Below = skipped. 0 = disabled (verify everyone). */
export const BOUNCER_SCORE_THRESHOLD = parseInt(process.env.BOUNCER_SCORE_THRESHOLD || '0', 10);

/** Segment -> Instantly campaign ID. Add more via env INSTANTLY_CAMPAIGN_<SEGMENT>. */
export const SEGMENTS = [
  { id: 'default', name: 'Default', keywords: [] },
  { id: 'digital', name: 'Digital/Software', keywords: ['digitális', 'szoftver', 'web', 'automatizál', 'AI', 'gépi tanulás', 'ERP', 'CRM', 'platform'] },
  { id: 'manufacturing', name: 'Manufacturing', keywords: ['gyártás', 'gyártó', 'termelés', 'automatizál', 'folyamat'] },
  { id: 'retail', name: 'Retail/Commerce', keywords: ['kereskedelmi', 'webshop', 'e-commerce', 'forgalmaz'] },
];

export const LINKEDIN_ONLY_TAB = 'linkedin_only';

export const LINKEDIN_ONLY_HEADERS = [
  'lead_id', 'record_uid', 'company_name',
  'first_name', 'last_name', 'title', 'seniority',
  'linkedin_url', 'company_website', 'company_linkedin', 'industry',
  'fokusz_1', 'fokusz_2', 'fokusz_3', 'osszefoglalo',
  'apollo_person_id', 'apollo_org_id',
  'linkedin_status', 'added_to_linkedin_at', 'notes',
  'created_at', 'updated_at',
  'cleaned_company_name',
];

export const APOLLO_API_KEY = process.env.APOLLO_API_KEY || '';
export const BOUNCER_API_KEY = process.env.BOUNCER_API_KEY || '';
export const INSTANTLY_API_KEY = process.env.INSTANTLY_API_KEY || '';
export const INSTANTLY_CAMPAIGN_ID = process.env.INSTANTLY_CAMPAIGN_ID || '';

/** Segment -> campaign ID. Falls back to INSTANTLY_CAMPAIGN_ID if not set. */
export function getCampaignIdForSegment(segmentId) {
  const envKey = `INSTANTLY_CAMPAIGN_${segmentId.toUpperCase()}`;
  return process.env[envKey] || INSTANTLY_CAMPAIGN_ID;
}

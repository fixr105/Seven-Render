/**
 * CRIF High Mark soft pull — pure mapping + decision logic (no I/O).
 *
 * Turns a `crif_report_v1` response into:
 *  1. the `QualifyResponse` shape the wizard / post-submit engine already consume
 *     (ok, pass, score, is_ntc, failed[], applicant{…}, bureau_ref, …)
 *  2. the Bureau Cache row the pricing step (`getPricing`) and PAN autofill already read
 *     (score, result_json.applicant, result_json.score, …)
 *
 * Nothing here knows about Experian. Nothing here writes anywhere.
 */

import {
  evaluateCheckpoints,
  type ApplicantParameters,
  type LenderBreCheckpoint,
} from '../config/lenderBreCheckpoints.logic.js';

export const CRIF_SOURCE = 'crif_v1';

/** Shape of the (fixed) crif_report_v1 webhook response we rely on. Everything optional. */
export type CrifToolResponse = {
  ok?: boolean;
  source?: string;
  http_status?: number | null;
  score?: string | number | null;
  score_type?: string | null;
  score_factors?: string | null;
  is_ntc?: boolean;
  facts?: Record<string, unknown> | null;
  report_link?: string | null;
  result?: Record<string, unknown> | null;
  ref_id?: string | null;
  credits_used?: number | null;
  error_type?: string | null;
  error_message?: string | null;
};

/**
 * A bureau "no hit" (no record for this PAN) is an NTC outcome, not a failure. Vendors surface it
 * as an error, so the message/type is matched against Config `bureau_nohit_patterns`.
 */
export const DEFAULT_NOHIT_PATTERNS = ['no hit', 'no record', 'not found', 'no data', 'no credit history', 'ntc', 'new to credit', 'no match', 'consumer not found'];

export function isNoHit(res: CrifToolResponse | null | undefined, patterns: string[] = DEFAULT_NOHIT_PATTERNS): boolean {
  if (!res || res.ok === true) return false;
  const hay = `${res.error_type ?? ''} ${res.error_message ?? ''}`.toLowerCase().replace(/[_-]+/g, ' ');
  if (!hay.trim()) return false;
  return patterns.map((p) => p.trim().toLowerCase()).filter(Boolean).some((p) => hay.includes(p));
}

/** Synthesise the success-shaped response an NTC no-hit should have produced. */
export function noHitAsNtc(res: CrifToolResponse): CrifToolResponse {
  return { ...res, ok: true, score: null, is_ntc: true, result: null, score_type: res.score_type ?? null, error_type: res.error_type ?? 'NO_HIT' };
}

export type SoftpullInput = {
  fullName: string;
  mobile: string;
  pan: string;
  consentAt: string;
  applicationId: string;
  requestedAmount: number;
  hasBankStatement?: boolean;
};

export type QualifyApplicantOut = {
  name?: string;
  first_name?: string;
  last_name?: string;
  dob?: string;
  pan?: string;
  mobile?: string;
  email?: string;
  gender?: string;
  addresses?: Array<{ line1?: string; line2?: string; city?: string; state_code?: string; pin?: string }>;
  score?: string;
};

export type QualifyResponseOut = {
  ok: boolean;
  pass?: boolean;
  score?: number | null;
  is_ntc?: boolean;
  bureau_ref?: string;
  kill_code?: string;
  borrower_message?: string;
  failed?: Array<{ code: string; reason?: string }>;
  applicant?: QualifyApplicantOut | null;
  cached?: boolean;
  provider?: string;
  score_type?: string | null;
  credits_used?: number | null;
  report_link?: string | null;
  state?: string;
  error?: string;
};

/* ---------- small readers ---------- */

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(v: unknown): string {
  return v == null ? '' : String(v).trim();
}
export function num(v: unknown): number | null {
  if (v == null) return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function normalizePan(v: string): string {
  return v.replace(/[\s-]/g, '').toUpperCase();
}

/** CRIF dates are DD-MM-YYYY. The wizard wants YYYY-MM-DD. */
export function crifDateToIso(raw: string): string {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw.trim());
  if (!m) return raw.trim();
  return `${m[3]}-${m[2]}-${m[1]}`;
}
function crifDate(raw: string): Date | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(raw.trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1])));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The report itself — nested under result.credit_report (handle a flat shape too). */
export function crifReport(res: CrifToolResponse): Record<string, unknown> | null {
  const result = asRecord(res.result);
  if (!result) return null;
  return asRecord(result.credit_report) ?? result;
}

function listOf(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) return v.map(asRecord).filter((x): x is Record<string, unknown> => x != null);
  const one = asRecord(v);
  return one ? [one] : [];
}

/* ---------- applicant (autofill) ---------- */

/**
 * CRIF's ADDRESS-1 is one free-text line, e.g.
 * "107, VILLA DE FLORES, ... VIDHYANAGAR, ... BHAV 364002 GJ GJ GJ Gujarat 364002"
 * We keep it whole as line1 and pull the 6-digit PIN + trailing state name out of it.
 */
export function splitCrifAddress(raw: string): { line1: string; city: string; state_code: string; pin: string } {
  const text = raw.replace(/\s+/g, ' ').trim();
  const pinMatch = /\b([1-9]\d{5})\b(?!.*\b[1-9]\d{5}\b)/.exec(text);
  const pin = pinMatch ? pinMatch[1] : '';
  // State: last capitalised word(s) before the final PIN, after any 2-letter codes.
  let state_code = '';
  const tail = pin ? text.slice(0, text.lastIndexOf(pin)).trim() : text;
  const stateMatch = /([A-Z][a-z]+(?: [A-Z][a-z]+)*)\s*$/.exec(tail);
  if (stateMatch) state_code = stateMatch[1];
  // City: the comma-separated segment just before the state/PIN block.
  const parts = text.split(',').map((p) => p.trim()).filter(Boolean);
  let city = '';
  if (parts.length >= 2) {
    const candidate = parts[parts.length - 1].replace(/\d{6}/g, '').replace(/\b[A-Z]{2}\b/g, '').replace(state_code, '').trim();
    city = candidate.split(' ').filter((w) => /^[A-Za-z]+$/.test(w)).slice(0, 2).join(' ');
  }
  return { line1: text, city, state_code, pin };
}

export function applicantFromCrif(res: CrifToolResponse, fallback: { fullName: string; mobile: string; pan: string }): QualifyApplicantOut {
  const report = crifReport(res);
  const req = asRecord(report?.REQUEST) ?? {};
  const name = str(req.NAME) || fallback.fullName;
  const nameParts = name.split(/\s+/).filter(Boolean);
  const out: QualifyApplicantOut = {
    name,
    first_name: nameParts[0] ?? '',
    last_name: nameParts.slice(1).join(' '),
    pan: normalizePan(str(req.PAN) || fallback.pan),
    mobile: str(req['PHONE-1']) || fallback.mobile,
  };
  const dob = str(req.DOB);
  if (dob) out.dob = crifDateToIso(dob);
  const email = str(req['EMAIL-1']);
  if (email) out.email = email;
  const gender = str(req.GENDER);
  if (gender) out.gender = gender;
  const addr = str(req['ADDRESS-1']);
  if (addr) {
    const a = splitCrifAddress(addr);
    out.addresses = [{ line1: a.line1, line2: str(req['ADDRESS-2']) || undefined, city: a.city, state_code: a.state_code, pin: a.pin }];
  }
  const score = num(res.score);
  if (score != null) out.score = String(score);
  return out;
}

/* ---------- BRE checkpoint parameters from CRIF ---------- */

export type CrifDerived = {
  score: number | null;
  scoreType: string | null;
  isNtc: boolean;
  params: ApplicantParameters;
  cacheCounters: {
    dpd_30: number | null;
    dpd_60: number | null;
    dpd_90: number | null;
    writeoff_count: number | null;
    settled_count: number | null;
    active_accounts: number | null;
    total_outstanding: number | null;
    enquiry_count_6m: number | null;
    enquiry_count_3m: number | null;
    oldest_account_months: number | null;
  };
};

/**
 * Parse a CRIF COMBINED-PAYMENT-HISTORY string into {date, dpd} entries.
 * Format (per CRIF CCR): "Jan:2026,000/XXX|Dec:2025,030/XXX|..." — DPD is the number before "/".
 * Unknown formats return [] (rules then simply don't fire — never a false rejection).
 */
export function parsePaymentHistory(raw: unknown): Array<{ date: Date; dpd: number }> {
  const text = str(raw);
  if (!text) return [];
  const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const out: Array<{ date: Date; dpd: number }> = [];
  for (const chunk of text.split('|')) {
    const m = /^\s*([A-Za-z]{3}):(\d{4}),\s*([0-9]{1,3})\b/.exec(chunk);
    if (!m) continue;
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon == null) continue;
    out.push({ date: new Date(Date.UTC(Number(m[2]), mon, 1)), dpd: Number(m[3]) });
  }
  return out;
}

function monthsBetween(a: Date, b: Date): number {
  return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
}

/**
 * Derive everything the Lender BRE checkpoints key on, from the CRIF report.
 * Parameter names match the `Lender BRE Checkpoints` table exactly.
 * Anything we cannot derive is left undefined — `ruleFails` treats undefined as "rule does not fire".
 */
export function deriveFromCrif(res: CrifToolResponse, input: SoftpullInput, now: Date = new Date()): CrifDerived {
  const report = crifReport(res);
  // CRIF returns -1 (or nothing) when there is no score: no-hit / thin file. That is NTC, not a low score.
  const rawScore = num(res.score);
  const scoreIsReal = rawScore != null && rawScore >= 300;
  const score = scoreIsReal ? rawScore : null;
  const scoreType = res.score_type ? String(res.score_type) : null;

  const summary = asRecord(report?.['ACCOUNTS-SUMMARY']) ?? {};
  const derived = asRecord(summary['DERIVED-ATTRIBUTES']) ?? {};
  const primary = asRecord(summary['PRIMARY-ACCOUNTS-SUMMARY']) ?? {};
  const accounts = listOf(asRecord(report?.RESPONSES)?.RESPONSE);

  let emiOverdue = 0;
  let ccOverdue = 0;
  let anyOverdueNow = false;
  let writeoffCount = 0;
  let settledCount = 0;
  let totalOutstanding = 0;
  let dpd30 = 0, dpd60 = 0, dpd90 = 0;
  let dpd3m = false, dpd6m = false, dpd60plus24m = false, dpd90plus36m = false, overdue12m = false, writtenOff3y = false;
  let oldestOpen: Date | null = null;

  for (const acct of accounts) {
    const ld = asRecord(acct['LOAN-DETAILS']) ?? acct;
    const type = str(ld['ACCT-TYPE']);
    const overdue = num(ld['OVERDUE-AMT']) ?? 0;
    const balance = num(ld['CURRENT-BAL']) ?? 0;
    const writeOffAmt = num(ld['WRITE-OFF-AMT']) ?? 0;
    const status = str(ld['ACCOUNT-STATUS']).toLowerCase();
    const opened = crifDate(str(ld['DISBURSED-DT']));
    const closed = str(ld['CLOSED-DATE'] ?? ld['CLOSED-DT']);
    const reportedDt = crifDate(str(ld['DATE-REPORTED'] ?? ld['REPORTED-DT']));

    totalOutstanding += balance;
    if (overdue > 0) {
      anyOverdueNow = true;
      if (/credit\s*card/i.test(type)) ccOverdue += overdue; else emiOverdue += overdue;
    }
    if (writeOffAmt > 0 || /written?\s*off/.test(status)) {
      writeoffCount += 1;
      if (!reportedDt || monthsBetween(reportedDt, now) <= 36) writtenOff3y = true;
    }
    if (/settled/.test(status)) settledCount += 1;
    if (opened && !closed && (!oldestOpen || opened < oldestOpen)) oldestOpen = opened;

    for (const h of parsePaymentHistory(ld['COMBINED-PAYMENT-HISTORY'])) {
      const age = monthsBetween(h.date, now);
      if (h.dpd <= 0) continue;
      if (age <= 3) dpd3m = true;
      if (age <= 6) dpd6m = true;
      if (age <= 12) overdue12m = true;
      if (age <= 24 && h.dpd >= 60) dpd60plus24m = true;
      if (age <= 36 && h.dpd >= 90) dpd90plus36m = true;
      if (h.dpd >= 90) dpd90 += 1; else if (h.dpd >= 60) dpd60 += 1; else if (h.dpd >= 30) dpd30 += 1;
    }
  }

  // Summary-level attributes are authoritative when the per-account history was missing.
  const newDelinq6m = num(derived['NEW-DELINQ-ACCOUNT-IN-LAST-SIX-MONTHS']) ?? 0;
  if (newDelinq6m > 0) dpd6m = true;
  if (anyOverdueNow) overdue12m = true;
  const overdueAccts = num(primary['PRIMARY-OVERDUE-NUMBER-OF-ACCOUNTS']) ?? 0;
  if (overdueAccts > 0) overdue12m = true;
  if ((num(primary['PRIMARY-OVERDUE-AMOUNT']) ?? 0) > emiOverdue + ccOverdue) emiOverdue = num(primary['PRIMARY-OVERDUE-AMOUNT']) ?? emiOverdue;

  // Enquiries: 30-day count from INQUIRY-HISTORY when present; 6m from summary.
  const enquiries6m = num(derived['INQURIES-IN-LAST-SIX-MONTHS']);
  let enquiries30d = 0, enquiries3m = 0, sawHistory = false;
  for (const inq of listOf(asRecord(report?.['INQUIRY-HISTORY'])?.HISTORY)) {
    const d = crifDate(str(inq['INQUIRY-DATE']));
    if (!d) continue;
    sawHistory = true;
    const days = (now.getTime() - d.getTime()) / 86_400_000;
    if (days <= 30) enquiries30d += 1;
    if (days <= 92) enquiries3m += 1;
  }

  const activeAccounts = num(primary['PRIMARY-ACTIVE-NUMBER-OF-ACCOUNTS']);
  const totalAccounts = num(primary['PRIMARY-NUMBER-OF-ACCOUNTS']);
  // NTC = vendor says so, or no real score at all. An NTC applicant is routed to the bank-statement
  // step by the `ntc_bank_statement` rule — never killed by `cibil_score` (which is left unset).
  const isNtc = Boolean(res.is_ntc) || !scoreIsReal;

  const histYears = num(derived['LENGTH-OF-CREDIT-HISTORY-YEAR']);
  const histMonths = num(derived['LENGTH-OF-CREDIT-HISTORY-MONTH']);
  const oldestMonths =
    histYears != null || histMonths != null
      ? (histYears ?? 0) * 12 + (histMonths ?? 0)
      : oldestOpen ? monthsBetween(oldestOpen, now) : null;

  const params: ApplicantParameters = {
    loan_amount: Number.isFinite(input.requestedAmount) ? input.requestedAmount : undefined,
    emi_overdue: emiOverdue,
    cc_overdue: ccOverdue,
    overdue_12m: overdue12m,
    dpd_3m: dpd3m,
    dpd_6m: dpd6m,
    dpd_60plus_24m: dpd60plus24m,
    dpd_90plus_36m: dpd90plus36m,
    written_off_3y: writtenOff3y,
    enquiries_30d: sawHistory ? enquiries30d : undefined,
    ntc_bank_statement: isNtc ? Boolean(input.hasBankStatement) : undefined,
    bureau_report_present: true,
  };
  if (!isNtc && score != null) params.cibil_score = score;

  return {
    score, scoreType, isNtc, params,
    cacheCounters: {
      dpd_30: dpd30, dpd_60: dpd60, dpd_90: dpd90,
      writeoff_count: writeoffCount, settled_count: settledCount,
      active_accounts: activeAccounts, total_outstanding: totalOutstanding,
      enquiry_count_6m: enquiries6m, enquiry_count_3m: sawHistory ? enquiries3m : null,
      oldest_account_months: oldestMonths,
    },
  };
}

/* ---------- decision ---------- */

export type SoftpullDecision = {
  pass: boolean;
  isNtc: boolean;
  failed: Array<{ code: string; reason?: string }>;
  killCode?: string;
  borrowerMessage?: string;
};

/**
 * pass = no active checkpoint fires for the chosen lender.
 * NTC is a *state*, not a failure: an NTC applicant passes the checkpoints unless the
 * `ntc_bank_statement` rule fires — which the engine already handles via the NTC upload step.
 */
export function decideSoftpull(derived: CrifDerived, checkpoints: LenderBreCheckpoint[], lenderUserIds: string[] | null): SoftpullDecision {
  const applicable = lenderUserIds && lenderUserIds.length
    ? checkpoints.filter((c) => lenderUserIds.includes(c.userId))
    : checkpoints;
  const decision = evaluateCheckpoints(applicable, derived.params);
  const failed = decision.failedRules.map((code) => ({ code }));
  if (decision.status === 'BRE APPROVED') {
    return { pass: true, isNtc: derived.isNtc, failed: [] };
  }
  const killCode = decision.reason || failed[0]?.code;
  return {
    pass: false,
    isNtc: derived.isNtc,
    failed,
    killCode,
    borrowerMessage: killCode ? `Credit check did not pass (${killCode}).` : 'Credit check did not pass.',
  };
}

/* ---------- outputs ---------- */

export function buildQualifyResponse(
  res: CrifToolResponse,
  input: SoftpullInput,
  derived: CrifDerived,
  decision: SoftpullDecision,
  cached: boolean
): QualifyResponseOut {
  return {
    ok: true,
    pass: decision.pass,
    score: derived.score,
    is_ntc: decision.isNtc,
    bureau_ref: str(res.ref_id),
    failed: decision.failed,
    ...(decision.killCode ? { kill_code: decision.killCode } : {}),
    ...(decision.borrowerMessage && !decision.pass ? { borrower_message: decision.borrowerMessage } : {}),
    applicant: applicantFromCrif(res, { fullName: input.fullName, mobile: input.mobile, pan: input.pan }),
    cached,
    provider: CRIF_SOURCE,
    score_type: derived.scoreType,
    credits_used: res.credits_used ?? null,
    report_link: res.report_link ?? null,
  };
}

export function buildErrorQualifyResponse(res: CrifToolResponse | null, message: string): QualifyResponseOut {
  return {
    ok: false,
    state: 'BUREAU_ERROR',
    error: message,
    provider: CRIF_SOURCE,
    credits_used: res?.credits_used ?? null,
    bureau_ref: str(res?.ref_id),
    applicant: null,
  };
}

/**
 * The Bureau Cache row. Column names match the live table exactly.
 * `result_json` carries what `getPricing` (score / is_ntc) and PAN autofill (applicant) read.
 * Only ever call this for a successful pull — a failure never produces a row.
 */
export function buildBureauCacheFields(
  res: CrifToolResponse,
  input: SoftpullInput,
  derived: CrifDerived,
  decision: SoftpullDecision,
  baseId: string,
  now: Date = new Date()
): Record<string, unknown> {
  const applicant = applicantFromCrif(res, { fullName: input.fullName, mobile: input.mobile, pan: input.pan });
  const pan = normalizePan(input.pan);
  const pulledAt = now.toISOString();
  const resultJson = {
    source: CRIF_SOURCE,
    score: derived.score,
    score_type: derived.scoreType,
    is_ntc: decision.isNtc,
    pass: decision.pass,
    failed: decision.failed,
    applicant,
    facts: res.facts ?? null,
    report_link: res.report_link ?? null,
    bureau_ref: str(res.ref_id),
    pulled_at: pulledAt,
  };
  const c = derived.cacheCounters;
  const fields: Record<string, unknown> = {
    cache_id: `BC-${pan}-${now.getTime()}`,
    pan,
    mobile: input.mobile,
    name: applicant.name ?? input.fullName,
    is_ntc: decision.isNtc,
    pass: decision.pass,
    raw_response: JSON.stringify(res.result ?? null),
    result_json: JSON.stringify(resultJson),
    pulled_at: pulledAt,
    source: CRIF_SOURCE,
    base_id: baseId,
    application_id: input.applicationId,
    consent_bureau_at: input.consentAt,
    bureau_ref: str(res.ref_id),
  };
  if (derived.score != null) fields.score = derived.score;
  for (const [k, v] of Object.entries(c)) if (v != null) fields[k] = v;
  return fields;
}

/** True when a Bureau Cache row carries a usable result (score or NTC). Empty rows are a MISS. */
export function cacheRowIsUsable(row: Record<string, unknown>): boolean {
  if (num(row.score) != null) return true;
  if (row.is_ntc === true || String(row.is_ntc).toLowerCase() === 'true') return true;
  const rj = asRecord(typeof row.result_json === 'string' ? safeJson(row.result_json) : row.result_json);
  if (rj && (num(rj.score) != null || rj.is_ntc === true)) return true;
  return false;
}
export function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

export function cacheRowIsFresh(row: Record<string, unknown>, cacheDays: number, now: Date = new Date()): boolean {
  const t = Date.parse(str(row.pulled_at));
  if (!Number.isFinite(t)) return false;
  const age = now.getTime() - t;
  return age >= 0 && age < cacheDays * 86_400_000;
}

/** Rebuild a QualifyResponse from a cached row so re-qualify never re-pulls. */
export function qualifyResponseFromCacheRow(
  row: Record<string, unknown>,
  input: SoftpullInput,
  checkpoints: LenderBreCheckpoint[],
  lenderUserIds: string[] | null
): QualifyResponseOut | null {
  const rj = asRecord(typeof row.result_json === 'string' ? safeJson(row.result_json) : row.result_json);
  if (!rj) return null;
  const pseudo: CrifToolResponse = {
    ok: true,
    score: (rj.score as number | null) ?? num(row.score),
    score_type: (rj.score_type as string | null) ?? null,
    is_ntc: rj.is_ntc === true,
    facts: asRecord(rj.facts),
    report_link: (rj.report_link as string | null) ?? null,
    result: asRecord(typeof row.raw_response === 'string' ? safeJson(row.raw_response) : row.raw_response),
    ref_id: str(rj.bureau_ref ?? row.bureau_ref),
  };
  const derived = deriveFromCrif(pseudo, input);
  const decision = decideSoftpull(derived, checkpoints, lenderUserIds);
  const out = buildQualifyResponse(pseudo, input, derived, decision, true);
  const cachedApplicant = asRecord(rj.applicant);
  if (cachedApplicant) out.applicant = cachedApplicant as QualifyApplicantOut;
  return out;
}

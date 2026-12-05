/**
 * Fintree toolbox — pure logic, no I/O.
 *
 * Contract (fintree/v1 toolbox): one POST `{ tool, input }`, ALWAYS HTTP 200, branch on `success`.
 * `next_step` / `status` / `stage` are stored RAW — Fintree's post-Login values are undocumented,
 * so nothing here converts them to enums or rejects an unseen value.
 */

/* ---------- envelope ---------- */

export type FintreeEnvelope = {
  success: boolean;
  tool: string;
  request_id?: string | null;
  lan?: string | null;
  partner_ref?: string | null;
  http_status?: number | null;
  code: string;
  message?: string;
  user_message?: string;
  action?: string;
  errors?: unknown[];
  retryable?: boolean;
  retry_after_seconds?: number | null;
  next_step?: string | null;
  poll_again?: boolean;
  summary?: FintreeStatusSummary | null;
  data?: Record<string, unknown> | unknown[] | null;
  meta?: Record<string, unknown> | null;
  ignored_fields?: string[];
  attempts?: number;
  latency_ms?: number;
  // loan-status-batch
  count?: number;
  ok_count?: number;
  poll_again_lans?: string[];
  results?: FintreeEnvelope[];
};

export type FintreeStatusSummary = {
  status?: string | null;
  stage?: string | null;
  aadhaar_status?: string | null;
  kyc_url?: string | null;
  bureau_status?: string | null;
  bureau_score?: number | null;
  can_continue?: boolean | null;
  bureau_reasons?: unknown[];
  booking?: {
    loan_details_saved?: boolean;
    guarantor_saved?: boolean;
    co_applicant_saved?: boolean;
    submitted?: boolean;
  } | null;
};

export const FINTREE_TOOLS = [
  'consent-get', 'otp-send', 'otp-verify', 'dealer-create', 'dealer-list', 'dealer-get',
  'loan-create', 'loan-status', 'loan-status-batch', 'aadhaar-link', 'aadhaar-status',
  'bureau-retry', 'loan-details', 'applicant-add', 'loan-submit', 'calc-gross-amount',
] as const;
export type FintreeTool = (typeof FINTREE_TOOLS)[number];

export type ApplicantType = 'BORROWER' | 'GUARANTOR' | 'CO_APPLICANT';

export function normalizeApplicantType(v: unknown): ApplicantType | null {
  const s = String(v ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (s === 'BORROWER') return 'BORROWER';
  if (s === 'GUARANTOR') return 'GUARANTOR';
  if (s === 'CO_APPLICANT' || s === 'COAPPLICANT') return 'CO_APPLICANT';
  return null;
}

/** Defensive parse of whatever the webhook returned. Never throws. */
export function parseEnvelope(raw: unknown, tool: string): FintreeEnvelope {
  if (!raw || typeof raw !== 'object') {
    return { success: false, tool, code: 'UPSTREAM_NON_JSON', user_message: 'Lender service returned an unreadable response.', retryable: false };
  }
  const r = raw as Record<string, unknown>;
  const success = r.success === true;
  return {
    ...(r as object),
    success,
    tool: String(r.tool ?? tool),
    code: String(r.code ?? (success ? 'OK' : 'UNKNOWN_ERROR')),
    user_message: typeof r.user_message === 'string' ? r.user_message : '',
    message: typeof r.message === 'string' ? r.message : '',
    retryable: r.retryable === true,
    next_step: r.next_step == null ? null : String(r.next_step),
    poll_again: r.poll_again === true,
    summary: r.summary && typeof r.summary === 'object' ? (r.summary as FintreeStatusSummary) : null,
    data: (r.data as FintreeEnvelope['data']) ?? null,
    meta: r.meta && typeof r.meta === 'object' ? (r.meta as Record<string, unknown>) : null,
  } as FintreeEnvelope;
}

export function dataObj(env: FintreeEnvelope): Record<string, unknown> {
  return env.data && typeof env.data === 'object' && !Array.isArray(env.data) ? (env.data as Record<string, unknown>) : {};
}

/* ---------- next_step routing (documented values only; unknown → 'unknown', never thrown) ---------- */

export type JourneyRoute =
  | 'aadhaar_pending'       // BORROWER_AADHAAR — keep polling, show kyc_url
  | 'bureau_pending'        // BUREAU_IN_PROGRESS — keep polling
  | 'bureau_retry'          // BUREAU_RETRY — call bureau-retry once, then poll
  | 'bureau_rejected'       // BUREAU_REJECTED — stop, file rejected
  | 'loan_details'          // LOAN_DETAILS — send commercials
  | 'applicants'            // GUARANTOR_OR_CO_APPLICANT — add applicant(s)
  | 'applicant_aadhaar'     // GUARANTOR_AADHAAR / CO_APPLICANT_AADHAAR
  | 'ready_to_submit'       // FINAL_SUBMISSION
  | 'final_validation'      // FINAL_VALIDATION_IN_PROGRESS — poll
  | 'check_final'           // CHECK_FINAL_STATUS — poll / ops
  | 'unknown';

export function routeForNextStep(nextStep: string | null | undefined): JourneyRoute {
  const s = String(nextStep ?? '').trim().toUpperCase();
  switch (s) {
    case 'BORROWER_AADHAAR': return 'aadhaar_pending';
    case 'BUREAU_IN_PROGRESS': return 'bureau_pending';
    case 'BUREAU_RETRY': return 'bureau_retry';
    case 'BUREAU_REJECTED': return 'bureau_rejected';
    case 'LOAN_DETAILS': return 'loan_details';
    case 'GUARANTOR_OR_CO_APPLICANT': return 'applicants';
    case 'GUARANTOR_AADHAAR':
    case 'CO_APPLICANT_AADHAAR': return 'applicant_aadhaar';
    case 'FINAL_SUBMISSION': return 'ready_to_submit';
    case 'FINAL_VALIDATION_IN_PROGRESS': return 'final_validation';
    case 'CHECK_FINAL_STATUS': return 'check_final';
    default: return 'unknown';
  }
}

export const DEFAULT_POLL_NEXT_STEPS = [
  'BORROWER_AADHAAR', 'BUREAU_IN_PROGRESS', 'BUREAU_RETRY', 'FINAL_VALIDATION_IN_PROGRESS',
];

/** Should the 15-minute sweep include this row? */
export function shouldSweep(row: Record<string, unknown>, pollNextSteps: string[], now: Date, aadhaarExpiryHours = 72): boolean {
  if (row.poll_again === true || String(row.poll_again).toLowerCase() === 'true') return true;
  const step = String(row.next_step ?? '').toUpperCase();
  if (!pollNextSteps.includes(step)) return false;
  if (step === 'BORROWER_AADHAAR') {
    const created = Date.parse(String(row.created_at ?? ''));
    if (Number.isFinite(created) && now.getTime() - created > aadhaarExpiryHours * 3_600_000) return false;
  }
  return true;
}

/**
 * A submitted loan with no decision yet must keep being swept even after Fintree stops saying
 * poll_again (e.g. CHECK_FINAL_STATUS) — otherwise approval is only noticed when a dealer has the
 * file open. Capped so an abandoned file does not poll forever.
 */
export function awaitingDecision(row: Record<string, unknown>, approved: string[], rejected: string[], now: Date, maxDays = 30): boolean {
  const sub = Date.parse(String(row.submitted_at ?? ''));
  if (!Number.isFinite(sub)) return false;
  if (now.getTime() - sub > maxDays * 86_400_000) return false;
  return decideFintree(row, approved, rejected) === 'pending';
}

/** Journey is blocked for the dealer (needs ops), not just waiting. */
export function needsOpsAttention(row: Record<string, unknown>, now: Date): string | null {
  const step = String(row.next_step ?? '').toUpperCase();
  if (step === 'FINAL_VALIDATION_IN_PROGRESS') {
    const sub = Date.parse(String(row.submitted_at ?? ''));
    if (Number.isFinite(sub) && now.getTime() - sub > 24 * 3_600_000) return 'Submitted over 24h ago and still in final validation — contact Fintree with the LAN.';
  }
  return null;
}

/* ---------- persistence patches (field names = Fintree_Loans columns) ---------- */

export function loanPatchFromStatus(env: FintreeEnvelope, now: Date): Record<string, unknown> {
  const s = env.summary ?? {};
  const patch: Record<string, unknown> = {
    last_polled: now.toISOString(),
    poll_again: env.poll_again === true,
  };
  if (env.next_step) patch.next_step = env.next_step;
  if (s.status != null) patch.status = String(s.status);
  if (s.stage != null) patch.stage = String(s.stage);
  if (s.aadhaar_status != null) patch.aadhaar_status = String(s.aadhaar_status);
  if (s.kyc_url) patch.kyc_url = String(s.kyc_url);
  if (s.bureau_status != null) patch.bureau_status = String(s.bureau_status);
  if (typeof s.bureau_score === 'number' && Number.isFinite(s.bureau_score)) patch.bureau_score = s.bureau_score;
  if (s.booking) patch.booking = JSON.stringify(s.booking);
  if (!env.success) {
    patch.last_error_code = env.code;
    patch.last_user_message = env.user_message || env.message || '';
  } else {
    patch.last_error_code = '';
    patch.last_user_message = '';
  }
  return patch;
}

export function loanPatchFromCreate(env: FintreeEnvelope, now: Date): Record<string, unknown> {
  const d = dataObj(env);
  const aadhaar = (d.aadhaar && typeof d.aadhaar === 'object' ? d.aadhaar : {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {
    lan: String(env.lan ?? d.lan ?? ''),
    status: d.status != null ? String(d.status) : 'Login',
    stage: d.stage != null ? String(d.stage) : 'Login',
    next_step: env.next_step ?? 'BORROWER_AADHAAR',
    poll_again: true,
    last_polled: now.toISOString(),
    last_error_code: '',
    last_user_message: '',
  };
  if (aadhaar.status != null) patch.aadhaar_status = String(aadhaar.status);
  if (aadhaar.kyc_url) patch.kyc_url = String(aadhaar.kyc_url);
  return patch;
}

export function loanPatchFromError(env: FintreeEnvelope): Record<string, unknown> {
  return {
    last_error_code: env.code,
    last_user_message: env.user_message || env.message || 'Lender request failed.',
  };
}

/* ---------- inputs ---------- */

export type BorrowerInput = {
  first_name: string; last_name: string; gender: string; dob: string; father_name: string;
  mobile: string; email?: string; pan_number: string; driving_license?: string;
  address_line_1: string; address_line_2?: string; village_city: string; district: string; state: string; pincode: string;
  login_date?: string;
};

export function splitName(full: string): { first_name: string; last_name: string } {
  const parts = String(full ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first_name: '', last_name: '' };
  if (parts.length === 1) return { first_name: parts[0], last_name: '.' };
  return { first_name: parts.slice(0, -1).join(' '), last_name: parts[parts.length - 1] };
}

export function validateBorrower(b: Partial<BorrowerInput>): string[] {
  const missing: string[] = [];
  const need: Array<keyof BorrowerInput> = ['first_name', 'last_name', 'gender', 'dob', 'father_name', 'mobile', 'pan_number', 'address_line_1', 'village_city', 'district', 'state', 'pincode'];
  for (const k of need) if (!String(b[k] ?? '').trim()) missing.push(k);
  if (b.pan_number && !/^[A-Z]{5}\d{4}[A-Z]$/.test(String(b.pan_number).toUpperCase())) missing.push('pan_number(format)');
  if (b.mobile && !/^[6-9]\d{9}$/.test(cleanMobile(String(b.mobile)))) missing.push('mobile(format)');
  if (b.pincode && !/^\d{6}$/.test(String(b.pincode).trim())) missing.push('pincode(format)');
  return missing;
}

export function cleanMobile(v: string): string {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

export function buildLoanCreateInput(b: BorrowerInput, partnerLoanId: string, lockedLoanAmount: number): Record<string, unknown> {
  return {
    partner_loan_id: partnerLoanId,
    ...(b.login_date ? { login_date: b.login_date } : {}),
    first_name: b.first_name.trim(),
    last_name: b.last_name.trim(),
    gender: b.gender.trim(),
    dob: b.dob.trim(),
    father_name: b.father_name.trim(),
    mobile: cleanMobile(b.mobile),
    ...(b.email ? { email: b.email.trim() } : {}),
    pan_number: b.pan_number.trim().toUpperCase(),
    ...(b.driving_license ? { driving_license: b.driving_license.trim() } : {}),
    loan_amount: lockedLoanAmount,
    address_line_1: b.address_line_1.trim(),
    address_line_2: (b.address_line_2 ?? '').trim(),
    village_city: b.village_city.trim(),
    district: b.district.trim(),
    state: b.state.trim(),
    pincode: b.pincode.trim(),
  };
}

export type GrossCalc = {
  loan_amount: number; processing_fee: number; gps_charges: number; disbursal_amount: number;
  processing_fee_percentage: number; pf_excl_gst?: number; pf_gst?: number; gst_rate_pct?: number;
};

export function parseGrossCalc(env: FintreeEnvelope): GrossCalc | null {
  const d = dataObj(env);
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(String(v ?? '').replace(/,/g, '')));
  const loan_amount = n(d.loan_amount), processing_fee = n(d.processing_fee), gps_charges = n(d.gps_charges), disbursal_amount = n(d.disbursal_amount);
  if (![loan_amount, processing_fee, gps_charges, disbursal_amount].every(Number.isFinite)) return null;
  return {
    loan_amount, processing_fee, gps_charges, disbursal_amount,
    processing_fee_percentage: n(d.processing_fee_percentage),
    pf_excl_gst: Number.isFinite(n(d.pf_excl_gst)) ? n(d.pf_excl_gst) : undefined,
    pf_gst: Number.isFinite(n(d.pf_gst)) ? n(d.pf_gst) : undefined,
    gst_rate_pct: Number.isFinite(n(d.gst_rate_pct)) ? n(d.gst_rate_pct) : undefined,
  };
}

/** Verified OTP is valid 30 min and consumed by ONE loan-create / applicant-add. */
export function otpStillValid(verifiedAtIso: unknown, now: Date, windowMin = 30): boolean {
  const t = Date.parse(String(verifiedAtIso ?? ''));
  return Number.isFinite(t) && now.getTime() - t < windowMin * 60_000 && t <= now.getTime() + 60_000;
}

/* ---------- dealers ---------- */

export type FintreeProduct = { id: number | string; battery_type?: string; battery_name?: string; e_rickshaw_model?: string; price?: number };

export function parseProducts(raw: unknown): FintreeProduct[] {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  if (!Array.isArray(v)) return [];
  return v
    .filter((p) => p && typeof p === 'object' && (p as Record<string, unknown>).id != null)
    .map((p) => {
      const o = p as Record<string, unknown>;
      return { id: o.id as number | string, battery_type: str(o.battery_type), battery_name: str(o.battery_name), e_rickshaw_model: str(o.e_rickshaw_model), price: typeof o.price === 'number' ? o.price : undefined };
    });
}
function str(v: unknown): string | undefined { return v == null ? undefined : String(v); }

export function dealerUsable(row: Record<string, unknown> | null | undefined): boolean {
  return !!row && String(row.dealer_id ?? '').trim() !== '' && String(row.status ?? '').trim().toUpperCase() === 'APPROVED';
}

export function productBelongsToDealer(row: Record<string, unknown>, productId: unknown): boolean {
  const want = String(productId ?? '').trim();
  if (!want) return false;
  return parseProducts(row.products).some((p) => String(p.id) === want);
}

/** Build dealer-create from a Client KYC row (Seven's dealer record). */
export function buildDealerCreateInput(kyc: Record<string, unknown>, partnerReferenceId: string, products: FintreeProduct[] = []): { input: Record<string, unknown>; missing: string[] } {
  const g = (k: string) => String(kyc[k] ?? '').trim();
  const input: Record<string, unknown> = {
    partner_reference_id: partnerReferenceId,
    business_name: g('Dealer Name') || g('Trade Name'),
    trade_name: g('Trade Name') || g('Dealer Name'),
    business_type: 'Proprietorship',
    pan_number: g('Dealer PAN').toUpperCase(),
    gst_number: g('GST Number').toUpperCase(),
    owner_name: g('Dealer Name'),
    owner_mobile: cleanMobile(g('Dealer Contact')),
    owner_email: g('Dealer Email'),
    showroom_address: g('Dealer Address'),
    city: g('Dealer City'),
    state: g('Dealer State'),
    pincode: g('Dealer Pincode'),
    bank_name: g('Dealer Bank Name'),
    branch_name: g('Dealer City'),
    account_holder_name: g('Name in Bank') || g('Dealer Name'),
    account_number: g('Dealer Account Number'),
    ifsc_code: g('Dealer IFSC Code').toUpperCase(),
    products,
  };
  const missing = ['business_name', 'pan_number', 'gst_number', 'owner_mobile', 'showroom_address', 'city', 'state', 'pincode', 'bank_name', 'account_number', 'ifsc_code']
    .filter((k) => !String(input[k] ?? '').trim());
  return { input, missing };
}

/* ---------- PII masking for logs & API_Log ---------- */

export function maskMobile(m: unknown): string {
  const d = cleanMobile(String(m ?? ''));
  return d.length === 10 ? `${d.slice(0, 2)}XXXXXX${d.slice(-2)}` : 'XXXXXXXXXX';
}
export function maskPan(p: unknown): string {
  const s = String(p ?? '').toUpperCase();
  return s.length >= 10 ? `${s.slice(0, 5)}XXXX${s.slice(-1)}` : 'XXXXX';
}
export function maskInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (/mobile|phone/i.test(k)) out[k] = maskMobile(v);
    else if (/pan/i.test(k)) out[k] = maskPan(v);
    else if (/account_number|otp|aadhaar|dob|email|driving/i.test(k)) out[k] = '***';
    else if (typeof v === 'object' && v !== null) out[k] = Array.isArray(v) ? `[${v.length}]` : '{…}';
    else out[k] = v;
  }
  return out;
}

/* ---------- what the UI gets (never raw PII) ---------- */

export type FintreeDecision = 'approved' | 'rejected' | 'pending';

/**
 * Credit decision as Seven reads it. Fintree has no webhook and its post-Login status values are
 * undocumented, so the mapping lives in Config (fintree_approved_statuses / fintree_rejected_statuses)
 * and ops can override per loan (decision_override column). Nothing here is hard-coded.
 */
export function decideFintree(row: Record<string, unknown> | null, approved: string[], rejected: string[]): FintreeDecision {
  if (!row) return 'pending';
  const ov = String(row.decision_override ?? '').trim().toLowerCase();
  if (ov === 'approved' || ov === 'rejected') return ov;
  if (routeForNextStep(String(row.next_step ?? '')) === 'bureau_rejected') return 'rejected';
  const vals = [row.status, row.stage, row.next_step].map((v) => String(v ?? '').trim().toUpperCase()).filter(Boolean);
  if (vals.some((v) => rejected.includes(v))) return 'rejected';
  if (vals.some((v) => approved.includes(v))) return 'approved';
  return 'pending';
}

export type JourneyView = {
  enabled: boolean;
  /** Seven's read of Fintree's credit decision. Seven docs unlock only on 'approved'. */
  decision: FintreeDecision;
  decision_override: string | null;
  file_id: string;
  lan: string | null;
  route: JourneyRoute | 'not_started';
  next_step: string | null;
  status: string | null;
  stage: string | null;
  aadhaar_status: string | null;
  kyc_url: string | null;
  bureau_status: string | null;
  bureau_score: number | null;
  can_continue: boolean | null;
  booking: { loan_details_saved?: boolean; guarantor_saved?: boolean; co_applicant_saved?: boolean; submitted?: boolean } | null;
  amounts: { asset_amount: number | null; loan_amount: number | null; processing_fee: number | null; gps_charges: number | null; interest_rate: number | null; loan_tenure: number | null };
  poll_again: boolean;
  last_error_code: string | null;
  last_user_message: string | null;
  submitted_at: string | null;
  last_polled: string | null;
  ops_note: string | null;
  applicants: Array<{ applicant_type: string; name: string; mobile_masked: string; otp_verified: boolean; aadhaar_status: string | null; kyc_url: string | null; saved_to_fintree: boolean }>;
};

export function journeyView(fileId: string, enabled: boolean, row: Record<string, unknown> | null, applicants: Record<string, unknown>[], now: Date, statuses: { approved: string[]; rejected: string[] } = { approved: [], rejected: [] }): JourneyView {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const s = (v: unknown) => (v == null || v === '' ? null : String(v));
  let booking: JourneyView['booking'] = null;
  if (row?.booking) { try { booking = JSON.parse(String(row.booking)); } catch { booking = null; } }
  const route: JourneyView['route'] = !row ? 'not_started' : (row.lan ? routeForNextStep(s(row.next_step)) : 'not_started');
  return {
    enabled,
    decision: decideFintree(row, statuses.approved, statuses.rejected),
    decision_override: s(row?.decision_override),
    file_id: fileId,
    lan: s(row?.lan),
    route,
    next_step: s(row?.next_step),
    status: s(row?.status),
    stage: s(row?.stage),
    aadhaar_status: s(row?.aadhaar_status),
    kyc_url: s(row?.kyc_url),
    bureau_status: s(row?.bureau_status),
    bureau_score: n(row?.bureau_score),
    can_continue: route === 'bureau_rejected' ? false : (row?.bureau_status ? true : null),
    booking,
    amounts: {
      asset_amount: n(row?.asset_amount), loan_amount: n(row?.loan_amount), processing_fee: n(row?.processing_fee),
      gps_charges: n(row?.gps_charges), interest_rate: n(row?.interest_rate), loan_tenure: n(row?.loan_tenure),
    },
    poll_again: row?.poll_again === true || String(row?.poll_again).toLowerCase() === 'true',
    last_error_code: s(row?.last_error_code),
    last_user_message: s(row?.last_user_message),
    submitted_at: s(row?.submitted_at),
    last_polled: s(row?.last_polled),
    ops_note: row ? needsOpsAttention(row, now) : null,
    applicants: applicants.map((a) => ({
      applicant_type: String(a.applicant_type ?? ''),
      name: String(a.name ?? ''),
      mobile_masked: maskMobile(a.mobile),
      otp_verified: otpStillValid(a.otp_verified_at, now),
      aadhaar_status: s(a.aadhaar_status),
      kyc_url: s(a.kyc_url),
      saved_to_fintree: a.saved_to_fintree === true || String(a.saved_to_fintree).toLowerCase() === 'true',
    })),
  };
}

/**
 * Fintree journey — orchestration + persistence into the project's own base.
 *
 * Tables (created for this integration, written by the backend only):
 *   Fintree_Loans      one row per Seven file sent to Fintree; partner_loan_id = own record id
 *   Fintree_Applicants one row per applicant per loan; applicant_key = file_id|TYPE
 *   Fintree_Dealers    one row per Fintree dealer; seven_client_id = Clients.Client ID
 *
 * Every step: call the tool → persist → return the JourneyView the UI renders (Processing/Done/Failed).
 */

import { defaultLogger } from '../../utils/logger.js';
import { airtableGet, airtableWrite, formulaString } from '../airtable/genericWebhooks.js';
import { callFintreeTool, loadFintreeConfig, type FintreeConfig, type ToolCaller } from './fintreeClient.js';
import {
  awaitingDecision, buildDealerCreateInput, buildLoanCreateInput, cleanMobile, dataObj, dealerUsable, journeyView,
  loanPatchFromCreate, loanPatchFromError, loanPatchFromStatus, normalizeApplicantType, otpStillValid,
  parseGrossCalc, parseProducts, productBelongsToDealer, routeForNextStep, shouldSweep, validateBorrower,
  type ApplicantType, type BorrowerInput, type FintreeEnvelope, type FintreeProduct, type JourneyView,
} from './fintree.logic.js';

export const T_LOANS = 'Fintree_Loans';
export const T_APPLICANTS = 'Fintree_Applicants';
export const T_DEALERS = 'Fintree_Dealers';
const T_CLIENT_KYC = 'Client KYC';

export class FintreeError extends Error {
  constructor(message: string, public code: string, public status = 400, public env?: FintreeEnvelope) { super(message); }
}

export type Deps = {
  call: ToolCaller;
  get: typeof airtableGet;
  write: typeof airtableWrite;
  config: () => Promise<FintreeConfig>;
  now: () => Date;
};

const defaultDeps: Deps = { call: callFintreeTool, get: airtableGet, write: airtableWrite, config: loadFintreeConfig, now: () => new Date() };

type Row = Record<string, unknown> & { id?: string };

/* ---------- readers ---------- */

async function loanRow(d: Deps, fileId: string): Promise<Row | null> {
  const rows = await d.get(T_LOANS, `{file_id}=${formulaString(fileId)}`, 5);
  // Prefer the row that has a LAN; else the newest.
  rows.sort((a, b) => (b.lan ? 1 : 0) - (a.lan ? 1 : 0) || Date.parse(String(b.created_at ?? '')) - Date.parse(String(a.created_at ?? '')));
  return (rows[0] as Row) ?? null;
}

async function applicantRows(d: Deps, fileId: string): Promise<Row[]> {
  return (await d.get(T_APPLICANTS, `{file_id}=${formulaString(fileId)}`, 10)) as Row[];
}

async function applicantRow(d: Deps, fileId: string, type: ApplicantType): Promise<Row | null> {
  const rows = await d.get(T_APPLICANTS, `{applicant_key}=${formulaString(`${fileId}|${type}`)}`, 1);
  return (rows[0] as Row) ?? null;
}

async function dealerRowForClient(d: Deps, clientId: string): Promise<Row | null> {
  const rows = await d.get(T_DEALERS, `{seven_client_id}=${formulaString(clientId)}`, 1);
  return (rows[0] as Row) ?? null;
}

async function view(d: Deps, fileId: string, enabled: boolean): Promise<JourneyView> {
  const [row, apps, cfg] = await Promise.all([loanRow(d, fileId), applicantRows(d, fileId), d.config()]);
  return journeyView(fileId, enabled, row, apps, d.now(), { approved: cfg.approvedStatuses, rejected: cfg.rejectedStatuses });
}

/** Credit team / admin: force the decision for one loan (ops-confirmed with Fintree). */
export async function overrideDecision(fileId: string, decision: 'approved' | 'rejected' | '', by: string, d: Deps = defaultDeps): Promise<JourneyView> {
  const row = await loanRow(d, fileId);
  if (!row?.id) throw new FintreeError('No Fintree loan for this file yet.', 'NOT_STARTED', 404);
  await d.write(T_LOANS, { decision_override: decision, last_user_message: decision ? `Decision set to ${decision} by ${by}` : '' }, row.id);
  defaultLogger.info('fintree.decision_override', { fileId, lan: row.lan, decision, by });
  return view(d, fileId, true);
}

/** Borrower Aadhaar link expired / failed → fresh link. */
export async function resendBorrowerAadhaar(fileId: string, d: Deps = defaultDeps): Promise<JourneyView> {
  const row = await loanRow(d, fileId);
  if (!row?.lan || !row.id) throw new FintreeError('No Fintree loan for this file yet.', 'NOT_STARTED', 404);
  const env = await d.call('aadhaar-link', { lan: String(row.lan), applicant_type: 'BORROWER' });
  if (!env.success) throw new FintreeError(env.user_message || 'Could not send a new Aadhaar link.', env.code, 502, env);
  const ld = dataObj(env);
  await d.write(T_LOANS, { aadhaar_status: String(ld.status ?? 'INITIATED'), kyc_url: String(ld.kyc_url ?? '') }, row.id);
  return view(d, fileId, true);
}

/* ---------- dealer lock ---------- */

/**
 * A CLIENT user may only touch files their dealership owns. Checked against the Seven file itself
 * (Loan Applications.Client) so it holds before any Fintree row exists, and against the Fintree row's
 * seven_client_id once it does.
 */
export async function assertFileOwnedBy(fileId: string, clientId: string, d: Deps = defaultDeps): Promise<void> {
  const cid = String(clientId ?? '').trim();
  if (!cid) throw new FintreeError('No dealership on this login.', 'FORBIDDEN', 403);
  const loan = await loanRow(d, fileId);
  if (loan?.seven_client_id) {
    if (String(loan.seven_client_id).trim() !== cid) throw new FintreeError('This file belongs to another dealer.', 'FORBIDDEN', 403);
    return;
  }
  const apps = await d.get('Loan Applications', `{File ID}=${formulaString(fileId)}`, 1);
  const owner = String(apps[0]?.Client ?? apps[0]?.client_id ?? '').trim();
  if (!apps[0] || !owner || (owner !== cid && !owner.split(/[,\s]+/).includes(cid))) {
    throw new FintreeError('This file belongs to another dealer.', 'FORBIDDEN', 403);
  }
}

/* ---------- public API ---------- */

export async function fintreeEnabledFor(productId: string | null | undefined, d: Deps = defaultDeps): Promise<{ enabled: boolean; cfg: FintreeConfig }> {
  const cfg = await d.config();
  const pid = String(productId ?? '').trim();
  const enabled = Boolean(cfg.toolsUrl) && cfg.productIds.length > 0 && (pid ? cfg.productIds.includes(pid) : false);
  return { enabled, cfg };
}

export async function getJourney(fileId: string, productId: string | null | undefined, d: Deps = defaultDeps): Promise<JourneyView> {
  const { enabled } = await fintreeEnabledFor(productId, d);
  return view(d, fileId, enabled);
}

export async function getConsent(d: Deps = defaultDeps): Promise<{ version: string; text: string }> {
  const env = await d.call('consent-get', {});
  if (!env.success) throw new FintreeError(env.user_message || 'Could not load consent text.', env.code, 502, env);
  const data = dataObj(env);
  return { version: String(data.version ?? ''), text: String(data.text ?? '') };
}

export async function sendOtp(fileId: string, applicantType: ApplicantType, mobile: string, name: string, pan: string, d: Deps = defaultDeps): Promise<{ resend_after_seconds: number }> {
  const m = cleanMobile(mobile);
  if (!/^[6-9]\d{9}$/.test(m)) throw new FintreeError('A valid 10-digit mobile number is required.', 'LOCAL_VALIDATION_ERROR');
  // Upsert the applicant row now so the mobile/name we send OTP to is the one we persist.
  const existing = await applicantRow(d, fileId, applicantType);
  const loan = await loanRow(d, fileId);
  const fields: Record<string, unknown> = {
    applicant_key: `${fileId}|${applicantType}`, file_id: fileId, applicant_type: applicantType,
    name: name.trim(), mobile: m, pan_number: pan.trim().toUpperCase(),
    ...(loan?.lan ? { lan: String(loan.lan) } : {}),
  };
  if (!existing) fields.created_at = d.now().toISOString();
  await d.write(T_APPLICANTS, fields, existing?.id);

  const env = await d.call('otp-send', { mobile: m, applicant_type: applicantType });
  if (!env.success) throw new FintreeError(env.user_message || 'Could not send OTP.', env.code, env.code === 'OTP_RESEND_TOO_SOON' ? 429 : 502, env);
  const meta = env.meta ?? {};
  return { resend_after_seconds: Number(meta.resend_after_seconds ?? env.retry_after_seconds ?? 60) || 60 };
}

export async function verifyOtp(fileId: string, applicantType: ApplicantType, otp: string, d: Deps = defaultDeps): Promise<{ verified: true; consent_version: string }> {
  const app = await applicantRow(d, fileId, applicantType);
  if (!app) throw new FintreeError('Send the OTP first.', 'OTP_NOT_SENT');
  if (!/^\d{4,8}$/.test(String(otp).trim())) throw new FintreeError('Enter the OTP you received.', 'LOCAL_VALIDATION_ERROR');
  const env = await d.call('otp-verify', { mobile: String(app.mobile), applicant_type: applicantType, otp: String(otp).trim(), consent_given: true });
  if (!env.success) {
    const left = env.meta && typeof env.meta.attempts_remaining === 'number' ? ` (${env.meta.attempts_remaining} attempts left)` : '';
    throw new FintreeError((env.user_message || 'OTP verification failed.') + left, env.code, 400, env);
  }
  const consentVersion = String(env.meta?.consent_version ?? '');
  await d.write(T_APPLICANTS, { otp_verified_at: d.now().toISOString(), consent_version: consentVersion }, app.id);
  return { verified: true, consent_version: consentVersion };
}

export type CreateLoanInput = {
  fileId: string;
  clientId: string;
  productId: string;
  borrower: BorrowerInput;
  asset_amount: number;
  gps_charges?: number;
  /** PF % INCLUDING GST, as locked by Seven's BRE band on the CRIF soft pull. */
  processing_fee_percent: number;
};

/**
 * calc-gross-amount → create Fintree_Loans row → loan-create. Idempotent: an existing LAN for the file is returned as-is.
 * The loan amount LOCKS here — the PF the dealer saw on screen is the PF that is sent.
 */
export async function createLoan(input: CreateLoanInput, d: Deps = defaultDeps): Promise<JourneyView> {
  const { enabled, cfg } = await fintreeEnabledFor(input.productId, d);
  if (!enabled) throw new FintreeError('This product is not on the Fintree journey.', 'FINTREE_DISABLED', 409);

  const existing = await loanRow(d, input.fileId);
  if (existing?.lan) return view(d, input.fileId, true);

  const missing = validateBorrower(input.borrower);
  if (missing.length) throw new FintreeError(`Borrower details incomplete: ${missing.join(', ')}`, 'LOCAL_VALIDATION_ERROR');
  const asset = Number(input.asset_amount);
  const pfPct = Number(input.processing_fee_percent);
  if (!Number.isFinite(asset) || asset <= 0) throw new FintreeError('asset_amount must be > 0.', 'LOCAL_VALIDATION_ERROR');
  if (!Number.isFinite(pfPct) || pfPct < 0 || pfPct > 25) throw new FintreeError('processing_fee_percent out of range.', 'LOCAL_VALIDATION_ERROR');

  const borrowerApp = await applicantRow(d, input.fileId, 'BORROWER');
  if (!borrowerApp || !otpStillValid(borrowerApp.otp_verified_at, d.now())) {
    throw new FintreeError('Borrower OTP must be verified within the last 30 minutes.', 'BORROWER_MOBILE_NOT_VERIFIED', 409);
  }
  if (cleanMobile(String(borrowerApp.mobile)) !== cleanMobile(input.borrower.mobile)) {
    throw new FintreeError('Borrower mobile differs from the OTP-verified number.', 'LOCAL_VALIDATION_ERROR', 409);
  }

  // Dealer must exist at Fintree (APPROVED is checked at loan-details, not here).
  await ensureDealer(input.clientId, d);

  const gps = Number.isFinite(Number(input.gps_charges)) ? Number(input.gps_charges) : cfg.defaultGpsCharges;
  const grossEnv = await d.call('calc-gross-amount', { asset_amount: asset, gps_charges: gps, processing_fee_percent: pfPct });
  const gross = grossEnv.success ? parseGrossCalc(grossEnv) : null;
  if (!gross) throw new FintreeError(grossEnv.user_message || 'Could not compute the gross loan amount.', grossEnv.code, 502, grossEnv);

  // Row first → its record id is the idempotency key Fintree sees.
  const now = d.now().toISOString();
  let rowId = existing?.id;
  const baseFields: Record<string, unknown> = {
    file_id: input.fileId,
    seven_client_id: input.clientId,
    applicant_name: `${input.borrower.first_name} ${input.borrower.last_name}`.trim(),
    mobile: cleanMobile(input.borrower.mobile),
    asset_amount: gross.disbursal_amount,
    loan_amount: gross.loan_amount,
    processing_fee: gross.processing_fee,
    gps_charges: gross.gps_charges,
    ...(cfg.defaultTenureMonths ? { loan_tenure: cfg.defaultTenureMonths } : {}),
  };
  if (!rowId) {
    rowId = await d.write(T_LOANS, { ...baseFields, created_at: now });
    if (!rowId) throw new FintreeError('Could not create the loan record.', 'STORE_ERROR', 500);
    await d.write(T_LOANS, { partner_loan_id: rowId }, rowId);
  } else {
    await d.write(T_LOANS, { ...baseFields, partner_loan_id: String(existing?.partner_loan_id || rowId) }, rowId);
  }
  const partnerLoanId = String(existing?.partner_loan_id || rowId);

  const env = await d.call('loan-create', buildLoanCreateInput(input.borrower, partnerLoanId, gross.loan_amount));
  if (!env.success) {
    await d.write(T_LOANS, loanPatchFromError(env), rowId);
    throw new FintreeError(env.user_message || 'Lender could not create the loan.', env.code, 502, env);
  }
  const patch = loanPatchFromCreate(env, d.now());
  await d.write(T_LOANS, patch, rowId);
  await d.write(T_APPLICANTS, { lan: patch.lan, aadhaar_status: patch.aadhaar_status ?? 'INITIATED', kyc_url: patch.kyc_url ?? '' }, borrowerApp.id);

  // Aadhaar link failed at create → request a fresh one straight away.
  if (String(patch.aadhaar_status ?? '').toUpperCase() === 'FAILED') {
    const link = await d.call('aadhaar-link', { lan: patch.lan, applicant_type: 'BORROWER' });
    if (link.success) {
      const ld = dataObj(link);
      await d.write(T_LOANS, { aadhaar_status: String(ld.status ?? 'INITIATED'), kyc_url: String(ld.kyc_url ?? '') }, rowId);
    }
  }
  return view(d, input.fileId, true);
}

/** loan-status — this call MOVES the loan. One bureau-retry when asked. */
export async function pollStatus(fileId: string, d: Deps = defaultDeps): Promise<JourneyView> {
  const row = await loanRow(d, fileId);
  if (!row?.lan || !row.id) throw new FintreeError('No Fintree loan for this file yet.', 'NOT_STARTED', 404);
  const lan = String(row.lan);
  let env = await d.call('loan-status', { lan });
  if (env.success && routeForNextStep(env.next_step) === 'bureau_retry') {
    const retry = await d.call('bureau-retry', { lan });
    defaultLogger.info('fintree.bureau_retry', { lan, code: retry.code, success: retry.success });
    env = await d.call('loan-status', { lan });
  }
  await d.write(T_LOANS, loanPatchFromStatus(env, d.now()), row.id);
  if (!env.success) throw new FintreeError(env.user_message || 'Could not fetch loan status.', env.code, 502, env);
  return view(d, fileId, true);
}

export type LoanDetailsInput = {
  interest_rate: number; loan_tenure: number;
  customer_name_as_per_bank: string; customer_bank_name: string; customer_account_number: string; bank_ifsc_code: string; branch_address?: string;
  selected_product_id: string | number;
  battery_serial_no_1?: string; battery_serial_no_2?: string; chassis_no?: string;
  insurance_cost?: number; insurance_company_provider?: string; insurance_policy_number?: string; policy_issued_date?: string; period_of_insurance?: string;
  cost_of_vehicle?: number; manufacturing_year?: number; downpayment_paid_by_borrower?: number; vehicle_registration_cost?: number;
  sales_invoice_number?: string; sales_invoice_date?: string;
};

export async function saveLoanDetails(fileId: string, clientId: string, input: LoanDetailsInput, d: Deps = defaultDeps): Promise<JourneyView> {
  const row = await loanRow(d, fileId);
  if (!row?.lan || !row.id) throw new FintreeError('No Fintree loan for this file yet.', 'NOT_STARTED', 404);
  const dealer = await dealerRowForClient(d, clientId);
  if (!dealerUsable(dealer)) throw new FintreeError('Your dealership is not yet APPROVED at Fintree. Ops will follow up.', 'DEALER_NOT_APPROVED', 409);
  if (!productBelongsToDealer(dealer!, input.selected_product_id)) throw new FintreeError('Selected product does not belong to this dealer.', 'LOCAL_VALIDATION_ERROR');
  const roi = Number(input.interest_rate), tenure = Number(input.loan_tenure);
  if (!Number.isFinite(roi) || roi <= 0 || roi > 60) throw new FintreeError('interest_rate must be % p.a. reducing, 0–60.', 'LOCAL_VALIDATION_ERROR');
  if (!Number.isInteger(tenure) || tenure < 3 || tenure > 84) throw new FintreeError('loan_tenure must be 3–84 months.', 'LOCAL_VALIDATION_ERROR');
  if (!input.customer_account_number || !input.bank_ifsc_code || !input.customer_name_as_per_bank || !input.customer_bank_name) {
    throw new FintreeError('Borrower bank details are required.', 'LOCAL_VALIDATION_ERROR');
  }

  const env = await d.call('loan-details', {
    lan: String(row.lan),
    interest_rate: roi,
    loan_tenure: tenure,
    processing_fee: Number(row.processing_fee),   // locked at loan-create, INCLUDES GST
    gps_charges: Number(row.gps_charges),
    loan_amount: Number(row.loan_amount),
    customer_name_as_per_bank: input.customer_name_as_per_bank.trim(),
    customer_bank_name: input.customer_bank_name.trim(),
    customer_account_number: String(input.customer_account_number).replace(/\s/g, ''),
    bank_ifsc_code: String(input.bank_ifsc_code).toUpperCase().trim(),
    branch_address: (input.branch_address ?? '').trim(),
    dealer_id: String(dealer!.dealer_id),
    selected_product_id: input.selected_product_id,
    ...pick(input, ['battery_serial_no_1', 'battery_serial_no_2', 'chassis_no', 'insurance_cost', 'insurance_company_provider', 'insurance_policy_number', 'policy_issued_date', 'period_of_insurance', 'cost_of_vehicle', 'manufacturing_year', 'downpayment_paid_by_borrower', 'vehicle_registration_cost', 'sales_invoice_number', 'sales_invoice_date']),
  });
  if (!env.success) {
    await d.write(T_LOANS, loanPatchFromError(env), row.id);
    throw new FintreeError(env.user_message || 'Lender rejected the loan details.', env.code, 502, env);
  }
  await d.write(T_LOANS, { interest_rate: roi, loan_tenure: tenure, next_step: env.next_step ?? 'GUARANTOR_OR_CO_APPLICANT', last_error_code: '', last_user_message: '' }, row.id);
  return view(d, fileId, true);
}

export type ApplicantInput = {
  name: string; dob: string; mobile: string; email?: string; pan_number: string; relationship_with_borrower?: string;
  address_line_1: string; address_line_2?: string; village_city: string; district: string; state: string; pincode: string; driving_licence?: string;
};

/** applicant-add → aadhaar-link. Requires that applicant's OTP verified < 30 min ago. */
export async function addApplicant(fileId: string, typeRaw: string, input: ApplicantInput, d: Deps = defaultDeps): Promise<JourneyView> {
  const type = normalizeApplicantType(typeRaw);
  if (!type || type === 'BORROWER') throw new FintreeError('applicant_type must be GUARANTOR or CO_APPLICANT.', 'LOCAL_VALIDATION_ERROR');
  const row = await loanRow(d, fileId);
  if (!row?.lan || !row.id) throw new FintreeError('No Fintree loan for this file yet.', 'NOT_STARTED', 404);
  const app = await applicantRow(d, fileId, type);
  if (!app || !otpStillValid(app.otp_verified_at, d.now())) throw new FintreeError(`${type} OTP must be verified within the last 30 minutes.`, 'OTP_ALREADY_USED', 409);
  if (type === 'GUARANTOR' && !String(input.relationship_with_borrower ?? '').trim()) throw new FintreeError('relationship_with_borrower is required for a guarantor.', 'LOCAL_VALIDATION_ERROR');
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(String(input.pan_number).toUpperCase())) throw new FintreeError('Applicant PAN is invalid.', 'LOCAL_VALIDATION_ERROR');

  const env = await d.call('applicant-add', {
    lan: String(row.lan), applicant_type: type,
    name: input.name.trim(), dob: input.dob.trim(), mobile: cleanMobile(String(app.mobile)), email: (input.email ?? '').trim(),
    pan_number: input.pan_number.toUpperCase().trim(),
    relationship_with_borrower: (input.relationship_with_borrower ?? '').trim(),
    address_line_1: input.address_line_1.trim(), address_line_2: (input.address_line_2 ?? '').trim(),
    village_city: input.village_city.trim(), district: input.district.trim(), state: input.state.trim(), pincode: input.pincode.trim(),
    driving_licence: (input.driving_licence ?? '').trim(),
  });
  if (!env.success) {
    await d.write(T_LOANS, loanPatchFromError(env), row.id);
    throw new FintreeError(env.user_message || 'Lender could not add the applicant.', env.code, 502, env);
  }
  const patch: Record<string, unknown> = { lan: String(row.lan), name: input.name.trim(), pan_number: input.pan_number.toUpperCase().trim(), saved_to_fintree: true };
  const link = await d.call('aadhaar-link', { lan: String(row.lan), applicant_type: type });
  if (link.success) {
    const ld = dataObj(link);
    patch.aadhaar_status = String(ld.status ?? 'INITIATED');
    patch.kyc_url = String(ld.kyc_url ?? '');
  }
  await d.write(T_APPLICANTS, patch, app.id);
  await d.write(T_LOANS, { next_step: env.next_step ?? `${type}_AADHAAR`, last_error_code: '', last_user_message: '' }, row.id);
  return view(d, fileId, true);
}

export async function refreshApplicantAadhaar(fileId: string, typeRaw: string, d: Deps = defaultDeps): Promise<JourneyView> {
  const type = normalizeApplicantType(typeRaw);
  const row = await loanRow(d, fileId);
  if (!type || !row?.lan) throw new FintreeError('No Fintree loan / applicant.', 'NOT_STARTED', 404);
  const app = await applicantRow(d, fileId, type);
  if (!app) throw new FintreeError('Applicant not found.', 'NOT_STARTED', 404);
  const env = await d.call('aadhaar-status', { lan: String(row.lan), applicant_type: type });
  if (env.success) {
    const ad = dataObj(env);
    await d.write(T_APPLICANTS, { aadhaar_status: String(ad.status ?? app.aadhaar_status ?? ''), ...(ad.kyc_url ? { kyc_url: String(ad.kyc_url) } : {}) }, app.id);
  }
  return view(d, fileId, true);
}

export async function submitLoan(fileId: string, d: Deps = defaultDeps): Promise<JourneyView> {
  const row = await loanRow(d, fileId);
  if (!row?.lan || !row.id) throw new FintreeError('No Fintree loan for this file yet.', 'NOT_STARTED', 404);
  const apps = await applicantRows(d, fileId);
  const hasApplicant = apps.some((a) => a.applicant_type !== 'BORROWER' && (a.saved_to_fintree === true || String(a.saved_to_fintree) === 'true'));
  if (!hasApplicant) throw new FintreeError('Add at least one guarantor or co-applicant before submitting.', 'APPLICANT_REQUIRED', 409);
  const env = await d.call('loan-submit', { lan: String(row.lan) });
  if (!env.success) {
    await d.write(T_LOANS, loanPatchFromError(env), row.id);
    throw new FintreeError(env.user_message || 'Lender could not accept the submission.', env.code, 502, env);
  }
  const d0 = dataObj(env);
  await d.write(T_LOANS, {
    submitted_at: row.submitted_at || d.now().toISOString(),
    next_step: env.next_step ?? 'FINAL_VALIDATION_IN_PROGRESS',
    poll_again: true,
    ...(d0.status != null ? { status: String(d0.status) } : {}),
    ...(d0.stage != null ? { stage: String(d0.stage) } : {}),
    last_error_code: '', last_user_message: '',
  }, row.id);
  return view(d, fileId, true);
}

/* ---------- dealers ---------- */

/** Find or create this Seven dealer (Client) at Fintree. Handles DEALER_ALREADY_EXISTS. */
export async function ensureDealer(clientId: string, d: Deps = defaultDeps, products: FintreeProduct[] = []): Promise<Row> {
  const existing = await dealerRowForClient(d, clientId);
  if (existing?.dealer_id) return existing;

  const kycRows = await d.get(T_CLIENT_KYC, `{Client ID}=${formulaString(clientId)}`, 1);
  const kyc = kycRows[0];
  if (!kyc) throw new FintreeError('Dealer KYC not found for this client.', 'DEALER_KYC_MISSING', 409);

  let rowId = existing?.id;
  if (!rowId) {
    rowId = await d.write(T_DEALERS, { seven_client_id: clientId, created_at: d.now().toISOString() });
    if (!rowId) throw new FintreeError('Could not create the dealer record.', 'STORE_ERROR', 500);
    await d.write(T_DEALERS, { partner_reference_id: rowId }, rowId);
  }
  const partnerRef = String(existing?.partner_reference_id || rowId);
  const { input, missing } = buildDealerCreateInput(kyc, partnerRef, products);
  if (missing.length) throw new FintreeError(`Dealer KYC incomplete for Fintree: ${missing.join(', ')}`, 'DEALER_KYC_INCOMPLETE', 409);

  const env = await d.call('dealer-create', input);
  let dealerId = '', status = '', prods: unknown = products;
  if (env.success) {
    const dd = dataObj(env);
    dealerId = String(dd.dealer_id ?? ''); status = String(dd.status ?? 'ACTIVE'); prods = dd.products ?? products;
  } else if (env.code === 'DEALER_ALREADY_EXISTS' && env.meta?.existing_dealer_id) {
    dealerId = String(env.meta.existing_dealer_id); status = String(env.meta.existing_status ?? '');
  } else {
    throw new FintreeError(env.user_message || 'Lender could not register the dealer.', env.code, 502, env);
  }
  const fields: Record<string, unknown> = {
    dealer_id: dealerId, status,
    business_name: input.business_name, trade_name: input.trade_name, gst_number: input.gst_number,
    pan_number: input.pan_number, owner_mobile: input.owner_mobile,
    products: JSON.stringify(parseProducts(prods)), last_synced: d.now().toISOString(),
  };
  await d.write(T_DEALERS, fields, rowId);
  return { id: rowId, ...fields, seven_client_id: clientId };
}

export async function getDealerForClient(clientId: string, d: Deps = defaultDeps): Promise<{ dealer_id: string | null; status: string | null; usable: boolean; products: FintreeProduct[] }> {
  const row = await dealerRowForClient(d, clientId);
  return { dealer_id: row?.dealer_id ? String(row.dealer_id) : null, status: row?.status ? String(row.status) : null, usable: dealerUsable(row), products: parseProducts(row?.products) };
}

/** Twice-daily: dealer-list → update status/products on every mirrored dealer. */
export async function syncDealers(d: Deps = defaultDeps): Promise<{ updated: number; total: number }> {
  const env = await d.call('dealer-list', {});
  if (!env.success || !Array.isArray(env.data)) return { updated: 0, total: 0 };
  const rows = (await d.get(T_DEALERS, "{dealer_id}!=''", 200)) as Row[];
  const byId = new Map(rows.map((r) => [String(r.dealer_id), r]));
  let updated = 0;
  for (const dealer of env.data as Record<string, unknown>[]) {
    const row = byId.get(String(dealer.dealer_id ?? ''));
    if (!row?.id) continue;
    await d.write(T_DEALERS, {
      status: String(dealer.status ?? row.status ?? ''),
      ...(dealer.products != null ? { products: JSON.stringify(parseProducts(dealer.products)) } : {}),
      last_synced: d.now().toISOString(),
    }, row.id);
    updated++;
  }
  return { updated, total: env.data.length };
}

/* ---------- lender visibility at login ---------- */

export type LenderVisibility = {
  /** False when Fintree is not armed (no product ids) — nothing to show, fully backward compatible. */
  applicable: boolean;
  visible_to_all: boolean;
  /** `name` is for KAM/ops; dealers see `display` only (the app never shows a lender's name to a dealer). */
  lenders: Array<{ name: string; display: string; status: string | null; visible: boolean; reason: string | null }>;
  kam_contacted_at: string | null;
  checked_at: string;
};

const DEALER_RECHECK_MS = 6 * 3_600_000;

/**
 * Called once per login by the dealer app. Reads (never creates) the dealer's standing at Fintree:
 *   1. mirrored row with a dealer_id → refresh via dealer-get if older than 6h
 *   2. no row → look the dealer up in dealer-list by GST (manually onboarded dealers) and mirror it
 *   3. still nothing → not visible, reason not_registered (KAM registers them)
 */
export async function checkDealerVisibility(clientId: string, d: Deps = defaultDeps): Promise<LenderVisibility> {
  const cfg = await d.config();
  const now = d.now();
  const base: LenderVisibility = { applicable: false, visible_to_all: true, lenders: [], kam_contacted_at: null, checked_at: now.toISOString() };
  if (!cfg.toolsUrl || cfg.productIds.length === 0) return base;

  let row = await dealerRowForClient(d, clientId);
  const fresh = row?.last_synced && now.getTime() - Date.parse(String(row.last_synced)) < DEALER_RECHECK_MS;

  if (row?.dealer_id && !fresh) {
    const env = await d.call('dealer-get', { dealer_id: String(row.dealer_id) });
    if (env.success) {
      const dd = dataObj(env);
      await d.write(T_DEALERS, {
        status: String(dd.status ?? row.status ?? ''),
        ...(dd.products != null ? { products: JSON.stringify(parseProducts(dd.products)) } : {}),
        last_synced: now.toISOString(),
      }, row.id!);
      row = await dealerRowForClient(d, clientId);
    }
  } else if (!row?.dealer_id) {
    const kyc = (await d.get(T_CLIENT_KYC, `{Client ID}=${formulaString(clientId)}`, 1))[0];
    const gst = String(kyc?.['GST Number'] ?? '').replace(/\s/g, '').toUpperCase();
    if (gst) {
      const env = await d.call('dealer-list', {});
      const match = env.success && Array.isArray(env.data)
        ? (env.data as Record<string, unknown>[]).find((x) => String(x.gst_number ?? '').replace(/\s/g, '').toUpperCase() === gst)
        : undefined;
      if (match) {
        const fields: Record<string, unknown> = {
          seven_client_id: clientId, dealer_id: String(match.dealer_id ?? ''), status: String(match.status ?? ''),
          business_name: String(match.business_name ?? kyc?.['Dealer Name'] ?? ''), gst_number: gst,
          products: JSON.stringify(parseProducts(match.products)), last_synced: now.toISOString(),
        };
        if (row?.id) await d.write(T_DEALERS, fields, row.id);
        else { const id = await d.write(T_DEALERS, { ...fields, created_at: now.toISOString() }); if (id) await d.write(T_DEALERS, { partner_reference_id: id }, id); }
        row = await dealerRowForClient(d, clientId);
      }
    }
  }

  const status = row?.status ? String(row.status) : null;
  const visible = dealerUsable(row);
  const reason = !row?.dealer_id ? 'not_registered' : visible ? null : 'pending_approval';
  return {
    applicable: true,
    visible_to_all: visible,
    lenders: [{ name: 'Fintree', display: 'Lending partner', status, visible, reason }],
    kam_contacted_at: row?.kam_contacted_at ? String(row.kam_contacted_at) : null,
    checked_at: now.toISOString(),
  };
}

export type ContactKamDeps = {
  /** queryService.createQuery(fileId, clientId, actor, actorRole, message, targetRole, type) */
  createQuery: (fileId: string, clientId: string, actor: string, message: string) => Promise<string>;
  /** Latest file of this dealer so the query shows on the KAM's pending list; '' when none. */
  latestFileId: (clientId: string) => Promise<string>;
};

/** One click for the dealer: raises a query to their KAM about lender visibility. Rate-limited to one per 24h. */
export async function contactKamAboutVisibility(clientId: string, actorEmail: string, note: string, k: ContactKamDeps, d: Deps = defaultDeps): Promise<{ sent: boolean; kam_contacted_at: string; already_sent: boolean }> {
  const now = d.now();
  const row = await dealerRowForClient(d, clientId);
  const last = Date.parse(String(row?.kam_contacted_at ?? ''));
  if (Number.isFinite(last) && now.getTime() - last < 24 * 3_600_000) {
    return { sent: false, kam_contacted_at: new Date(last).toISOString(), already_sent: true };
  }
  const vis = await checkDealerVisibility(clientId, d);
  const lenderLine = vis.lenders.map((l) => `${l.name}: ${l.status ?? 'not registered'}${l.reason ? ` (${l.reason.replace('_', ' ')})` : ''}`).join('; ');
  const message = `Dealer visibility request — ${clientId} is not visible to all lenders. ${lenderLine}.${note.trim() ? ` Dealer note: ${note.trim()}` : ''} Please complete lender onboarding.`;
  const fileId = await k.latestFileId(clientId);
  await k.createQuery(fileId || `DEALER-${clientId}`, clientId, actorEmail, message);

  const stamp = now.toISOString();
  if (row?.id) await d.write(T_DEALERS, { kam_contacted_at: stamp }, row.id);
  else { const id = await d.write(T_DEALERS, { seven_client_id: clientId, kam_contacted_at: stamp, created_at: stamp }); if (id) await d.write(T_DEALERS, { partner_reference_id: id }, id); }
  defaultLogger.info('fintree.contact_kam', { clientId, fileId: fileId || null });
  return { sent: true, kam_contacted_at: stamp, already_sent: false };
}

/* ---------- 15-minute sweep ---------- */

export async function sweepLoans(d: Deps = defaultDeps): Promise<{ polled: number; still_polling: number }> {
  const cfg = await d.config();
  const now = d.now();
  const rows = (await d.get(T_LOANS, "{lan}!=''", 500)) as Row[];
  const due = rows.filter(
    (r) => shouldSweep(r, cfg.pollNextSteps, now) || awaitingDecision(r, cfg.approvedStatuses, cfg.rejectedStatuses, now)
  );
  let polled = 0, still = 0;
  for (let i = 0; i < due.length; i += 50) {
    const chunk = due.slice(i, i + 50);
    const env = await d.call('loan-status-batch', { lans: chunk.map((r) => String(r.lan)) });
    if (!env.success || !Array.isArray(env.results)) continue;
    for (const res of env.results) {
      const row = chunk.find((r) => String(r.lan) === String(res.lan));
      if (!row?.id) continue;
      await d.write(T_LOANS, loanPatchFromStatus(res, now), row.id);
      polled++;
      if (res.poll_again) still++;
      if (res.success && routeForNextStep(res.next_step) === 'unknown' && res.next_step) {
        defaultLogger.warn('fintree.unseen_next_step', { lan: res.lan, next_step: res.next_step, status: res.summary?.status, stage: res.summary?.stage });
      }
    }
  }
  return { polled, still_polling: still };
}

function pick<T extends object>(o: T, keys: (keyof T)[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') out[k] = o[k];
  return out;
}

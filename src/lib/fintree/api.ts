/** Thin typed client over the backend `/api/fintree/*` routes. The browser never calls Fintree. */

import { apiService } from '../../services/api';
import type { FintreeDealer, FintreeJourney } from './types';
import type { FintreeApplicantPayload, FintreeBorrowerPayload, LoanDetailsPrefill } from './mapping';

export class FintreeApiError extends Error {
  constructor(message: string, public code: string, public retryAfterSeconds: number | null = null) { super(message); }
}

type Ctx = { file_id: string; client_id: string; product_id: string };

function unwrap<T>(res: { success: boolean; data?: T; error?: string; code?: string }): T {
  if (!res.success || !res.data) {
    const data = (res.data ?? {}) as Record<string, unknown>;
    throw new FintreeApiError(res.error || 'Lender request failed.', res.code || String(data.code ?? 'UNKNOWN'), typeof data.retry_after_seconds === 'number' ? data.retry_after_seconds : null);
  }
  return res.data;
}

export async function fintreeEnabled(productId: string): Promise<{ enabled: boolean; default_tenure_months: number | null; default_gps_charges: number }> {
  try {
    const d = unwrap(await apiService.fintreeGet<{ enabled: boolean; default_tenure_months: number | null; default_gps_charges: number }>('/enabled', { product_id: productId }));
    return { enabled: d.enabled === true, default_tenure_months: d.default_tenure_months ?? null, default_gps_charges: Number(d.default_gps_charges) || 0 };
  } catch {
    return { enabled: false, default_tenure_months: null, default_gps_charges: 0 };
  }
}

export async function fintreeConsent(): Promise<{ version: string; text: string }> {
  return unwrap(await apiService.fintreeGet<{ consent: { version: string; text: string } }>('/consent')).consent;
}

export async function fintreeDealer(clientId: string): Promise<FintreeDealer> {
  return unwrap(await apiService.fintreeGet<{ dealer: FintreeDealer }>('/dealer', { client_id: clientId })).dealer;
}

export async function fintreeJourney(ctx: Ctx): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreeGet<{ journey: FintreeJourney }>('/journey', ctx)).journey;
}

export async function fintreeOtpSend(ctx: Ctx, applicantType: string, mobile: string, name: string, pan: string): Promise<{ resend_after_seconds: number }> {
  return unwrap(await apiService.fintreePost<{ otp: { resend_after_seconds: number } }>('/otp/send', { ...ctx, applicant_type: applicantType, mobile, name, pan_number: pan })).otp;
}

export async function fintreeOtpVerify(ctx: Ctx, applicantType: string, otp: string): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/otp/verify', { ...ctx, applicant_type: applicantType, otp })).journey;
}

export async function fintreeLoanCreate(ctx: Ctx, borrower: FintreeBorrowerPayload, assetAmount: number, pfPercent: number, gpsCharges?: number): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/loan/create', { ...ctx, borrower, asset_amount: assetAmount, processing_fee_percent: pfPercent, ...(gpsCharges != null ? { gps_charges: gpsCharges } : {}) })).journey;
}

export async function fintreeLoanStatus(ctx: Ctx): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/loan/status', ctx)).journey;
}

export async function fintreeAadhaarResend(ctx: Ctx): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/loan/aadhaar-link', ctx)).journey;
}

export async function fintreeLoanDetails(ctx: Ctx, details: LoanDetailsPrefill & { interest_rate: number; loan_tenure: number; selected_product_id: string | number }): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/loan/details', { ...ctx, details })).journey;
}

export async function fintreeApplicantAdd(ctx: Ctx, applicantType: string, applicant: FintreeApplicantPayload): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/applicant/add', { ...ctx, applicant_type: applicantType, applicant })).journey;
}

export async function fintreeApplicantAadhaar(ctx: Ctx, applicantType: string): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/applicant/aadhaar', { ...ctx, applicant_type: applicantType })).journey;
}

export async function fintreeSubmit(ctx: Ctx): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/loan/submit', ctx)).journey;
}

export async function fintreeOverrideDecision(ctx: Ctx, decision: 'approved' | 'rejected' | ''): Promise<FintreeJourney> {
  return unwrap(await apiService.fintreePost<{ journey: FintreeJourney }>('/decision/override', { ...ctx, decision })).journey;
}

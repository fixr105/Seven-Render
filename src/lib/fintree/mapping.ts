/**
 * Pure mapping between the wizard's form data and the Fintree journey.
 * No I/O. Everything the dealer already typed is reused; the journey asks only for what is missing.
 */

import type { FintreeJourney } from './types';

const s = (fd: Record<string, unknown>, k: string): string => {
  const v = fd[k];
  return v == null ? '' : String(v).trim();
};
const n = (fd: Record<string, unknown>, k: string): number => {
  const v = fd[k];
  const x = typeof v === 'number' ? v : Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(x) ? x : 0;
};

export type FintreeBorrowerPayload = {
  first_name: string; last_name: string; gender: string; dob: string; father_name: string;
  mobile: string; email?: string; pan_number: string; driving_license?: string;
  address_line_1: string; address_line_2?: string; village_city: string; district: string; state: string; pincode: string;
};

function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '.' };
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] };
}

/** Borrower for loan-create, from the wizard's own keys (CRIF autofill already populated most). */
export function borrowerFromForm(fd: Record<string, unknown>): FintreeBorrowerPayload {
  let first = s(fd, 'borrower.firstName');
  let last = s(fd, 'borrower.lastName');
  if (!first) {
    const sp = splitName(s(fd, 'borrower.customerName') || s(fd, '_meta.panLookup.fullName'));
    first = sp.first; last = last || sp.last;
  }
  if (first && !last) last = '.';
  return {
    first_name: first,
    last_name: last,
    gender: s(fd, 'borrower.gender'),
    dob: s(fd, 'borrower.dob'),
    father_name: s(fd, 'borrower.fatherName'),
    mobile: s(fd, 'borrower.mobile') || s(fd, '_meta.panLookup.mobileNumber'),
    email: s(fd, 'borrower.email') || s(fd, '_meta.panLookup.borrowerEmail') || undefined,
    pan_number: (s(fd, 'borrower.pan') || s(fd, '_meta.panLookup.panNumber')).toUpperCase(),
    driving_license: s(fd, 'borrower.drivingLicense') || undefined,
    address_line_1: s(fd, 'borrower.address.line1'),
    address_line_2: s(fd, 'borrower.address.line2') || undefined,
    village_city: s(fd, 'borrower.address.village'),
    district: s(fd, 'borrower.address.district'),
    state: s(fd, 'borrower.address.state'),
    pincode: s(fd, 'borrower.address.pincode'),
  };
}

/** Which fields loan-create still needs — shown to the dealer as a short list, never a crash. */
export function missingBorrowerFields(b: FintreeBorrowerPayload): string[] {
  const labels: Array<[keyof FintreeBorrowerPayload, string]> = [
    ['first_name', 'First name'], ['gender', 'Gender'], ['dob', 'Date of birth'], ['father_name', 'Father name'],
    ['mobile', 'Mobile'], ['pan_number', 'PAN'], ['address_line_1', 'Address line 1'], ['village_city', 'Village / city'],
    ['district', 'District'], ['state', 'State'], ['pincode', 'Pincode'],
  ];
  return labels.filter(([k]) => !String(b[k] ?? '').trim()).map(([, l]) => l);
}

export type SupportPersonType = 'GUARANTOR' | 'CO_APPLICANT';

export type FintreeApplicantPayload = {
  name: string; dob: string; mobile: string; email?: string; pan_number: string; relationship_with_borrower?: string;
  address_line_1: string; address_line_2?: string; village_city: string; district: string; state: string; pincode: string; driving_licence?: string;
};

/** Guarantor / co-applicant from the wizard's support-person section. Address falls back to the borrower's. */
export function supportPersonFromForm(fd: Record<string, unknown>): { type: SupportPersonType; applicant: FintreeApplicantPayload } | null {
  const t = s(fd, '_meta.supportPersonType');
  if (t !== 'guarantor' && t !== 'co_applicant') return null;
  const p = t === 'guarantor' ? 'guarantor' : 'coApplicant';
  const b = borrowerFromForm(fd);
  const applicant: FintreeApplicantPayload = {
    name: s(fd, `${p}.name`) || s(fd, '_meta.supportPanLookup.fullName'),
    dob: s(fd, `${p}.dob`),
    mobile: s(fd, `${p}.mobile`) || s(fd, '_meta.supportPanLookup.mobileNumber'),
    email: s(fd, `${p}.email`) || s(fd, '_meta.supportPanLookup.email') || undefined,
    pan_number: (s(fd, `${p}.pan`) || s(fd, '_meta.supportPanLookup.panNumber')).toUpperCase(),
    relationship_with_borrower: s(fd, `${p}.relationship`) || undefined,
    address_line_1: s(fd, `${p}.address.line1`) || b.address_line_1,
    address_line_2: s(fd, `${p}.address.line2`) || b.address_line_2,
    village_city: s(fd, `${p}.address.village`) || b.village_city,
    district: s(fd, `${p}.address.district`) || b.district,
    state: s(fd, `${p}.address.state`) || b.state,
    pincode: s(fd, `${p}.address.pincode`) || b.pincode,
    driving_licence: s(fd, `${p}.drivingLicense`) || undefined,
  };
  if (!applicant.name || !applicant.mobile || !applicant.pan_number) return null;
  return { type: t === 'guarantor' ? 'GUARANTOR' : 'CO_APPLICANT', applicant };
}

/** Prefill for the loan-details step (step 6). The dealer only types what is blank. */
export type LoanDetailsPrefill = {
  customer_name_as_per_bank: string; customer_bank_name: string; customer_account_number: string; bank_ifsc_code: string; branch_address: string;
  cost_of_vehicle: number; manufacturing_year: number; downpayment_paid_by_borrower: number; vehicle_registration_cost: number;
  sales_invoice_number: string; sales_invoice_date: string;
  insurance_cost: number; insurance_company_provider: string; insurance_policy_number: string; policy_issued_date: string; period_of_insurance: string;
  chassis_no: string; battery_serial_no_1: string; battery_serial_no_2: string;
};

export function loanDetailsPrefillFromForm(fd: Record<string, unknown>): LoanDetailsPrefill {
  const months = n(fd, 'insurance.periodMonths');
  return {
    customer_name_as_per_bank: s(fd, 'enach.accountHolderName') || s(fd, 'borrower.customerName'),
    customer_bank_name: s(fd, 'enach.bankName'),
    customer_account_number: s(fd, 'enach.accountNumber'),
    bank_ifsc_code: s(fd, 'enach.ifscCode').toUpperCase(),
    branch_address: s(fd, 'enach.branchAddress'),
    cost_of_vehicle: n(fd, 'vehicle.cost') || n(fd, 'loan.vehiclePrice'),
    manufacturing_year: n(fd, 'vehicle.manufacturingYear'),
    downpayment_paid_by_borrower: n(fd, 'vehicle.downpayment') || n(fd, 'loan.calculator.customerPayment'),
    vehicle_registration_cost: n(fd, 'vehicle.registrationCost') || n(fd, 'loan.registration'),
    sales_invoice_number: s(fd, 'vehicle.invoiceNumber'),
    sales_invoice_date: s(fd, 'vehicle.invoiceDate'),
    insurance_cost: n(fd, 'insurance.cost') || n(fd, 'loan.insurance'),
    insurance_company_provider: s(fd, 'insurance.provider'),
    insurance_policy_number: s(fd, 'insurance.policyNumber'),
    policy_issued_date: s(fd, 'insurance.issuedDate'),
    period_of_insurance: months ? `${months} Months` : s(fd, 'insurance.period'),
    chassis_no: s(fd, 'vehicle.chassisNumber'),
    battery_serial_no_1: s(fd, 'vehicle.batterySerial1'),
    battery_serial_no_2: s(fd, 'vehicle.batterySerial2'),
  };
}

/** Write what the dealer typed at step 6 back into the form so eNACH + docs never ask again. */
export function formPatchFromLoanDetails(d: LoanDetailsPrefill & { interest_rate: number; loan_tenure: number }): Record<string, string> {
  return {
    'enach.accountHolderName': d.customer_name_as_per_bank,
    'enach.bankName': d.customer_bank_name,
    'enach.accountNumber': d.customer_account_number,
    'enach.ifscCode': d.bank_ifsc_code,
    'enach.branchAddress': d.branch_address,
    'vehicle.cost': String(d.cost_of_vehicle || ''),
    'vehicle.manufacturingYear': String(d.manufacturing_year || ''),
    'vehicle.downpayment': String(d.downpayment_paid_by_borrower || ''),
    'vehicle.registrationCost': String(d.vehicle_registration_cost || ''),
    'vehicle.invoiceNumber': d.sales_invoice_number,
    'vehicle.invoiceDate': d.sales_invoice_date,
    'vehicle.chassisNumber': d.chassis_no,
    'vehicle.batterySerial1': d.battery_serial_no_1,
    'vehicle.batterySerial2': d.battery_serial_no_2,
    'insurance.cost': String(d.insurance_cost || ''),
    'insurance.provider': d.insurance_company_provider,
    'insurance.policyNumber': d.insurance_policy_number,
    'insurance.issuedDate': d.policy_issued_date,
    'insurance.period': d.period_of_insurance,
    'loan.interestRate': String(d.interest_rate),
    'loan.tenureMonths': String(d.loan_tenure),
  };
}

/** `_meta.fintree.*` — the mirror of Fintree's stage on Seven's own file (lists, dashboards, resume). */
export function fintreeMetaPatch(j: FintreeJourney): Record<string, string> {
  return {
    '_meta.fintree.started': 'true',
    '_meta.fintree.lan': j.lan ?? '',
    '_meta.fintree.route': j.route,
    '_meta.fintree.next_step': j.next_step ?? '',
    '_meta.fintree.status': j.status ?? '',
    '_meta.fintree.stage': j.stage ?? '',
    '_meta.fintree.bureau_status': j.bureau_status ?? '',
    '_meta.fintree.decision': j.decision,
    '_meta.fintree.loan_amount': j.amounts.loan_amount != null ? String(j.amounts.loan_amount) : '',
    '_meta.fintree.processing_fee': j.amounts.processing_fee != null ? String(j.amounts.processing_fee) : '',
    '_meta.fintree.submitted_at': j.submitted_at ?? '',
    '_meta.fintree.updated_at': new Date().toISOString(),
  };
}

/** The file is on the Fintree journey and not yet approved → resume lands on the Fintree step. */
export function isFintreePending(fd: Record<string, unknown>): boolean {
  return s(fd, '_meta.fintree.started') === 'true' && s(fd, '_meta.fintree.decision') !== 'approved';
}

export function isFintreeRejected(fd: Record<string, unknown>): boolean {
  return s(fd, '_meta.fintree.decision') === 'rejected';
}

/**
 * Seven's model: loan.amount (gross) = asset to dealer + PF + GPS. Fintree wants the pieces:
 * asset_amount (= disbursal to dealer) and gps_charges from the file; it recomputes the gross itself.
 */
export function assetAndGpsFromForm(offer: { amount: number; pf: number }, fd: Record<string, unknown>): { asset_amount: number; gps_charges: number } {
  const gps = n(fd, 'loan.gpsCharges');
  const fromFile = n(fd, 'loan.disbursalAmount');
  const derived = Math.max(0, Math.round(offer.amount - offer.pf - gps));
  // Prefer the frozen calculator value when it agrees with the accepted offer (±1 for rounding); else derive.
  const asset = fromFile > 0 && Math.abs(fromFile - derived) <= 1 ? fromFile : derived;
  return { asset_amount: asset, gps_charges: gps };
}

/** Processing fee the dealer sees on the offer is a % incl. GST; Fintree wants the % too. */
export function pfPercentFromOffer(offer: { pf: number; amount: number }, fd: Record<string, unknown>): number {
  const fromForm = n(fd, 'loan.processingFeePct') || n(fd, 'loan.processingFeePercent');
  if (fromForm > 0 && fromForm <= 25) return fromForm;
  if (offer.amount > 0 && offer.pf >= 0) return Math.round((offer.pf / offer.amount) * 10000) / 100;
  return 0;
}

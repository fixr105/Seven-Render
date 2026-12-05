import { describe, it, expect } from 'vitest';
import {
  assetAndGpsFromForm, borrowerFromForm, fintreeMetaPatch, formPatchFromLoanDetails, isFintreePending, isFintreeRejected,
  loanDetailsPrefillFromForm, missingBorrowerFields, pfPercentFromOffer, supportPersonFromForm,
} from '../mapping';
import { enginePhaseForResume, flaggedResumePhase } from '../../postSubmitEngine/resolveResumePhase';
import type { FintreeJourney } from '../types';

const fd: Record<string, unknown> = {
  'borrower.customerName': 'Asha Devi Rao', 'borrower.gender': 'Female', 'borrower.dob': '1990-05-17', 'borrower.fatherName': 'Ravi',
  'borrower.mobile': '9876543210', 'borrower.pan': 'abcde1234f', 'borrower.email': 'a@x.com', 'borrower.drivingLicense': 'MH14 2011',
  'borrower.address.line1': '12 MG Rd', 'borrower.address.village': 'Pune', 'borrower.address.district': 'Pune', 'borrower.address.state': 'MH', 'borrower.address.pincode': '411001',
  '_meta.supportPersonType': 'co_applicant', 'coApplicant.name': 'Ravi Rao', 'coApplicant.dob': '1960-01-01', 'coApplicant.mobile': '9876543211', 'coApplicant.pan': 'fghij5678k', 'coApplicant.relationship': 'Father',
  'vehicle.cost': '1,80,000', 'vehicle.manufacturingYear': '2026', 'vehicle.downpayment': '30000', 'vehicle.invoiceNumber': 'INV1', 'vehicle.invoiceDate': '2026-12-01', 'vehicle.chassisNumber': 'CHS1',
  'insurance.cost': '5000', 'insurance.provider': 'Demo', 'insurance.periodMonths': '12',
  'enach.accountHolderName': 'Asha Rao', 'enach.bankName': 'HDFC', 'enach.accountNumber': '1234', 'enach.ifscCode': 'hdfc0001234',
  'loan.amount': '150000', 'loan.processingFee': '4500', 'loan.processingFeePct': '3',
};

describe('borrower → loan-create', () => {
  it('reuses the CRIF-autofilled wizard keys; splits name; uppercases PAN', () => {
    const b = borrowerFromForm(fd);
    expect(b.first_name).toBe('Asha Devi'); expect(b.last_name).toBe('Rao'); expect(b.pan_number).toBe('ABCDE1234F'); expect(b.pincode).toBe('411001');
    expect(missingBorrowerFields(b)).toEqual([]);
  });
  it('lists what is missing in dealer words', () => {
    expect(missingBorrowerFields(borrowerFromForm({ 'borrower.customerName': 'X' }))).toContain('Pincode');
  });
  it('single-word name gets a "." last name (Fintree requires both)', () => {
    expect(borrowerFromForm({ 'borrower.customerName': 'Asha' }).last_name).toBe('.');
  });
});

describe('support person', () => {
  it('builds the co-applicant from the wizard, address falls back to borrower', () => {
    const s = supportPersonFromForm(fd)!;
    expect(s.type).toBe('CO_APPLICANT'); expect(s.applicant.pan_number).toBe('FGHIJ5678K'); expect(s.applicant.pincode).toBe('411001'); expect(s.applicant.relationship_with_borrower).toBe('Father');
  });
  it('none when the file has no support person', () => {
    expect(supportPersonFromForm({ ...fd, '_meta.supportPersonType': '' })).toBeNull();
  });
});

describe('loan-details prefill (step 6)', () => {
  it('prefills bank + vehicle + insurance from existing keys', () => {
    const p = loanDetailsPrefillFromForm(fd);
    expect(p.customer_bank_name).toBe('HDFC'); expect(p.bank_ifsc_code).toBe('HDFC0001234'); expect(p.cost_of_vehicle).toBe(180000); expect(p.period_of_insurance).toBe('12 Months'); expect(p.chassis_no).toBe('CHS1');
  });
  it('writes step-6 answers back so eNACH never asks again', () => {
    const patch = formPatchFromLoanDetails({ ...loanDetailsPrefillFromForm(fd), interest_rate: 28, loan_tenure: 24 });
    expect(patch['enach.accountNumber']).toBe('1234'); expect(patch['loan.interestRate']).toBe('28'); expect(patch['loan.tenureMonths']).toBe('24');
  });
});

describe('asset + GPS for Fintree', () => {
  it('asset = gross − PF − GPS, GPS from the file; frozen disbursal used when it agrees', () => {
    expect(assetAndGpsFromForm({ amount: 162600, pf: 10500 }, { 'loan.gpsCharges': '2100', 'loan.disbursalAmount': '150000' })).toEqual({ asset_amount: 150000, gps_charges: 2100 });
    expect(assetAndGpsFromForm({ amount: 162600, pf: 10500 }, { 'loan.gpsCharges': '2100', 'loan.disbursalAmount': '999' })).toEqual({ asset_amount: 150000, gps_charges: 2100 });
    expect(assetAndGpsFromForm({ amount: 100000, pf: 7000 }, {})).toEqual({ asset_amount: 93000, gps_charges: 0 });
  });
});

describe('PF % to lock', () => {
  it('prefers the band % on the file, else derives from the offer', () => {
    expect(pfPercentFromOffer({ pf: 4500, amount: 150000 }, fd)).toBe(3);
    expect(pfPercentFromOffer({ pf: 10500, amount: 150000 }, {})).toBe(7);
  });
});

const journey = (over: Partial<FintreeJourney>): FintreeJourney => ({
  enabled: true, decision: 'pending', decision_override: null, file_id: 'F1', lan: 'SFL1', route: 'aadhaar_pending', next_step: 'BORROWER_AADHAAR',
  status: 'Login', stage: 'Login', aadhaar_status: 'INITIATED', kyc_url: null, bureau_status: null, bureau_score: null, can_continue: null, booking: null,
  amounts: { asset_amount: 150000, loan_amount: 156186, processing_fee: 4686, gps_charges: 1500, interest_rate: null, loan_tenure: null },
  poll_again: true, last_error_code: null, last_user_message: null, submitted_at: null, last_polled: null, ops_note: null, applicants: [], ...over,
});

describe('resume: the file stays on the lender step until Fintree approves', () => {
  it('pending → fintree phase even when eNACH account exists', () => {
    const f = { ...fd, ...fintreeMetaPatch(journey({})), '_meta.postSubmit.flags.rankStarted': 'true' };
    expect(isFintreePending(f)).toBe(true);
    expect(flaggedResumePhase(f)).toBe('fintree');
    expect(enginePhaseForResume(f)).toBe('fintree');
  });
  it('approved → normal post-offer resume (eNACH / docs)', () => {
    const f = { ...fd, ...fintreeMetaPatch(journey({ decision: 'approved' })) };
    expect(isFintreePending(f)).toBe(false);
    expect(['enach', 'doc_fill', 'documents']).toContain(enginePhaseForResume(f));
  });
  it('rejected → rejected', () => {
    const f = { ...fd, ...fintreeMetaPatch(journey({ decision: 'rejected' })) };
    expect(isFintreeRejected(f)).toBe(true);
    expect(enginePhaseForResume(f)).toBe('rejected');
  });
  it('files never on Fintree are untouched', () => {
    expect(isFintreePending(fd)).toBe(false);
  });
  it('meta mirror carries LAN, stage, decision, locked amounts', () => {
    const m = fintreeMetaPatch(journey({ submitted_at: '2026-12-05T00:00:00Z' }));
    expect(m['_meta.fintree.lan']).toBe('SFL1'); expect(m['_meta.fintree.loan_amount']).toBe('156186'); expect(m['_meta.fintree.decision']).toBe('pending'); expect(m['_meta.fintree.submitted_at']).toBe('2026-12-05T00:00:00Z');
  });
});

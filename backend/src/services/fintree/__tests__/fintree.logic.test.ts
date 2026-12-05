import { describe, it, expect } from '@jest/globals';
import {
  buildDealerCreateInput, buildLoanCreateInput, dealerUsable, journeyView, loanPatchFromCreate, loanPatchFromStatus,
  maskInput, needsOpsAttention, normalizeApplicantType, otpStillValid, parseEnvelope, parseGrossCalc, parseProducts,
  productBelongsToDealer, routeForNextStep, shouldSweep, splitName, validateBorrower,
} from '../fintree.logic.js';

const NOW = new Date('2026-12-05T12:00:00Z');

describe('envelope', () => {
  it('branches on success, never on status', () => {
    const e = parseEnvelope({ success: false, code: 'INVALID_OTP', user_message: 'Wrong OTP', http_status: 200 }, 'otp-verify');
    expect(e.success).toBe(false); expect(e.code).toBe('INVALID_OTP'); expect(e.user_message).toBe('Wrong OTP');
  });
  it('non-JSON → UPSTREAM_NON_JSON', () => {
    expect(parseEnvelope('<html>', 'loan-status').code).toBe('UPSTREAM_NON_JSON');
  });
});

describe('next_step routing', () => {
  it('maps every documented value and never throws on an unseen one', () => {
    expect(routeForNextStep('BORROWER_AADHAAR')).toBe('aadhaar_pending');
    expect(routeForNextStep('BUREAU_RETRY')).toBe('bureau_retry');
    expect(routeForNextStep('BUREAU_REJECTED')).toBe('bureau_rejected');
    expect(routeForNextStep('LOAN_DETAILS')).toBe('loan_details');
    expect(routeForNextStep('GUARANTOR_OR_CO_APPLICANT')).toBe('applicants');
    expect(routeForNextStep('CO_APPLICANT_AADHAAR')).toBe('applicant_aadhaar');
    expect(routeForNextStep('FINAL_SUBMISSION')).toBe('ready_to_submit');
    expect(routeForNextStep('FINAL_VALIDATION_IN_PROGRESS')).toBe('final_validation');
    expect(routeForNextStep('SOMETHING_NEW_FROM_FINTREE')).toBe('unknown');
    expect(routeForNextStep(null)).toBe('unknown');
  });
});

describe('status persistence keeps raw values', () => {
  it('stores status/stage/next_step raw and bureau score', () => {
    const p = loanPatchFromStatus(parseEnvelope({ success: true, code: 'OK', next_step: 'LOAN_DETAILS', poll_again: false,
      summary: { status: 'Weird New Status', stage: 'Login', aadhaar_status: 'VERIFIED', bureau_status: 'BUREAU APPROVED', bureau_score: 750, booking: { loan_details_saved: false } } }, 'loan-status'), NOW);
    expect(p.status).toBe('Weird New Status'); expect(p.next_step).toBe('LOAN_DETAILS'); expect(p.bureau_score).toBe(750); expect(p.poll_again).toBe(false);
    expect(JSON.parse(String(p.booking)).loan_details_saved).toBe(false);
    expect(p.last_error_code).toBe('');
  });
  it('create patch pulls lan + kyc_url', () => {
    const p = loanPatchFromCreate(parseEnvelope({ success: true, code: 'OK', lan: 'SFL11000', next_step: 'BORROWER_AADHAAR', data: { lan: 'SFL11000', status: 'Login', stage: 'Login', aadhaar: { status: 'INITIATED', kyc_url: 'https://k' } } }, 'loan-create'), NOW);
    expect(p.lan).toBe('SFL11000'); expect(p.kyc_url).toBe('https://k'); expect(p.poll_again).toBe(true);
  });
});

describe('sweep + ops', () => {
  const steps = ['BORROWER_AADHAAR', 'BUREAU_IN_PROGRESS', 'BUREAU_RETRY', 'FINAL_VALIDATION_IN_PROGRESS'];
  it('polls poll_again rows and pollable next_steps; drops Aadhaar after 72h', () => {
    expect(shouldSweep({ poll_again: true, next_step: 'LOAN_DETAILS' }, steps, NOW)).toBe(true);
    expect(shouldSweep({ poll_again: false, next_step: 'LOAN_DETAILS' }, steps, NOW)).toBe(false);
    expect(shouldSweep({ poll_again: false, next_step: 'BORROWER_AADHAAR', created_at: new Date(NOW.getTime() - 10 * 3_600_000).toISOString() }, steps, NOW)).toBe(true);
    expect(shouldSweep({ poll_again: false, next_step: 'BORROWER_AADHAAR', created_at: new Date(NOW.getTime() - 80 * 3_600_000).toISOString() }, steps, NOW)).toBe(false);
  });
  it('flags >24h in final validation for ops', () => {
    expect(needsOpsAttention({ next_step: 'FINAL_VALIDATION_IN_PROGRESS', submitted_at: new Date(NOW.getTime() - 30 * 3_600_000).toISOString() }, NOW)).toMatch(/24h/);
    expect(needsOpsAttention({ next_step: 'FINAL_VALIDATION_IN_PROGRESS', submitted_at: new Date(NOW.getTime() - 2 * 3_600_000).toISOString() }, NOW)).toBeNull();
  });
});

describe('inputs', () => {
  it('OTP valid for 30 min only', () => {
    expect(otpStillValid(new Date(NOW.getTime() - 5 * 60_000).toISOString(), NOW)).toBe(true);
    expect(otpStillValid(new Date(NOW.getTime() - 31 * 60_000).toISOString(), NOW)).toBe(false);
    expect(otpStillValid('', NOW)).toBe(false);
  });
  it('validates borrower and builds loan-create with the locked amount', () => {
    const b = { ...splitName('Asha Devi Rao'), gender: 'Female', dob: '1990-05-17', father_name: 'Ravi', mobile: '+91 98765 43210', pan_number: 'abcde1234f', address_line_1: '12 MG Rd', village_city: 'Pune', district: 'Pune', state: 'MH', pincode: '411001' };
    expect(validateBorrower(b)).toEqual([]);
    const i = buildLoanCreateInput(b, 'recX', 156186);
    expect(i.first_name).toBe('Asha Devi'); expect(i.last_name).toBe('Rao'); expect(i.mobile).toBe('9876543210'); expect(i.pan_number).toBe('ABCDE1234F'); expect(i.loan_amount).toBe(156186);
    expect(validateBorrower({ ...b, pincode: '41' })).toContain('pincode(format)');
  });
  it('parses gross calc', () => {
    const g = parseGrossCalc(parseEnvelope({ success: true, code: 'OK', data: { loan_amount: 156186, processing_fee: 4686, gps_charges: 1500, disbursal_amount: 150000, processing_fee_percentage: 3 } }, 'calc-gross-amount'));
    expect(g?.loan_amount).toBe(156186); expect(g?.disbursal_amount).toBe(150000);
  });
  it('applicant type normalises any spelling', () => {
    expect(normalizeApplicantType('co-applicant')).toBe('CO_APPLICANT'); expect(normalizeApplicantType('Guarantor')).toBe('GUARANTOR'); expect(normalizeApplicantType('x')).toBeNull();
  });
});

describe('dealers', () => {
  it('only APPROVED dealers are usable; products must belong to the dealer', () => {
    const row = { dealer_id: 'SFDLR1', status: 'APPROVED', products: JSON.stringify([{ id: 1, e_rickshaw_model: 'M1' }]) };
    expect(dealerUsable(row)).toBe(true); expect(dealerUsable({ ...row, status: 'ACTIVE' })).toBe(false);
    expect(productBelongsToDealer(row, 1)).toBe(true); expect(productBelongsToDealer(row, '2')).toBe(false);
    expect(parseProducts('not json')).toEqual([]);
  });
  it('builds dealer-create from Client KYC and lists what is missing', () => {
    const { input, missing } = buildDealerCreateInput({ 'Dealer Name': 'Shree EV', 'GST Number': '27abcde1234f1z5', 'Dealer PAN': 'abcde1234f', 'Dealer Contact': '9876543210', 'Dealer Address': 'MG Rd', 'Dealer City': 'Pune', 'Dealer State': 'MH', 'Dealer Pincode': '411001', 'Dealer Bank Name': 'HDFC', 'Dealer Account Number': '123', 'Dealer IFSC Code': 'hdfc0001' }, 'recD');
    expect(missing).toEqual([]); expect(input.gst_number).toBe('27ABCDE1234F1Z5'); expect(input.partner_reference_id).toBe('recD');
    expect(buildDealerCreateInput({ 'Dealer Name': 'X' }, 'recD').missing).toContain('gst_number');
  });
});

describe('PII', () => {
  it('masks mobile/PAN/account/otp in logs', () => {
    const m = maskInput({ mobile: '9876543210', pan_number: 'ABCDE1234F', customer_account_number: '1234', otp: '1234', loan_amount: 5 });
    expect(m.mobile).toBe('98XXXXXX10'); expect(m.pan_number).toBe('ABCDEXXXXF'); expect(m.customer_account_number).toBe('***'); expect(m.otp).toBe('***'); expect(m.loan_amount).toBe(5);
  });
  it('journey view never exposes raw mobile', () => {
    const v = journeyView('F1', true, { lan: 'SFL1', next_step: 'LOAN_DETAILS', bureau_status: 'BUREAU APPROVED', bureau_score: 740 }, [{ applicant_type: 'BORROWER', name: 'A', mobile: '9876543210', otp_verified_at: NOW.toISOString() }], NOW);
    expect(v.route).toBe('loan_details'); expect(v.applicants[0].mobile_masked).toBe('98XXXXXX10'); expect(JSON.stringify(v)).not.toContain('9876543210');
  });
});

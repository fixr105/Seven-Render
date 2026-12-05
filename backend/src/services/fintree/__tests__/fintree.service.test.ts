import { describe, it, expect, beforeEach, jest } from '@jest/globals';

jest.mock('node-fetch', () => ({ __esModule: true, default: jest.fn() }));

import * as svc from '../fintree.service.js';
import type { Deps } from '../fintree.service.js';
import type { FintreeEnvelope, FintreeTool } from '../fintree.logic.js';

/** In-memory Airtable + scripted toolbox. */
function makeDeps(script: Partial<Record<FintreeTool, (input: Record<string, unknown>, n: number) => FintreeEnvelope>>, nowIso = '2026-12-05T12:00:00Z') {
  const tables: Record<string, Array<Record<string, unknown>>> = { Fintree_Loans: [], Fintree_Applicants: [], Fintree_Dealers: [], 'Loan Applications': [
    { id: 'la1', 'File ID': 'F1', Client: 'CL-1' }, { id: 'la2', 'File ID': 'F2', Client: 'CL-1' }, { id: 'la3', 'File ID': 'F3', Client: 'CL-1' }, { id: 'la5', 'File ID': 'F5', Client: 'CL-1' }, { id: 'la9', 'File ID': 'F9', Client: 'CL-9' },
  ], 'Client KYC': [
    { id: 'kyc1', 'Client ID': 'CL-1', 'Dealer Name': 'Shree EV', 'GST Number': '27ABCDE1234F1Z5', 'Dealer PAN': 'ABCDE1234F', 'Dealer Contact': '9999999999', 'Dealer Address': 'MG Rd', 'Dealer City': 'Pune', 'Dealer State': 'MH', 'Dealer Pincode': '411001', 'Dealer Bank Name': 'HDFC', 'Dealer Account Number': '1', 'Dealer IFSC Code': 'HDFC0001' },
  ] };
  const calls: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const counts: Record<string, number> = {};
  let seq = 0;
  const deps: Deps = {
    now: () => new Date(nowIso),
    config: async () => ({ toolsUrl: 'http://stub', productIds: ['B2C_EV'], pollNextSteps: ['BORROWER_AADHAAR', 'BUREAU_IN_PROGRESS', 'BUREAU_RETRY', 'FINAL_VALIDATION_IN_PROGRESS'], defaultGpsCharges: 1500, defaultTenureMonths: 24, approvedStatuses: ['APPROVED', 'SANCTIONED'], rejectedStatuses: ['REJECTED'] }),
    call: async (tool, input) => {
      calls.push({ tool, input }); counts[tool] = (counts[tool] ?? 0) + 1;
      const fn = script[tool];
      if (!fn) return { success: false, tool, code: 'TOOL_NOT_FOUND', user_message: `no script for ${tool}` };
      return fn(input, counts[tool]);
    },
    get: async (table, formula) => {
      const rows = tables[table] ?? [];
      const m = /\{([A-Za-z _]+)\}=('(.*)')/.exec(formula);
      if (m) return rows.filter((r) => String(r[m[1]] ?? '') === m[3].replace(/\\'/g, "'"));
      if (/!=''/.test(formula)) { const f = /\{([a-z_]+)\}/.exec(formula)![1]; return rows.filter((r) => String(r[f] ?? '') !== ''); }
      return rows;
    },
    write: async (table, fields, recordId) => {
      const rows = (tables[table] ??= []);
      if (recordId) { const r = rows.find((x) => x.id === recordId); if (!r) throw new Error('no row ' + recordId); Object.assign(r, fields); return recordId; }
      const id = `rec${table.slice(8, 10)}${++seq}`; rows.push({ id, ...fields }); return id;
    },
  };
  return { deps, tables, calls, counts };
}

const ok = (tool: string, extra: Partial<FintreeEnvelope> = {}): FintreeEnvelope => ({ success: true, tool, code: 'OK', ...extra });
const borrower = { first_name: 'Asha', last_name: 'Rao', gender: 'Female', dob: '1990-05-17', father_name: 'Ravi', mobile: '9876543210', pan_number: 'ABCDE1234F', address_line_1: '12 MG Rd', village_city: 'Pune', district: 'Pune', state: 'MH', pincode: '411001' };

const happy = {
  'consent-get': () => ok('consent-get', { data: { version: 'SF-CONSENT-v1', text: 'I authorise…' } }),
  'otp-send': () => ok('otp-send', { meta: { resend_after_seconds: 60 } }),
  'otp-verify': (i: Record<string, unknown>) => i.otp === '1234' ? ok('otp-verify', { meta: { verified: true, consent_version: 'SF-CONSENT-v1' } }) : { success: false, tool: 'otp-verify', code: 'INVALID_OTP', user_message: 'Wrong OTP', meta: { attempts_remaining: 2 } },
  'dealer-create': () => ok('dealer-create', { data: { dealer_id: 'SFDLR1', status: 'ACTIVE', products: [{ id: 7, e_rickshaw_model: 'M1', price: 150000 }] } }),
  'calc-gross-amount': (i: Record<string, unknown>) => ok('calc-gross-amount', { data: { loan_amount: Number(i.asset_amount) + 4686 + Number(i.gps_charges), processing_fee: 4686, gps_charges: Number(i.gps_charges), disbursal_amount: Number(i.asset_amount), processing_fee_percentage: Number(i.processing_fee_percent) } }),
  'loan-create': (i: Record<string, unknown>) => ok('loan-create', { lan: 'SFL11000', next_step: 'BORROWER_AADHAAR', data: { partner_loan_id: i.partner_loan_id, lan: 'SFL11000', status: 'Login', stage: 'Login', aadhaar: { status: 'INITIATED', kyc_url: 'https://kyc/1' } } }),
  'loan-status': (_i: Record<string, unknown>, n: number) => n === 1
    ? ok('loan-status', { lan: 'SFL11000', next_step: 'BUREAU_RETRY', poll_again: true, summary: { status: 'Login', stage: 'Login', aadhaar_status: 'VERIFIED', bureau_status: 'FAILED', can_continue: false } })
    : ok('loan-status', { lan: 'SFL11000', next_step: 'LOAN_DETAILS', poll_again: false, summary: { status: 'Login', stage: 'Login', aadhaar_status: 'VERIFIED', bureau_status: 'BUREAU APPROVED', bureau_score: 741, can_continue: true, booking: { loan_details_saved: false } } }),
  'bureau-retry': () => ok('bureau-retry', { data: { screening_status: 'BUREAU APPROVED', can_continue: true, bureau_score: 741 } }),
  'loan-details': () => ok('loan-details', { lan: 'SFL11000', next_step: 'GUARANTOR_OR_CO_APPLICANT', data: { loan_amount: 156186, disbursal_amount: 150000 } }),
  'applicant-add': () => ok('applicant-add', { lan: 'SFL11000', next_step: 'GUARANTOR_AADHAAR', data: { mobile_verified: true } }),
  'aadhaar-link': () => ok('aadhaar-link', { data: { status: 'INITIATED', kyc_url: 'https://kyc/g' } }),
  'loan-submit': () => ok('loan-submit', { lan: 'SFL11000', next_step: 'FINAL_VALIDATION_IN_PROGRESS', data: { status: 'Login', stage: 'Login' }, meta: { alreadySubmitted: false } }),
  'loan-status-batch': (i: Record<string, unknown>) => ok('loan-status-batch', { results: (i.lans as string[]).map((lan) => ok('loan-status', { lan, next_step: 'CHECK_FINAL_STATUS', poll_again: false, summary: { status: 'Disbursed?', stage: 'Post-Login' } })) }),
  'dealer-list': () => ok('dealer-list', { data: [{ dealer_id: 'SFDLR1', status: 'APPROVED', products: [{ id: 7 }], gst_number: '27ABCDE1234F1Z5' }] }),
  'dealer-get': () => ok('dealer-get', { data: { dealer_id: 'SFDLR1', status: 'APPROVED', products: [{ id: 7 }] } }),
};

describe('Fintree journey (service, fake toolbox + store)', () => {
  let env: ReturnType<typeof makeDeps>;
  beforeEach(() => { env = makeDeps(happy as never); });

  it('refuses a product not on the journey', async () => {
    await expect(svc.createLoan({ fileId: 'F1', clientId: 'CL-1', productId: 'HOME_LOAN', borrower, asset_amount: 150000, processing_fee_percent: 3 }, env.deps)).rejects.toMatchObject({ code: 'FINTREE_DISABLED' });
    expect(env.calls.length).toBe(0);
  });

  it('runs the full journey in order, persisting at every step', async () => {
    const { deps, tables, calls, counts } = env;
    // consent + borrower OTP
    expect((await svc.getConsent(deps)).version).toBe('SF-CONSENT-v1');
    await svc.sendOtp('F1', 'BORROWER', '98765 43210', 'Asha Rao', 'abcde1234f', deps);
    await expect(svc.verifyOtp('F1', 'BORROWER', '0000', deps)).rejects.toMatchObject({ code: 'INVALID_OTP', message: expect.stringContaining('2 attempts left') });
    await svc.verifyOtp('F1', 'BORROWER', '1234', deps);
    expect(tables.Fintree_Applicants[0].otp_verified_at).toBeTruthy();

    // loan-create: calc-gross first, row id = partner_loan_id, amount locked
    const v1 = await svc.createLoan({ fileId: 'F1', clientId: 'CL-1', productId: 'B2C_EV', borrower, asset_amount: 150000, processing_fee_percent: 3 }, deps);
    const order = calls.map((c) => c.tool);
    expect(order.indexOf('dealer-create')).toBeLessThan(order.indexOf('calc-gross-amount'));
    expect(order.indexOf('calc-gross-amount')).toBeLessThan(order.indexOf('loan-create'));
    const lc = calls.find((c) => c.tool === 'loan-create')!.input;
    const loan = tables.Fintree_Loans[0];
    expect(lc.partner_loan_id).toBe(loan.id); expect(loan.partner_loan_id).toBe(loan.id);
    expect(lc.loan_amount).toBe(156186); expect(loan.loan_amount).toBe(156186); expect(loan.processing_fee).toBe(4686); expect(loan.asset_amount).toBe(150000);
    expect(loan.lan).toBe('SFL11000'); expect(loan.kyc_url).toBe('https://kyc/1'); expect(loan.loan_tenure).toBe(24);
    expect(v1.route).toBe('aadhaar_pending'); expect(v1.kyc_url).toBe('https://kyc/1');
    expect(tables.Fintree_Dealers[0].dealer_id).toBe('SFDLR1');

    // idempotent: second create does NOT call loan-create again
    await svc.createLoan({ fileId: 'F1', clientId: 'CL-1', productId: 'B2C_EV', borrower, asset_amount: 999, processing_fee_percent: 10 }, deps);
    expect(counts['loan-create']).toBe(1); expect(tables.Fintree_Loans[0].loan_amount).toBe(156186);

    // poll: BUREAU_RETRY → exactly one bureau-retry → re-poll → LOAN_DETAILS, score persisted raw
    const v2 = await svc.pollStatus('F1', deps);
    expect(counts['bureau-retry']).toBe(1); expect(counts['loan-status']).toBe(2);
    expect(v2.route).toBe('loan_details'); expect(v2.bureau_score).toBe(741); expect(tables.Fintree_Loans[0].bureau_status).toBe('BUREAU APPROVED');

    // loan-details blocked until dealer APPROVED
    const details = { interest_rate: 28, loan_tenure: 24, customer_name_as_per_bank: 'Asha Rao', customer_bank_name: 'HDFC', customer_account_number: '1234', bank_ifsc_code: 'hdfc0001', selected_product_id: 7 };
    await expect(svc.saveLoanDetails('F1', 'CL-1', details, deps)).rejects.toMatchObject({ code: 'DEALER_NOT_APPROVED' });
    await svc.syncDealers(deps);
    expect(tables.Fintree_Dealers[0].status).toBe('APPROVED');
    await expect(svc.saveLoanDetails('F1', 'CL-1', { ...details, selected_product_id: 99 }, deps)).rejects.toMatchObject({ code: 'LOCAL_VALIDATION_ERROR' });
    const v3 = await svc.saveLoanDetails('F1', 'CL-1', details, deps);
    const ld = calls.find((c) => c.tool === 'loan-details')!.input;
    expect(ld.processing_fee).toBe(4686); expect(ld.dealer_id).toBe('SFDLR1'); expect(ld.bank_ifsc_code).toBe('HDFC0001'); expect(ld.interest_rate).toBe(28);
    expect(v3.route).toBe('applicants'); expect(tables.Fintree_Loans[0].interest_rate).toBe(28);

    // submit blocked without an applicant
    await expect(svc.submitLoan('F1', deps)).rejects.toMatchObject({ code: 'APPLICANT_REQUIRED' });

    // guarantor: OTP first, then add → aadhaar-link
    const g = { name: 'Ravi Rao', dob: '1960-01-01', mobile: '9876543211', pan_number: 'FGHIJ5678K', relationship_with_borrower: 'Father', address_line_1: 'x', village_city: 'Pune', district: 'Pune', state: 'MH', pincode: '411001' };
    await expect(svc.addApplicant('F1', 'guarantor', g, deps)).rejects.toMatchObject({ code: 'OTP_ALREADY_USED' });
    await svc.sendOtp('F1', 'GUARANTOR', g.mobile, g.name, g.pan_number, deps);
    await svc.verifyOtp('F1', 'GUARANTOR', '1234', deps);
    const v4 = await svc.addApplicant('F1', 'guarantor', g, deps);
    const ga = tables.Fintree_Applicants.find((a) => a.applicant_type === 'GUARANTOR')!;
    expect(ga.saved_to_fintree).toBe(true); expect(ga.kyc_url).toBe('https://kyc/g'); expect(ga.lan).toBe('SFL11000');
    expect(v4.applicants.find((a) => a.applicant_type === 'GUARANTOR')?.mobile_masked).toBe('98XXXXXX11');

    // submit
    const v5 = await svc.submitLoan('F1', deps);
    expect(v5.route).toBe('final_validation'); expect(tables.Fintree_Loans[0].submitted_at).toBeTruthy(); expect(tables.Fintree_Loans[0].poll_again).toBe(true);

    // sweep picks it up, stores the unseen status raw
    const sw = await svc.sweepLoans(deps);
    expect(sw.polled).toBe(1); expect(tables.Fintree_Loans[0].status).toBe('Disbursed?'); expect(tables.Fintree_Loans[0].next_step).toBe('CHECK_FINAL_STATUS');
    expect((await svc.getJourney('F1', 'B2C_EV', deps)).decision).toBe('pending');

    // credit approval arrives (sweep sees a status in fintree_approved_statuses) → decision approved
    tables.Fintree_Loans[0].status = 'Sanctioned';
    expect((await svc.getJourney('F1', 'B2C_EV', deps)).decision).toBe('approved');
    // ops override wins both ways
    expect((await svc.overrideDecision('F1', 'rejected', 'ops@seven', deps)).decision).toBe('rejected');
    expect((await svc.overrideDecision('F1', '', 'ops@seven', deps)).decision).toBe('approved');
  });

  it('loan-create failure persists the error and writes no LAN', async () => {
    const e2 = makeDeps({ ...happy, 'loan-create': () => ({ success: false, tool: 'loan-create', code: 'BORROWER_MOBILE_NOT_VERIFIED', user_message: 'Verify the borrower OTP first.' }) } as never);
    await svc.sendOtp('F2', 'BORROWER', borrower.mobile, 'Asha', borrower.pan_number, e2.deps);
    await svc.verifyOtp('F2', 'BORROWER', '1234', e2.deps);
    await expect(svc.createLoan({ fileId: 'F2', clientId: 'CL-1', productId: 'B2C_EV', borrower, asset_amount: 150000, processing_fee_percent: 3 }, e2.deps)).rejects.toMatchObject({ code: 'BORROWER_MOBILE_NOT_VERIFIED' });
    const loan = e2.tables.Fintree_Loans[0];
    expect(loan.lan).toBeUndefined(); expect(loan.last_error_code).toBe('BORROWER_MOBILE_NOT_VERIFIED'); expect(loan.last_user_message).toBe('Verify the borrower OTP first.');
    expect(loan.partner_loan_id).toBe(loan.id); // same id reused on retry
  });

  it('expired borrower OTP blocks loan-create before any paid call', async () => {
    const e3 = makeDeps(happy as never, '2026-12-05T12:00:00Z');
    await svc.sendOtp('F3', 'BORROWER', borrower.mobile, 'Asha', borrower.pan_number, e3.deps);
    await svc.verifyOtp('F3', 'BORROWER', '1234', e3.deps);
    e3.deps.now = () => new Date('2026-12-05T12:40:00Z');
    await expect(svc.createLoan({ fileId: 'F3', clientId: 'CL-1', productId: 'B2C_EV', borrower, asset_amount: 150000, processing_fee_percent: 3 }, e3.deps)).rejects.toMatchObject({ code: 'BORROWER_MOBILE_NOT_VERIFIED' });
    expect(e3.counts['loan-create']).toBeUndefined(); expect(e3.counts['calc-gross-amount']).toBeUndefined();
  });

  it('DEALER_ALREADY_EXISTS links the existing dealer', async () => {
    const e4 = makeDeps({ ...happy, 'dealer-create': () => ({ success: false, tool: 'dealer-create', code: 'DEALER_ALREADY_EXISTS', meta: { existing_dealer_id: 'SFDLR77', existing_status: 'APPROVED' } }) } as never);
    const row = await svc.ensureDealer('CL-1', e4.deps);
    expect(row.dealer_id).toBe('SFDLR77'); expect(row.status).toBe('APPROVED');
  });

  it('bureau rejected → route stops the journey', async () => {
    const e5 = makeDeps({ ...happy, 'loan-status': () => ok('loan-status', { lan: 'SFL11000', next_step: 'BUREAU_REJECTED', poll_again: false, summary: { bureau_status: 'BUREAU REJECTED', can_continue: false, bureau_reasons: ['LOW_SCORE'] } }) } as never);
    await svc.sendOtp('F5', 'BORROWER', borrower.mobile, 'Asha', borrower.pan_number, e5.deps);
    await svc.verifyOtp('F5', 'BORROWER', '1234', e5.deps);
    await svc.createLoan({ fileId: 'F5', clientId: 'CL-1', productId: 'B2C_EV', borrower, asset_amount: 150000, processing_fee_percent: 3 }, e5.deps);
    const v = await svc.pollStatus('F5', e5.deps);
    expect(v.route).toBe('bureau_rejected'); expect(v.can_continue).toBe(false); expect(e5.counts['bureau-retry']).toBeUndefined();
  });

  it('dealer lock: file owned by another dealer is refused before any row exists, and after via seven_client_id', async () => {
    const { deps, tables } = env;
    await expect(svc.assertFileOwnedBy('F9', 'CL-1', deps)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(svc.assertFileOwnedBy('NOPE', 'CL-1', deps)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.assertFileOwnedBy('F1', 'CL-1', deps)).resolves.toBeUndefined();
    await svc.sendOtp('F1', 'BORROWER', borrower.mobile, 'Asha', borrower.pan_number, deps);
    await svc.verifyOtp('F1', 'BORROWER', '1234', deps);
    await svc.createLoan({ fileId: 'F1', clientId: 'CL-1', productId: 'B2C_EV', borrower, asset_amount: 150000, processing_fee_percent: 3 }, deps);
    expect(tables.Fintree_Loans[0].seven_client_id).toBe('CL-1');
    await expect(svc.assertFileOwnedBy('F1', 'CL-9', deps)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('sweep keeps polling a submitted loan until a decision shows, even after poll_again=false / CHECK_FINAL_STATUS', async () => {
    const { deps, tables } = env;
    tables.Fintree_Loans.push({ id: 'recL', file_id: 'F7', lan: 'SFL77', next_step: 'CHECK_FINAL_STATUS', poll_again: false, submitted_at: deps.now().toISOString(), status: 'Login' });
    let sw = await svc.sweepLoans(deps);
    expect(sw.polled).toBe(1);
    tables.Fintree_Loans[0].status = 'Approved';
    sw = await svc.sweepLoans(deps);
    expect(sw.polled).toBe(0); // decided → no more polling
    tables.Fintree_Loans[0].status = 'Login';
    tables.Fintree_Loans[0].submitted_at = new Date(deps.now().getTime() - 40 * 86_400_000).toISOString();
    sw = await svc.sweepLoans(deps);
    expect(sw.polled).toBe(0); // abandoned after 30 days → stop
  });

  describe('lender visibility at login', () => {
    it('not applicable when Fintree is not armed → nothing shown (backward compatible)', async () => {
      const e = makeDeps(happy as never);
      e.deps.config = async () => ({ toolsUrl: 'http://stub', productIds: [], pollNextSteps: [], defaultGpsCharges: 0, defaultTenureMonths: 0, approvedStatuses: [], rejectedStatuses: [] });
      const v = await svc.checkDealerVisibility('CL-1', e.deps);
      expect(v.applicable).toBe(false); expect(v.visible_to_all).toBe(true); expect(e.calls.length).toBe(0);
    });
    it('unknown dealer found in dealer-list by GST → mirrored, visible', async () => {
      const e = makeDeps(happy as never);
      const v = await svc.checkDealerVisibility('CL-1', e.deps);
      expect(v.applicable).toBe(true); expect(v.visible_to_all).toBe(true); expect(v.lenders[0]).toMatchObject({ name: 'Fintree', status: 'APPROVED', visible: true });
      expect(e.tables.Fintree_Dealers[0].dealer_id).toBe('SFDLR1'); expect(e.counts['dealer-create']).toBeUndefined();
    });
    it('dealer not at Fintree → not visible, reason not_registered; never creates one at login', async () => {
      const e = makeDeps({ ...happy, 'dealer-list': () => ok('dealer-list', { data: [] }) } as never);
      const v = await svc.checkDealerVisibility('CL-1', e.deps);
      expect(v.visible_to_all).toBe(false); expect(v.lenders[0].reason).toBe('not_registered'); expect(e.counts['dealer-create']).toBeUndefined();
    });
    it('mirrored ACTIVE dealer → pending_approval; refreshed via dealer-get when stale, not when fresh', async () => {
      const e = makeDeps({ ...happy, 'dealer-get': () => ok('dealer-get', { data: { dealer_id: 'SFDLR1', status: 'ACTIVE' } }) } as never);
      e.tables.Fintree_Dealers.push({ id: 'recD', seven_client_id: 'CL-1', dealer_id: 'SFDLR1', status: 'ACTIVE', last_synced: '2026-01-01T00:00:00Z' });
      let v = await svc.checkDealerVisibility('CL-1', e.deps);
      expect(v.visible_to_all).toBe(false); expect(v.lenders[0].reason).toBe('pending_approval'); expect(e.counts['dealer-get']).toBe(1);
      v = await svc.checkDealerVisibility('CL-1', e.deps);
      expect(e.counts['dealer-get']).toBe(1); // fresh → no second call
    });
    it('contact KAM raises one query on the latest file, rate-limited to 24h', async () => {
      const e = makeDeps({ ...happy, 'dealer-list': () => ok('dealer-list', { data: [] }) } as never);
      const created: unknown[] = [];
      const k = { createQuery: async (...a: unknown[]) => { created.push(a); return 'Q1'; }, latestFileId: async () => 'F1' };
      let r = await svc.contactKamAboutVisibility('CL-1', 'dealer@x.com', 'please help', k, e.deps);
      expect(r.sent).toBe(true); expect(created.length).toBe(1);
      expect((created[0] as string[])[0]).toBe('F1'); expect((created[0] as string[])[3]).toMatch(/not visible to all lenders/); expect((created[0] as string[])[3]).toMatch(/please help/);
      expect(e.tables.Fintree_Dealers[0].kam_contacted_at).toBeTruthy();
      r = await svc.contactKamAboutVisibility('CL-1', 'dealer@x.com', '', k, e.deps);
      expect(r.sent).toBe(false); expect(r.already_sent).toBe(true); expect(created.length).toBe(1);
    });
  });
});

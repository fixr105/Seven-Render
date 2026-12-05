import { describe, it, expect } from '@jest/globals';
import {
  applicantFromCrif,
  isNoHit,
  noHitAsNtc,
  buildBureauCacheFields,
  buildErrorQualifyResponse,
  cacheRowIsFresh,
  cacheRowIsUsable,
  crifDateToIso,
  crifReport,
  decideSoftpull,
  deriveFromCrif,
  parsePaymentHistory,
  qualifyResponseFromCacheRow,
  type CrifToolResponse,
  type SoftpullInput,
} from '../crifSoftpull.logic.js';
import type { LenderBreCheckpoint } from '../../config/lenderBreCheckpoints.logic.js';

const NOW = new Date('2026-12-05T00:00:00Z');

const input: SoftpullInput = {
  fullName: 'Test Person',
  mobile: '9876543210',
  pan: 'BAIPG1234L',
  consentAt: '2026-12-05T00:00:00Z',
  applicationId: 'APP-1',
  requestedAmount: 100000,
};

/** Nested shape exactly as the Unifers tool returns it: result.credit_report */
function crifOk(score: number, extras: Partial<Record<string, unknown>> = {}): CrifToolResponse {
  return {
    ok: true,
    score,
    score_type: 'PERFORM CONSUMER 2.2',
    is_ntc: false,
    credits_used: 12,
    ref_id: 'REF-1',
    report_link: 'https://crif.example/report',
    result: {
      credit_report: {
        REQUEST: {
          NAME: 'TEST PERSON',
          DOB: '15-08-1990',
          PAN: 'BAIPG1234L',
          'EMAIL-1': 'test@example.com',
          'ADDRESS-1': '12 MG ROAD BENGALURU KARNATAKA 560001',
          'PHONE-1': '9876543210',
        },
        SCORES: { SCORE: { 'SCORE-TYPE': 'PERFORM CONSUMER 2.2', 'SCORE-VALUE': String(score) } },
        'ACCOUNTS-SUMMARY': {
          'DERIVED-ATTRIBUTES': { 'INQUIRIES-IN-LAST-SIX-MONTHS': '2', 'LENGTH-OF-CREDIT-HISTORY-YEAR': '5', 'LENGTH-OF-CREDIT-HISTORY-MONTH': '3' },
          'PRIMARY-ACCOUNTS-SUMMARY': {
            'NUMBER-OF-ACCOUNTS': '3',
            'ACTIVE-ACCOUNTS': '2',
            'TOTAL-BALANCE-AMOUNT': '150000',
            'OVERDUE-ACCOUNTS': '0',
          },
        },
        RESPONSES: { RESPONSE: [] },
        ...extras,
      },
    },
  };
}

const fintreeRules: LenderBreCheckpoint[] = [
  { userId: 'NBFC-FT', lenderName: 'Fintree', parameter: 'cibil_score', rejectionCode: 'LOW_SCORE', operator: 'less_than', threshold: 680, active: true },
  { userId: 'NBFC-FT', lenderName: 'Fintree', parameter: 'emi_overdue', rejectionCode: 'EMI_OD', operator: 'greater_than', threshold: 3000, active: true },
  { userId: 'NBFC-FT', lenderName: 'Fintree', parameter: 'enquiries_30d', rejectionCode: 'ENQ', operator: 'greater_than', threshold: 3, active: true },
];

describe('crifReport / applicant extraction', () => {
  it('reads the nested result.credit_report block (the Unifers shape)', () => {
    const r = crifReport(crifOk(720));
    expect(r?.REQUEST).toBeDefined();
  });
  it('falls back to a flat result when credit_report is absent', () => {
    const flat: CrifToolResponse = { ok: true, score: 700, result: { REQUEST: { NAME: 'X' } } };
    expect(crifReport(flat)?.REQUEST).toEqual({ NAME: 'X' });
  });
  it('maps CRIF REQUEST fields onto the wizard autofill applicant', () => {
    const a = applicantFromCrif(crifOk(720), { fullName: 'Fallback', mobile: '9', pan: 'X' });
    expect(a.name).toBe('TEST PERSON');
    expect(a.dob).toBe('1990-08-15');
    expect(a.pan).toBe('BAIPG1234L');
    expect(a.addresses?.[0]?.pin).toBe('560001');
    expect(a.email).toBe('test@example.com');
  });
  it('crifDateToIso handles DD-MM-YYYY and passes ISO through', () => {
    expect(crifDateToIso('01-02-2000')).toBe('2000-02-01');
    expect(crifDateToIso('2000-02-01')).toBe('2000-02-01');
  });
});

describe('payment history parsing', () => {
  it('parses CRIF Mon:YYYY,DPD/XXX chunks', () => {
    const h = parsePaymentHistory('Jan:2026,000/XXX|Dec:2025,030/XXX|bogus');
    expect(h).toHaveLength(2);
    expect(h[1].dpd).toBe(30);
  });
  it('returns [] on unknown shapes (rules then do not fire)', () => {
    expect(parsePaymentHistory(null)).toEqual([]);
    expect(parsePaymentHistory(42)).toEqual([]);
  });
});

describe('decideSoftpull', () => {
  it('passes a 720 with clean history against Fintree rules', () => {
    const d = deriveFromCrif(crifOk(720), input, NOW);
    const out = decideSoftpull(d, fintreeRules, ['NBFC-FT']);
    expect(out.pass).toBe(true);
    expect(out.failed).toEqual([]);
  });
  it('rejects a 640 on cibil_score < 680', () => {
    const d = deriveFromCrif(crifOk(640), input, NOW);
    const out = decideSoftpull(d, fintreeRules, ['NBFC-FT']);
    expect(out.pass).toBe(false);
    expect(out.failed.map((f) => f.code)).toContain('LOW_SCORE');
  });
  it('an undefined parameter never fires a rule', () => {
    const d = deriveFromCrif(crifOk(720), input, NOW);
    const rules: LenderBreCheckpoint[] = [...fintreeRules, { userId: 'NBFC-FT', parameter: 'nonexistent_param', rejectionCode: 'X', operator: 'greater_than', threshold: 0, active: true }];
    expect(decideSoftpull(d, rules, ['NBFC-FT']).pass).toBe(true);
  });
  const ntcRule: LenderBreCheckpoint = { userId: 'NBFC-FT', lenderName: 'Fintree', parameter: 'ntc_bank_statement', rejectionCode: 'NTC_BANK_STATEMENT_REQUIRED', operator: 'boolean_false', threshold: null, active: true };

  it('NTC with score -1: only NTC_BANK_STATEMENT_REQUIRED fires, never CIBIL_BELOW_680', () => {
    const res = crifOk(-1);
    res.is_ntc = true;
    const d = deriveFromCrif(res, input, NOW);
    expect(d.isNtc).toBe(true);
    expect(d.score).toBeNull();
    expect(d.params.cibil_score).toBeUndefined();
    const out = decideSoftpull(d, [...fintreeRules, ntcRule], ['NBFC-FT']);
    expect(out.pass).toBe(false);
    expect(out.failed.map((f) => f.code)).toEqual(['NTC_BANK_STATEMENT_REQUIRED']);
  });
  it('NTC inferred from a missing score even when the vendor forgets is_ntc', () => {
    const res = crifOk(0);
    res.is_ntc = false;
    res.score = null;
    const d = deriveFromCrif(res, input, NOW);
    expect(d.isNtc).toBe(true);
    expect(d.params.cibil_score).toBeUndefined();
  });
  it('NTC passes once the bank statement is uploaded (has_bank_statement=true on re-qualify)', () => {
    const res = crifOk(-1);
    res.is_ntc = true;
    const d = deriveFromCrif(res, { ...input, hasBankStatement: true }, NOW);
    const out = decideSoftpull(d, [...fintreeRules, ntcRule], ['NBFC-FT']);
    expect(out.pass).toBe(true);
    expect(out.isNtc).toBe(true);
  });
  it('NTC cached row is reusable and re-qualify from cache honours has_bank_statement', () => {
    const res = crifOk(-1);
    res.is_ntc = true;
    const d = deriveFromCrif(res, input, NOW);
    const dec = decideSoftpull(d, [...fintreeRules, ntcRule], ['NBFC-FT']);
    const row = buildBureauCacheFields(res, input, d, dec, 'appX', NOW);
    expect(row.is_ntc).toBe(true);
    expect(cacheRowIsUsable(row)).toBe(true);
    const back = qualifyResponseFromCacheRow(row, { ...input, hasBankStatement: true }, [...fintreeRules, ntcRule], ['NBFC-FT']);
    expect(back?.cached).toBe(true);
    expect(back?.is_ntc).toBe(true);
    expect(back?.pass).toBe(true);
  });
});

describe('Bureau Cache contract', () => {
  it('writes the columns getPricing and autofill read, with result_json carrying score/applicant', () => {
    const res = crifOk(735);
    const d = deriveFromCrif(res, input, NOW);
    const dec = decideSoftpull(d, fintreeRules, ['NBFC-FT']);
    const f = buildBureauCacheFields(res, input, d, dec, 'appX', NOW);
    expect(f.pan).toBe('BAIPG1234L');
    expect(f.score).toBe(735);
    expect(f.source).toBe('crif_v1');
    expect(f.pass).toBe(true);
    expect(f.base_id).toBe('appX');
    expect(f.consent_bureau_at).toBe(input.consentAt);
    const rj = JSON.parse(String(f.result_json));
    expect(rj.score).toBe(735);
    expect(rj.applicant.name).toBe('TEST PERSON');
    expect(rj.report_link).toContain('crif.example');
  });
  it('a failed pull builds an error response, never a cache row', () => {
    const e = buildErrorQualifyResponse({ ok: false, error_type: 'vendor', error_message: 'boom', credits_used: 0 }, 'boom');
    expect(e.ok).toBe(false);
    expect(e.state).toBe('BUREAU_ERROR');
    expect(e.applicant).toBeNull();
  });
  it('freshness and usability gates', () => {
    const fresh = { pulled_at: new Date(NOW.getTime() - 5 * 86_400_000).toISOString(), score: 700 };
    const stale = { pulled_at: new Date(NOW.getTime() - 40 * 86_400_000).toISOString(), score: 700 };
    const empty = { pulled_at: NOW.toISOString() };
    expect(cacheRowIsFresh(fresh, 30, NOW)).toBe(true);
    expect(cacheRowIsFresh(stale, 30, NOW)).toBe(false);
    expect(cacheRowIsUsable(fresh)).toBe(true);
    expect(cacheRowIsUsable(empty)).toBe(false);
  });
  it('round-trips a cached row into a QualifyResponse with cached=true and the same decision', () => {
    const res = crifOk(735);
    const d = deriveFromCrif(res, input, NOW);
    const dec = decideSoftpull(d, fintreeRules, ['NBFC-FT']);
    const row = buildBureauCacheFields(res, input, d, dec, 'appX', NOW);
    const back = qualifyResponseFromCacheRow(row, input, fintreeRules, ['NBFC-FT']);
    expect(back?.ok).toBe(true);
    expect(back?.cached).toBe(true);
    expect(back?.pass).toBe(true);
    expect(back?.score).toBe(735);
    expect(back?.applicant?.name).toBe('TEST PERSON');
  });

  it('vendor "no hit" error is NTC, a real outage is not', () => {
    expect(isNoHit({ ok: false, error_type: 'vendor_error', error_message: 'No Hit - consumer not found' })).toBe(true);
    expect(isNoHit({ ok: false, error_type: 'NO_RECORD_FOUND', error_message: '' })).toBe(true);
    expect(isNoHit({ ok: false, error_type: 'timeout', error_message: 'upstream 504' })).toBe(false);
    expect(isNoHit({ ok: false, error_type: 'vendor_error', error_message: 'Something weird' }, ['something weird'])).toBe(true);
    expect(isNoHit({ ok: true, score: 700 })).toBe(false);
    const n = noHitAsNtc({ ok: false, error_type: 'vendor_error', error_message: 'No Hit' });
    expect(n.ok).toBe(true); expect(n.is_ntc).toBe(true); expect(n.score).toBeNull();
    const d = deriveFromCrif(n, input, NOW);
    expect(d.isNtc).toBe(true); expect(d.params.cibil_score).toBeUndefined();
  });
});

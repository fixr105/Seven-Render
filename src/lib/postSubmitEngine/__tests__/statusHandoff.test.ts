import { describe, expect, it } from 'vitest';
import { frozenLoanPricing } from '../offers';
import { signingStatusWrite, submittedStatusWrite } from '../statusHandoff';

describe('submittedStatusWrite', () => {
  it('writes Submitted once on a pre-qualify phase', () => {
    const first = submittedStatusWrite({}, 'qualify', '2026-11-29');
    expect(first).toMatchObject({
      fields: { Status: 'Submitted', 'Submitted Date': '2026-11-29' },
    });
    expect(first?.next['_meta.postSubmitFlags']).toMatchObject({ submittedStampWritten: true });

    expect(submittedStatusWrite(first!.next, 'qualify', '2026-11-30')).toBeNull();
  });

  it('does not write Submitted after qualify has moved on', () => {
    expect(submittedStatusWrite({}, 'offer', '2026-11-29')).toBeNull();
  });
});

describe('signingStatusWrite', () => {
  it('sets Under Finance Review only the first time sentAt is stamped', () => {
    const first = signingStatusWrite({}, '2026-11-29T08:00:00.000Z');
    expect(first.wroteStatus).toBe(true);
    expect(first.fields).toMatchObject({ Status: 'Under Finance Review' });
    expect(first.next['_meta.signing.sentAt']).toBe('2026-11-29T08:00:00.000Z');

    const again = signingStatusWrite(first.next, '2026-11-29T09:00:00.000Z');
    expect(again.wroteStatus).toBe(false);
    expect(again.fields.Status).toBeUndefined();
  });
});

describe('frozenLoanPricing', () => {
  it('uses a positive frozen rate and fee percent', () => {
    expect(
      frozenLoanPricing({
        'loan.interestRate': '28',
        'loan.processingFeePercent': '6',
      })
    ).toEqual({ roi_pct: 28, pf_pct: 6 });
  });

  it('does not invent pricing when the frozen rate is missing', () => {
    expect(frozenLoanPricing({ 'loan.processingFeePct': '6' })).toBeNull();
  });
});

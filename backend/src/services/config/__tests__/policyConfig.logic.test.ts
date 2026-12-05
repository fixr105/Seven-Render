import { describe, it, expect } from '@jest/globals';
import { loanAmountRejection, type PolicyConfig } from '../policyConfig.logic.js';

const policy = (over: Partial<PolicyConfig> = {}): PolicyConfig => ({
  maxLoanAmount: null,
  signingEnabled: true,
  ntcAllowed: true,
  ...over,
});

describe('loanAmountRejection', () => {
  it('allows anything when no cap is configured', () => {
    expect(loanAmountRejection(999_999_999, policy())).toBeNull();
  });

  it('allows an amount at or below the cap', () => {
    expect(loanAmountRejection(500_000, policy({ maxLoanAmount: 500_000 }))).toBeNull();
    expect(loanAmountRejection(499_999, policy({ maxLoanAmount: 500_000 }))).toBeNull();
  });

  it('rejects above the cap and names both numbers', () => {
    const msg = loanAmountRejection(600_000, policy({ maxLoanAmount: 500_000 }));
    expect(msg).toContain('6,00,000');
    expect(msg).toContain('5,00,000');
  });

  it('parses formatted strings', () => {
    expect(loanAmountRejection('₹6,00,000', policy({ maxLoanAmount: 500_000 }))).not.toBeNull();
    expect(loanAmountRejection(' 4,00,000 ', policy({ maxLoanAmount: 500_000 }))).toBeNull();
  });

  it('leaves missing or junk amounts to the amount validator', () => {
    for (const bad of [undefined, null, '', 'abc', 0, -5] as unknown[]) {
      expect(loanAmountRejection(bad, policy({ maxLoanAmount: 500_000 }))).toBeNull();
    }
  });
});

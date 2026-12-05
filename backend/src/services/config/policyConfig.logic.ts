/**
 * Pure policy logic for the Config-table lending switches. No I/O, so it is unit-testable
 * without pulling in the Airtable webhook client.
 */

export type PolicyConfig = {
  /** Upper cap on the requested loan amount (₹). null = no cap. */
  maxLoanAmount: number | null;
  /** false only when the row explicitly says no. */
  signingEnabled: boolean;
  /** false only when the row explicitly says no. */
  ntcAllowed: boolean;
};

/** Config is open by default: an unreachable or empty row must never tighten policy. */
export const OPEN_POLICY: PolicyConfig = {
  maxLoanAmount: null,
  signingEnabled: true,
  ntcAllowed: true,
};

const NO = new Set(['no', 'false', '0', 'off', 'disabled']);

export function parseAmount(raw: unknown): number | null {
  const n =
    typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(/[,\s₹]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Builds the policy from raw Config rows ({key, value}); unknown rows are ignored. */
export function policyFromRows(rows: Record<string, unknown>[]): PolicyConfig {
  const get = (k: string) =>
    String(rows.find((r) => String(r.key ?? '').trim() === k)?.value ?? '').trim();
  return {
    maxLoanAmount: parseAmount(get('max_loan_amount')),
    signingEnabled: !NO.has(get('signing_enabled').toLowerCase()),
    ntcAllowed: !NO.has(get('ntc_allowed').toLowerCase()),
  };
}

/** Null when within policy, else the dealer-facing reason. */
export function loanAmountRejection(amount: unknown, policy: PolicyConfig): string | null {
  if (policy.maxLoanAmount == null) return null;
  const n = parseAmount(amount);
  if (n == null) return null; // amount validation belongs elsewhere
  if (n > policy.maxLoanAmount) {
    return `Requested amount ₹${n.toLocaleString('en-IN')} is above the current maximum of ₹${policy.maxLoanAmount.toLocaleString('en-IN')}.`;
  }
  return null;
}

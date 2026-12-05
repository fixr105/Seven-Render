/**
 * Lending policy switches that live in the Config table, read at runtime (never hardcoded).
 *
 * Every switch here was previously decorative: the row existed and nothing honoured it.
 * A missing or unparseable row means "no policy" and the system behaves exactly as before.
 * The parsing itself lives in policyConfig.logic.ts; this file is only I/O and caching.
 */

import { airtableGet } from '../airtable/genericWebhooks.js';
import { defaultLogger } from '../../utils/logger.js';
import { OPEN_POLICY, policyFromRows, type PolicyConfig } from './policyConfig.logic.js';

export { loanAmountRejection, OPEN_POLICY } from './policyConfig.logic.js';
export type { PolicyConfig } from './policyConfig.logic.js';

const TTL_MS = 60_000;
let cache: { at: number; value: PolicyConfig } | null = null;

export async function loadPolicyConfig(force = false): Promise<PolicyConfig> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.value;
  let rows: Record<string, unknown>[] = [];
  try {
    rows = await airtableGet(
      'Config',
      "OR({key}='max_loan_amount',{key}='signing_enabled',{key}='ntc_allowed')",
      10
    );
  } catch (err) {
    defaultLogger.warn('policyConfig.read_failed', { error: (err as Error).message });
    // Unreachable config must never tighten policy.
    cache = { at: Date.now(), value: OPEN_POLICY };
    return OPEN_POLICY;
  }
  const value = policyFromRows(rows);
  cache = { at: Date.now(), value };
  return value;
}

export function __resetPolicyConfigCache(): void {
  cache = null;
}

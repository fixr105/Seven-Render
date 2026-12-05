/**
 * The one door to the Fintree toolbox. Backend only — the browser never calls it.
 * URL comes from Config `fintree_tools_url` at runtime (never hardcoded).
 * The toolbox already retries retryable codes (max 2) — no retry loop here.
 */

import { defaultLogger } from '../../utils/logger.js';
import { airtableGet, postJson } from '../airtable/genericWebhooks.js';
import { parseEnvelope, maskInput, type FintreeEnvelope, type FintreeTool } from './fintree.logic.js';

const TOOL_TIMEOUT_MS = 90_000;
const CONFIG_TTL_MS = 60_000;

export type FintreeConfig = {
  toolsUrl: string;
  productIds: string[];
  pollNextSteps: string[];
  defaultGpsCharges: number;
  defaultTenureMonths: number;
  /** Raw Fintree status/stage values that mean credit approved / rejected. Ops fills these after the first real file. */
  approvedStatuses: string[];
  rejectedStatuses: string[];
};

let cfgCache: { at: number; value: FintreeConfig } | null = null;

export async function loadFintreeConfig(force = false): Promise<FintreeConfig> {
  if (!force && cfgCache && Date.now() - cfgCache.at < CONFIG_TTL_MS) return cfgCache.value;
  const rows = await airtableGet(
    'Config',
    "OR({key}='fintree_tools_url',{key}='fintree_product_ids',{key}='fintree_poll_next_steps',{key}='fintree_gps_charges',{key}='fintree_default_tenure_months',{key}='fintree_approved_statuses',{key}='fintree_rejected_statuses')",
    10
  );
  const get = (k: string) => String(rows.find((r) => String(r.key ?? '').trim() === k)?.value ?? '').trim();
  const list = (v: string) => v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const value: FintreeConfig = {
    toolsUrl: get('fintree_tools_url'),
    productIds: list(get('fintree_product_ids')),
    pollNextSteps: list(get('fintree_poll_next_steps')).map((s) => s.toUpperCase()),
    defaultGpsCharges: Number(get('fintree_gps_charges')) || 0,
    defaultTenureMonths: Number(get('fintree_default_tenure_months')) || 0,
    approvedStatuses: list(get('fintree_approved_statuses')).map((s) => s.toUpperCase()),
    rejectedStatuses: list(get('fintree_rejected_statuses')).map((s) => s.toUpperCase()),
  };
  if (value.pollNextSteps.length === 0) {
    value.pollNextSteps = ['BORROWER_AADHAAR', 'BUREAU_IN_PROGRESS', 'BUREAU_RETRY', 'FINAL_VALIDATION_IN_PROGRESS'];
  }
  cfgCache = { at: Date.now(), value };
  return value;
}

export function __resetFintreeConfigCache(): void { cfgCache = null; }

export type ToolCaller = (tool: FintreeTool, input: Record<string, unknown>) => Promise<FintreeEnvelope>;

export const callFintreeTool: ToolCaller = async (tool, input) => {
  const cfg = await loadFintreeConfig();
  if (!cfg.toolsUrl) {
    return { success: false, tool, code: 'CONFIG_ERROR', user_message: 'Lender integration is not configured.', retryable: false };
  }
  const started = Date.now();
  let env: FintreeEnvelope;
  try {
    const raw = await postJson<unknown>(cfg.toolsUrl, { tool, input }, TOOL_TIMEOUT_MS);
    env = parseEnvelope(raw, tool);
  } catch (err) {
    env = { success: false, tool, code: 'NETWORK_ERROR', user_message: 'Could not reach the lender service. Please try again.', message: (err as Error).message, retryable: true };
  }
  const log = env.success ? defaultLogger.info.bind(defaultLogger) : defaultLogger.warn.bind(defaultLogger);
  log('fintree.tool', {
    tool, code: env.code, success: env.success, lan: env.lan ?? null, next_step: env.next_step ?? null,
    request_id: env.request_id ?? null, latency_ms: Date.now() - started, input: maskInput(input),
    ignored_fields: env.ignored_fields ?? [],
  });
  return env;
};

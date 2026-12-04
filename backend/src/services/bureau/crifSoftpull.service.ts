/**
 * CRIF soft pull — the one place the backend talks to the `crif_report_v1` tool.
 *
 * Rules enforced here (not in the browser, so a refresh can't bypass them):
 *  - at most ONE paid pull per PAN per `bureau_cache_days`; re-qualify reuses the cached row
 *  - a failed pull NEVER writes a Bureau Cache row
 *  - the Bureau Cache row carries the contract the wizard autofill and `getPricing` already read
 *  - checkpoints are scoped to Config `default_lender` so ENN ENN rules never judge a Fintree file
 */

import fetch from 'node-fetch';
import { lmsWebhook } from '../airtable/n8nEndpoints.js';
import { defaultLogger } from '../../utils/logger.js';
import { CibilChancesService } from '../config/cibilChances.service.js';
import type { LenderBreCheckpoint } from '../config/lenderBreCheckpoints.logic.js';
import {
  buildBureauCacheFields,
  buildErrorQualifyResponse,
  buildQualifyResponse,
  cacheRowIsFresh,
  cacheRowIsUsable,
  decideSoftpull,
  deriveFromCrif,
  qualifyResponseFromCacheRow,
  type CrifToolResponse,
  type QualifyResponseOut,
  type SoftpullInput,
} from './crifSoftpull.logic.js';

export const BUREAU_CACHE_TABLE = 'Bureau Cache';
export const CONFIG_TABLE = 'Config';
const CRIF_TOOL_PATH = 'crif_report_v1';
const CRIF_TIMEOUT_MS = 150_000;
const AIRTABLE_TIMEOUT_MS = 20_000;
const DEFAULT_CACHE_DAYS = 30;

export function engineBaseId(): string {
  return (
    process.env.AIRTABLE_BASE_ID?.trim() ||
    process.env.VITE_BASE_ID?.trim() ||
    'appzbyi8q7pJRl1cd'
  );
}

type AirtableGetResponse = { ok?: boolean; records?: Array<Record<string, unknown>>; error?: string };
type AirtableWriteResponse = { ok?: boolean; id?: string; error?: string };

async function postJson<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal as never,
    });
    const text = await res.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (data == null) throw new Error(`Non-JSON response (${res.status}) from ${url.split('/webhook/')[1] ?? url}`);
    return data as T;
  } finally {
    clearTimeout(timer);
  }
}

/** Flat or {fields} record → flat. The generic airtable_get returns flat rows. */
function flat(row: Record<string, unknown>): Record<string, unknown> {
  const f = row.fields;
  return f && typeof f === 'object' && !Array.isArray(f) ? { id: row.id, ...(f as Record<string, unknown>) } : row;
}

export async function airtableGet(table: string, filterFormula: string, max = 50): Promise<Record<string, unknown>[]> {
  const data = await postJson<AirtableGetResponse>(lmsWebhook('airtable_get'), {
    base_id: engineBaseId(),
    table,
    filter_formula: filterFormula,
    max,
  }, AIRTABLE_TIMEOUT_MS);
  if (data.ok === false) throw new Error(data.error || `airtable_get failed for ${table}`);
  return Array.isArray(data.records) ? data.records.map(flat) : [];
}

export async function airtableWrite(table: string, fields: Record<string, unknown>, recordId?: string): Promise<string | undefined> {
  const body: Record<string, unknown> = { base_id: engineBaseId(), table, fields };
  if (recordId) body.record_id = recordId;
  const data = await postJson<AirtableWriteResponse>(lmsWebhook('airtable_write'), body, AIRTABLE_TIMEOUT_MS);
  if (data.ok === false) throw new Error(data.error || `airtable_write failed for ${table}`);
  return data.id;
}

/* ---------- runtime config (never hardcoded) ---------- */

export type BureauConfig = {
  provider: string;
  cacheDays: number;
  defaultLender: string;
};

let configCache: { at: number; value: BureauConfig } | null = null;
const CONFIG_TTL_MS = 60_000;

export async function loadBureauConfig(force = false): Promise<BureauConfig> {
  if (!force && configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.value;
  const rows = await airtableGet(
    CONFIG_TABLE,
    "OR({key}='bureau_provider',{key}='bureau_cache_days',{key}='default_lender')",
    10
  );
  const get = (k: string) => String(rows.find((r) => String(r.key ?? '').trim() === k)?.value ?? '').trim();
  const days = Number(get('bureau_cache_days'));
  const value: BureauConfig = {
    provider: (get('bureau_provider') || 'experian').toLowerCase(),
    cacheDays: Number.isFinite(days) && days > 0 ? days : DEFAULT_CACHE_DAYS,
    defaultLender: get('default_lender'),
  };
  configCache = { at: Date.now(), value };
  return value;
}

/* ---------- checkpoints scoped to the lender ---------- */

async function lenderCheckpoints(defaultLender: string): Promise<{ rules: LenderBreCheckpoint[]; userIds: string[] | null }> {
  const all = await CibilChancesService.fetchActiveCheckpoints();
  if (!defaultLender) return { rules: all, userIds: null };
  const breRows = await CibilChancesService.fetchActiveRows();
  const userIds = breRows
    .filter((r) => r.lenderName.toLowerCase() === defaultLender.toLowerCase())
    .map((r) => r.userId)
    .filter(Boolean);
  const scoped = all.filter(
    (c) =>
      (c.lenderName && c.lenderName.toLowerCase() === defaultLender.toLowerCase()) ||
      (c.userId && userIds.includes(c.userId))
  );
  // If scoping matched nothing (misconfigured names), fail SAFE: use every rule rather than none.
  return scoped.length ? { rules: scoped, userIds } : { rules: all, userIds: null };
}

/* ---------- the pull ---------- */

export type SoftpullOptions = {
  /** Skip the cache and pull fresh. Only for an explicit human decision. */
  force?: boolean;
  now?: Date;
  /** Injected in tests. */
  callTool?: (payload: Record<string, unknown>) => Promise<CrifToolResponse>;
  getCache?: (pan: string) => Promise<Record<string, unknown>[]>;
  writeCache?: (fields: Record<string, unknown>) => Promise<string | undefined>;
  loadConfig?: () => Promise<BureauConfig>;
  loadCheckpoints?: (lender: string) => Promise<{ rules: LenderBreCheckpoint[]; userIds: string[] | null }>;
};

function normalizePan(v: string): string {
  return v.replace(/[\s-]/g, '').toUpperCase();
}

export async function runCrifSoftpull(input: SoftpullInput, opts: SoftpullOptions = {}): Promise<QualifyResponseOut> {
  const now = opts.now ?? new Date();
  const pan = normalizePan(input.pan);
  const cfg = await (opts.loadConfig ?? loadBureauConfig)();
  const { rules, userIds } = await (opts.loadCheckpoints ?? lenderCheckpoints)(cfg.defaultLender);

  // 1. Reuse a fresh, usable cached row — no second paid pull inside the window.
  if (!opts.force) {
    try {
      const rows = await (opts.getCache ?? ((p: string) => airtableGet(BUREAU_CACHE_TABLE, `{pan}='${p}'`, 20)))(pan);
      const usable = rows
        .filter((r) => normalizePan(String(r.pan ?? '')) === pan)
        .filter((r) => cacheRowIsUsable(r) && cacheRowIsFresh(r, cfg.cacheDays, now))
        .sort((a, b) => Date.parse(String(b.pulled_at ?? '')) - Date.parse(String(a.pulled_at ?? '')));
      if (usable[0]) {
        const fromCache = qualifyResponseFromCacheRow(usable[0], input, rules, userIds);
        if (fromCache) {
          defaultLogger.info('bureau.softpull.cache_hit', { pan: maskPan(pan), applicationId: input.applicationId });
          return fromCache;
        }
      }
    } catch (err) {
      // A cache read failure must not block a pull; it just costs a credit.
      defaultLogger.warn('bureau.softpull.cache_read_failed', { error: (err as Error).message });
    }
  }

  // 2. Live pull.
  let res: CrifToolResponse | null = null;
  try {
    res = await (opts.callTool ?? defaultCallTool)({
      Full_Name: input.fullName,
      Mobile_Number: input.mobile,
      PAN_Number: pan,
      Concent: 'Y',
    });
  } catch (err) {
    defaultLogger.error('bureau.softpull.network_error', { error: (err as Error).message, pan: maskPan(pan) });
    return buildErrorQualifyResponse(null, 'Could not reach the bureau service. Please try again.');
  }

  if (!res || res.ok !== true) {
    defaultLogger.warn('bureau.softpull.vendor_error', {
      pan: maskPan(pan), error_type: res?.error_type ?? null, credits_used: res?.credits_used ?? null,
    });
    // NO cache write on failure — this is the bug that poisoned 39 PANs.
    return buildErrorQualifyResponse(res, res?.error_message || 'Bureau check failed.');
  }

  // 3. Decide + persist (only on success).
  const derived = deriveFromCrif(res, input, now);
  const decision = decideSoftpull(derived, rules, userIds);
  const out = buildQualifyResponse(res, input, derived, decision, false);

  try {
    await (opts.writeCache ?? ((f: Record<string, unknown>) => airtableWrite(BUREAU_CACHE_TABLE, f)))(
      buildBureauCacheFields(res, input, derived, decision, engineBaseId(), now)
    );
  } catch (err) {
    // The decision is still valid; losing the cache row only risks a second pull later.
    defaultLogger.error('bureau.softpull.cache_write_failed', { error: (err as Error).message, pan: maskPan(pan) });
  }

  defaultLogger.info('bureau.softpull.done', {
    pan: maskPan(pan), pass: out.pass, is_ntc: out.is_ntc, score_type: out.score_type, credits_used: out.credits_used,
  });
  return out;
}

async function defaultCallTool(payload: Record<string, unknown>): Promise<CrifToolResponse> {
  return postJson<CrifToolResponse>(lmsWebhook(CRIF_TOOL_PATH), payload, CRIF_TIMEOUT_MS);
}

function maskPan(pan: string): string {
  return pan.length >= 10 ? `${pan.slice(0, 5)}XXXX${pan.slice(-1)}` : 'XXXXX';
}

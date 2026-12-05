/**
 * Generic Airtable read/write through the LMS n8n host (`airtable_get` / `airtable_write`).
 * One place for the base id, timeouts and envelope handling. Used by backend-owned
 * integrations (CRIF soft pull, Fintree) that persist into the project's own base.
 */

import fetch from 'node-fetch';
import { lmsWebhook } from './n8nEndpoints.js';

const AIRTABLE_TIMEOUT_MS = 20_000;

export function engineBaseId(): string {
  return (
    process.env.AIRTABLE_BASE_ID?.trim() ||
    process.env.VITE_BASE_ID?.trim() ||
    'appzbyi8q7pJRl1cd'
  );
}

export async function postJson<T>(url: string, body: unknown, timeoutMs: number): Promise<T> {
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

type AirtableGetResponse = { ok?: boolean; records?: Array<Record<string, unknown>>; error?: string };
type AirtableWriteResponse = { ok?: boolean; id?: string; error?: string };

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

/** Create (no recordId) or update (recordId). Resolves to the record id. */
export async function airtableWrite(table: string, fields: Record<string, unknown>, recordId?: string): Promise<string | undefined> {
  const body: Record<string, unknown> = { base_id: engineBaseId(), table, fields };
  if (recordId) body.record_id = recordId;
  const data = await postJson<AirtableWriteResponse>(lmsWebhook('airtable_write'), body, AIRTABLE_TIMEOUT_MS);
  if (data.ok === false) throw new Error(data.error || `airtable_write failed for ${table}`);
  return data.id ?? recordId;
}

/** Escape a value for use inside an Airtable formula string literal. */
export function formulaString(v: string): string {
  return `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

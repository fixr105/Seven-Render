/**
 * n8n Webhook Client
 * Handles GET and POST requests to n8n webhooks
 * 
 * GET webhooks use "Search records" nodes in n8n workflow
 * These return Airtable records in various formats that need parsing
 */

import fetch from 'node-fetch';
import { httpGet, httpPost } from '../../utils/httpClient.js';
import { n8nConfig } from '../../config/airtable.js';
import { N8nGetResponse, UserAccount } from '../../types/entities.js';
import { getWebhookUrl, TABLE_NAMES } from '../../config/webhookConfig.js';
import { cacheService } from './cache.service.js';
import { AIRTABLE_TABLE_NAMES, n8nEndpoints, getTableToGetWebhookPath, legacyWebhook } from './n8nEndpoints.js';
import { mapLoanStatusForAirtablePost } from '../../utils/loanApplicationAirtableStatus.js';
import {
  LOAN_APPLICATION_AIRTABLE_COLUMNS,
  packLoanApplicationFormData,
  resolveSelectFromFormData,
} from '../../utils/loanApplicationAirtableMapping.js';
import { resolveDocumentsFromFormData } from '../../utils/loanApplicationCoreFields.js';
import { normalizeRecords } from './recordNormalizer.service.js';
import { UpstreamTimeoutError } from '../../utils/errors.js';

const UPSTREAM_TIMEOUT_MS = 25_000;

interface PostDataOptions {
  strictWriteAck?: boolean;
  operationName?: string;
}

/** Thrown when a webhook returned HTTP 2xx but ack validation failed — must not retry POST (write may have succeeded). */
export class NonRetryableWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableWebhookError';
  }
}

function redactWebhookText(text: string): string {
  return text
    .replace(/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g, '[redacted]')
    .replace(/"(?:PIN|Password|password|Dealer PAN|Dealer Account Number)"\s*:\s*"[^"]*"/g, (match) => {
      const key = match.slice(0, match.indexOf(':'));
      return `${key}: "[redacted]"`;
    });
}

function redactWebhookPayload(data: Record<string, unknown>): Record<string, unknown> {
  const redacted = { ...data };
  for (const key of ['PIN', 'Password', 'password', 'Dealer PAN', 'Dealer Account Number']) {
    if (redacted[key]) redacted[key] = '[redacted]';
  }
  return redacted;
}

function hasWriteIdentifier(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  const directKeys = ['id', 'recordId', 'fileId', 'loanApplicationId', 'applicationId'];
  if (directKeys.some((key) => typeof record[key] === 'string' && String(record[key]).trim() !== '')) {
    return true;
  }
  if (record.data && hasWriteIdentifier(record.data)) return true;
  if (record.result && hasWriteIdentifier(record.result)) return true;
  if (Array.isArray(record.records) && record.records.length > 0) return true;
  return false;
}

function hasExplicitSuccess(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  return (
    record.success === true ||
    record.ok === true ||
    record.status === 'success' ||
    record.status === 'ok'
  );
}

function hasAsyncWorkflowAck(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  const message = String(record.message ?? record.statusMessage ?? '').toLowerCase();
  return (
    message.includes('workflow was started') ||
    message.includes('workflow started') ||
    message.includes('execution started')
  );
}

/**
 * n8n "Respond to Webhook" often returns minimal payloads that are still valid writes
 * (HTTP 2xx). Without this, strictWriteAck rejects and the API errors even when Airtable updated.
 */
function hasLenientN8nSuccessAck(payload: unknown): boolean {
  if (payload === null || payload === undefined) return false;
  if (Array.isArray(payload) && payload.length > 0) return true;
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const r = payload as Record<string, unknown>;
    if (Object.keys(r).length === 0) return true;
    const msg = r.message ?? r.msg;
    if (typeof msg === 'string' && msg.trim() !== '') return true;
  }
  return false;
}

/** Host + pathname only (no query/credentials) for Fly/stderr logs */
function sanitizeWebhookUrlForLog(webhookUrl: string): string {
  try {
    const u = new URL(webhookUrl);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return '[invalid_webhook_url]';
  }
}

function extractFileIdFromPayload(payload: Record<string, any>): string | undefined {
  const raw = payload?.['File ID'] ?? payload?.fileId;
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  return undefined;
}

/**
 * Type definitions for n8n webhook responses
 */

/**
 * Airtable record format (with fields property)
 * Format: { id, createdTime, fields: { Field1: value1, ... } }
 */
interface AirtableRecordFormat {
  id: string;
  createdTime?: string;
  fields: Record<string, any>;
}

/**
 * Flattened record format (fields directly on object)
 * Format: { id, createdTime, Field1: value1, Field2: value2, ... }
 */
interface FlattenedRecordFormat {
  id: string;
  createdTime?: string;
  [key: string]: any;
}

/**
 * n8n webhook response can be:
 * - Array of records (Airtable or flattened format)
 * - Single record object
 * - Object with nested arrays
 */
type N8nWebhookResponse = 
  | AirtableRecordFormat[]
  | FlattenedRecordFormat[]
  | AirtableRecordFormat
  | FlattenedRecordFormat
  | { records?: AirtableRecordFormat[] | FlattenedRecordFormat[] }
  | { data?: AirtableRecordFormat[] | FlattenedRecordFormat[] }
  | Record<string, AirtableRecordFormat[] | FlattenedRecordFormat[]>;

/**
 * Parsed record - normalized to flattened format with clean field names
 * 
 * All records from n8n GET webhooks are normalized to this format:
 * - Fields are directly on the object (not nested in 'fields' property)
 * - Field names match Airtable column names exactly
 * - id and createdTime are always present
 * 
 * Example:
 * {
 *   id: "rec123",
 *   createdTime: "2025-01-01T00:00:00.000Z",
 *   "File ID": "SF20250101001",
 *   "Client": "CL001",
 *   "Status": "pending_kam_review",
 *   ...
 * }
 */
export interface ParsedRecord {
  id: string;
  createdTime?: string;
  [key: string]: any;
}

/**
 * Type-safe parser for n8n GET webhook responses
 * Handles both Airtable format (with fields property) and flattened format
 */
class N8nResponseParser {
  /**
   * Check if record is in Airtable format (has fields property)
   */
  private isAirtableFormat(record: any): record is AirtableRecordFormat {
    return (
      typeof record === 'object' &&
      record !== null &&
      'id' in record &&
      'fields' in record &&
      typeof record.fields === 'object' &&
      record.fields !== null
    );
  }

  /**
   * Check if record is in flattened format (fields directly on object)
   */
  private isFlattenedFormat(record: any): record is FlattenedRecordFormat {
    return (
      typeof record === 'object' &&
      record !== null &&
      'id' in record &&
      !('fields' in record) &&
      Object.keys(record).length > 1 // Has more than just id
    );
  }

  /**
   * Normalize a record to flattened format
   * Converts Airtable format to flattened format
   */
  private normalizeRecord(record: any): ParsedRecord | null {
    if (!record || typeof record !== 'object' || !('id' in record)) {
      return null;
    }

    // Skip records with only id and createdTime (empty records)
    const keys = Object.keys(record).filter(k => k !== 'id' && k !== 'createdTime');
    if (keys.length === 0) {
      return null;
    }

    // Handle Airtable format: { id, createdTime, fields: {...} }
    if (this.isAirtableFormat(record)) {
      return {
        id: record.id,
        createdTime: record.createdTime,
        ...record.fields, // Spread fields to flatten
      };
    }

    // Handle flattened format: { id, createdTime, Field1: value1, ... }
    if (this.isFlattenedFormat(record)) {
      return {
        id: record.id,
        createdTime: record.createdTime,
        ...Object.fromEntries(
          Object.entries(record).filter(([key]) => key !== 'id' && key !== 'createdTime')
        ),
      };
    }

    // Unknown format, try to return as-is
    return record as ParsedRecord;
  }

  /**
   * Parse n8n webhook response and return array of normalized records
   * 
   * @param response - Raw response from n8n webhook
   * @returns Array of parsed records in flattened format
   */
  parse(response: N8nWebhookResponse): ParsedRecord[] {
    // Handle array of records
    if (Array.isArray(response)) {
      const parsed = response
        .map(record => this.normalizeRecord(record))
        .filter((record): record is ParsedRecord => record !== null);
      
      if (process.env.LOG_WEBHOOK_CALLS === 'true') {
        console.log(`[N8nResponseParser] Parsed ${parsed.length} records from array response`);
      }
      return parsed;
    }

    // Handle object with records/data property
    if (typeof response === 'object' && response !== null) {
      const responseObj = response as Record<string, any>;
      
      // Check for records property
      if ('records' in responseObj && Array.isArray(responseObj.records)) {
        const parsed = responseObj.records
          .map(record => this.normalizeRecord(record))
          .filter((record): record is ParsedRecord => record !== null);
        
        if (process.env.LOG_WEBHOOK_CALLS === 'true') {
          console.log(`[N8nResponseParser] Parsed ${parsed.length} records from records property`);
        }
        return parsed;
      }

      // Check for data property
      if ('data' in responseObj && Array.isArray(responseObj.data)) {
        const parsed = responseObj.data
          .map(record => this.normalizeRecord(record))
          .filter((record): record is ParsedRecord => record !== null);
        
        if (process.env.LOG_WEBHOOK_CALLS === 'true') {
          console.log(`[N8nResponseParser] Parsed ${parsed.length} records from data property`);
        }
        return parsed;
      }

      // Check if object has table-like structure (keys are table names with arrays)
      const arrayKeys = Object.keys(responseObj).filter(key => 
        Array.isArray(responseObj[key]) && responseObj[key].length > 0
      );
      
      if (arrayKeys.length > 0) {
        // This is likely a multi-table response, extract first array
        // (For single table webhooks, there should only be one array)
        const firstArray = responseObj[arrayKeys[0]];
        const parsed = firstArray
          .map((record: any) => this.normalizeRecord(record))
          .filter((record: ParsedRecord | null): record is ParsedRecord => record !== null);
        
        if (process.env.LOG_WEBHOOK_CALLS === 'true') {
          console.log(`[N8nResponseParser] Parsed ${parsed.length} records from table key: ${arrayKeys[0]}`);
        }
        return parsed;
      }

      // Handle single record object
      const normalized = this.normalizeRecord(responseObj);
      if (normalized) {
        if (process.env.LOG_WEBHOOK_CALLS === 'true') {
          console.log(`[N8nResponseParser] Parsed single record`);
        }
        return [normalized];
      }
    }

    // Unknown format, return empty array
    if (process.env.LOG_WEBHOOK_CALLS === 'true') {
      console.warn(`[N8nResponseParser] Unknown response format, returning empty array`);
    }
    return [];
  }
}

// Singleton parser instance
const responseParser = new N8nResponseParser();

let _warnedNbfcPostUrlMissing = false;

function kycVerifiedText(value: unknown): 'TRUE' | 'FALSE' {
  if (value === true || value === 'TRUE' || value === 'true' || value === 'True') return 'TRUE';
  return 'FALSE';
}

export class N8nClient {
  /**
   * Fetch data from a single table webhook
   * Uses caching to prevent excessive webhook executions
   * 
   * This method calls n8n "Search records" webhooks which return Airtable records.
   * The response is parsed using N8nResponseParser to handle different formats:
   * - Airtable format: { id, createdTime, fields: {...} }
   * - Flattened format: { id, createdTime, Field1: value1, ... }
   * - Array of records
   * - Single record object
   * 
   * @param tableName - Name of the table to fetch (must match webhookConfig.ts)
   * @param useCache - Whether to use cache (default: true)
   * @param cacheTTL - Cache TTL in milliseconds (default: 60 seconds)
   * @returns Array of parsed records in flattened format with clean field names
   * 
   * Webhook Mapping:
   * - GET → /webhook/{tablePath} → Airtable: {tableName}
   * - See WEBHOOK_MAPPING_TABLE.md for complete mapping
   */
  async fetchTable(tableName: string, useCache: boolean = true, cacheTTL?: number, timeoutMs: number = 5000): Promise<ParsedRecord[]> {
    console.log(`[fetchTable] START - Table: ${tableName}, useCache: ${useCache}, timeoutMs: ${timeoutMs}`);
    const cacheKey = `table:${tableName}`;
    
    // Check cache first
    if (useCache) {
      const cached = cacheService.get<ParsedRecord[]>(cacheKey);
      if (cached !== null) {
        // Log when cache prevents webhook call (always log to verify GET webhooks are not triggered)
        console.log(`📦 [CACHE HIT] Using cached data for ${tableName} (${cached.length} records) - GET webhook NOT called`);
        return cached;
      }
      console.log(`[fetchTable] No cache found for ${tableName}, will fetch from webhook`);
    }

    const url = getWebhookUrl(tableName);
    console.log(`[fetchTable] Webhook URL for ${tableName}: ${url || 'NULL - NO URL CONFIGURED'}`);
    if (!url) {
      // Always log this error - it's critical for debugging production issues
      console.error(`❌ [fetchTable] No webhook URL configured for table: ${tableName}`);
      console.error(`❌ [fetchTable] This means the webhook will NOT be called and empty array will be returned`);
      return [];
    }

    try {
      // Add timeout support to prevent hanging requests
      const controller = new AbortController();
      const effectiveTimeoutMs = Math.min(timeoutMs, UPSTREAM_TIMEOUT_MS);
      const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
          signal: controller.signal,
        });
        
        clearTimeout(timeoutId);

        if (!response.ok) {
          throw new Error(`Webhook failed for ${tableName}: ${response.status} ${response.statusText}`);
        }

        // n8n may return 200 with empty body; avoid response.json() throwing "Unexpected end of JSON input"
        const text = await response.text();
        let rawData: any = {};
        const trimmed = (text || '').trim();
        if (trimmed) {
          try {
            rawData = JSON.parse(trimmed);
          } catch {
            console.warn(`[fetchTable] Invalid JSON from ${tableName} webhook, treating as empty`);
          }
        } else {
          console.warn(`[fetchTable] Empty response body from ${tableName} webhook (status 200), treating as empty`);
        }

        // Use type-safe parser to handle n8n response format
        // Parser handles: Airtable format, flattened format, arrays, single records
        const parsed = responseParser.parse(rawData as N8nWebhookResponse);
        // Normalize field variants and booleans for consistent consumption
        const records = normalizeRecords(parsed, tableName);

        // Always log successful webhook fetches
        console.log(`✅ [WEBHOOK SUCCESS] Fetched and parsed ${records.length} records from ${tableName} webhook`);

        // Never freeze an empty or timed-out read. A later miss can still serve getStale.
        if (records.length > 0) {
          cacheService.set(cacheKey, records, cacheTTL);
        }

        return records;
      } catch (fetchError: any) {
        clearTimeout(timeoutId);
        const stale = cacheService.getStale<ParsedRecord[]>(cacheKey);
        if (stale && stale.length > 0) {
          console.error(`⏱️ [fetchTable] Serving stale ${tableName} cache (${stale.length} records)`);
          return stale;
        }
        if (fetchError.name === 'AbortError') {
          console.error(`⏱️ [fetchTable] Webhook timeout for ${tableName} after ${effectiveTimeoutMs}ms`);
          console.error(`⏱️ [fetchTable] Webhook URL: ${url}`);
          throw new UpstreamTimeoutError();
        }
        console.error(`❌ [fetchTable] Fetch error for ${tableName}:`, fetchError.message);
        console.error(`❌ [fetchTable] Webhook URL: ${url}`);
        return [];
      }
    } catch (error) {
      if (error instanceof UpstreamTimeoutError || (error instanceof Error && error.name === 'UpstreamTimeoutError')) {
        throw error;
      }
      const stale = cacheService.getStale<ParsedRecord[]>(cacheKey);
      if (stale && stale.length > 0) return stale;
      console.error(`❌ [fetchTable] Error fetching ${tableName}:`, error);
      console.error(`❌ [fetchTable] Error details:`, {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        url: url || 'NO URL',
        tableName,
      });
      return [];
    }
  }

  /**
   * Fetch multiple tables in parallel
   * All tables are parsed using the standardized parser
   * 
   * @param tableNames - Array of table names to fetch (must match webhookConfig.ts)
   * @returns Object with table names as keys and arrays of parsed records as values
   */
  async fetchMultipleTables(tableNames: string[]): Promise<Record<string, ParsedRecord[]>> {
    // Validate table names
    const invalidTables = tableNames.filter(t => !TABLE_NAMES.includes(t));
    if (invalidTables.length > 0) {
      console.warn(`[fetchMultipleTables] Invalid table names: ${invalidTables.join(', ')}`);
    }

    const validTables = tableNames.filter(t => TABLE_NAMES.includes(t));
    
    // Fetch all tables in parallel using standardized parser
    const fetchPromises = validTables.map(async (tableName) => {
      try {
        const data = await this.fetchTable(tableName);
        return { tableName, data, error: null };
      } catch (error: any) {
        console.error(`[fetchMultipleTables] Failed to fetch ${tableName}:`, error);
        return { tableName, data: [] as ParsedRecord[], error: error.message };
      }
    });

    const results = await Promise.all(fetchPromises);
    
    // Build result object with type-safe parsed records
    const result: Record<string, ParsedRecord[]> = {};
    results.forEach(({ tableName, data, error }) => {
      if (error) {
        console.error(`[fetchMultipleTables] Error fetching ${tableName}: ${error}`);
        result[tableName] = [];
      } else {
        result[tableName] = data;
      }
    });

    return result;
  }


  /**
   * GET User Accounts directly from dedicated webhook
   * This is used specifically for login/authentication
   * Loads only once and waits for response
   * Includes timeout to prevent Vercel function timeouts
   */
  async getUserAccounts(timeoutMs: number = 5000): Promise<UserAccount[]> {
    const effectiveTimeoutMs = Math.min(timeoutMs, UPSTREAM_TIMEOUT_MS);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    try {
      const webhookUrl = n8nConfig.getUserAccountsUrl;
      console.log(`[getUserAccounts] Fetching user accounts with ${timeoutMs}ms timeout`);
      console.log(`[getUserAccounts] Webhook URL: ${webhookUrl}`);
      const startTime = Date.now();
      
      // Wrap entire fetch + JSON parsing in Promise.race to ensure timeout works
      const fetchPromise = (async () => {
        console.log(`[getUserAccounts] Making GET request to: ${webhookUrl}`);
        const response = await fetch(webhookUrl, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
          signal: controller.signal,
        });

        const fetchDuration = Date.now() - startTime;
        console.log(`[getUserAccounts] Fetch completed in ${fetchDuration}ms, status: ${response.status}`);

        if (!response.ok) {
          throw new Error(`User Accounts webhook failed: ${response.status} ${response.statusText}`);
        }

        // n8n may return 200 with empty body; avoid response.json() throwing "Unexpected end of JSON input"
        const jsonStartTime = Date.now();
        const text = await response.text();
        const jsonDuration = Date.now() - jsonStartTime;
        console.log(`[getUserAccounts] Response body read in ${jsonDuration}ms`);
        const trimmed = (text || '').trim();
        if (!trimmed) {
          console.warn('[getUserAccounts] Empty response body (status 200), returning no users');
          return [];
        }
        let jsonData: any;
        try {
          jsonData = JSON.parse(trimmed);
        } catch (e) {
          console.warn('[getUserAccounts] Invalid JSON from webhook, returning no users:', (e as Error).message);
          return [];
        }
        return jsonData;
      })();

      const timeoutPromise = new Promise((_, reject) => 
        setTimeout(() => {
          controller.abort();
          reject(new UpstreamTimeoutError());
        }, effectiveTimeoutMs)
      );

      const data = await Promise.race([fetchPromise, timeoutPromise]) as any;
      clearTimeout(timeoutId);
      const totalDuration = Date.now() - startTime;
      console.log(`[getUserAccounts] Total duration: ${totalDuration}ms, returned ${Array.isArray(data) ? data.length : 'non-array'} records`);
      
      let rawArray: any[] = [];
      if (Array.isArray(data)) {
        rawArray = data;
      } else if (typeof data === 'object' && data !== null && 'User Accounts' in data) {
        const userAccountsData = (data as Record<string, any>)['User Accounts'];
        rawArray = Array.isArray(userAccountsData) ? userAccountsData : [];
      } else {
        console.warn('Unexpected response format from User Accounts webhook');
        return [];
      }

      // Normalize: support (1) Airtable nested fields, (2) flattened format with PIN or Password
      return rawArray.map((item: any): UserAccount => {
        if (item && typeof item.fields === 'object' && item.fields !== null) {
          return {
            id: item.id ?? '',
            createdTime: item.createdTime,
            Username: item.fields.Username ?? item.fields.username ?? '',
            Password: item.fields.Password ?? item.fields.password ?? item.fields.PIN ?? item.fields.pin ?? '',
            Role: item.fields.Role ?? item.fields.role ?? 'client',
            'Associated Profile': item.fields['Associated Profile'],
            'Last Login': item.fields['Last Login'],
            'Account Status': item.fields['Account Status'] ?? 'Active',
            client_ID: item.fields.client_ID ?? item.fields['client_ID'] ?? '',
          };
        }
        // Flattened format (n8n may return Username, PIN, Role at top level)
        const password = item.Password ?? item.password ?? item.PIN ?? item.pin ?? '';
        return {
          id: item.id ?? '',
          createdTime: item.createdTime,
          Username: item.Username ?? item.username ?? '',
          Password: password,
          Role: item.Role ?? item.role ?? 'client',
          'Associated Profile': item['Associated Profile'],
          'Last Login': item['Last Login'],
          'Account Status': item['Account Status'] ?? 'Active',
          client_ID: item.client_ID ?? item['client_ID'] ?? '',
        };
      });
    } catch (error: any) {
      clearTimeout(timeoutId);
      if (error instanceof UpstreamTimeoutError || error.name === 'AbortError' || error.message?.includes('timed out') || error.message?.includes('timeout')) {
        throw new UpstreamTimeoutError();
      }
      console.error('Error fetching User Accounts from dedicated webhook:', error);
      throw error;
    }
  }

  /**
   * Invalidate cache for a specific table
   * Only invalidates if the table name is valid and cache exists
   */
  invalidateCache(tableName: string): void {
    if (!tableName || tableName.trim() === '') {
      return; // Don't invalidate if table name is empty
    }
    const cacheKey = `table:${tableName}`;
    const hadCache = cacheService.get(cacheKey) !== null;
    cacheService.clear(cacheKey);
    // Only log if cache actually existed
    if (hadCache && process.env.LOG_CACHE_INVALIDATION === 'true') {
      console.log(`🗑️  Cache invalidated for ${tableName}`);
    }
  }

  /**
   * Invalidate cache for multiple tables
   */
  invalidateCacheMultiple(tableNames: string[]): void {
    tableNames.forEach(tableName => this.invalidateCache(tableName));
  }

  /**
   * POST data to n8n webhook
   * This will invalidate relevant caches after successful POST
   */
  async postData(
    webhookUrl: string,
    data: Record<string, any>,
    retries: number = 3,
    options: PostDataOptions = {}
  ): Promise<any> {
    let lastError: Error | null = null;
    const strictWriteAck = options.strictWriteAck === true;
    const operationName = options.operationName || 'webhook POST';
    
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        // stderr: visible in Fly and other hosts that prioritize stderr over stdout console.log
        console.error(
          JSON.stringify({
            event: 'n8n_webhook_post_start',
            operation: operationName,
            attempt,
            retries,
            webhook: sanitizeWebhookUrlForLog(webhookUrl),
            fileId: extractFileIdFromPayload(data) ?? null,
          })
        );

        console.log(`[postData] Posting to webhook: ${webhookUrl} (attempt ${attempt}/${retries})`);
        console.log(`[postData] Data:`, JSON.stringify(redactWebhookPayload(data), null, 2));
        
        // Add timeout to prevent hanging requests (55 seconds)
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
        
        try {
          const response = await fetch(webhookUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(data),
            signal: controller.signal,
          });

          clearTimeout(timeoutId);
          const responseText = await response.text();
          console.log(`[postData] Response status: ${response.status} ${response.statusText}`);
          console.log(`[postData] Response body: ${redactWebhookText(responseText).substring(0, 500)}`);

          if (!response.ok) {
            const errorMessage = `n8n POST webhook failed: ${response.status} ${response.statusText}. Response: ${responseText}`;
            console.error(`[postData] ${errorMessage}`);
            
            // Retry on 5xx errors or network issues
            if (response.status >= 500 || response.status === 0) {
              throw new Error(errorMessage);
            }
            // Don't retry on 4xx errors (client errors)
            throw new NonRetryableWebhookError(errorMessage);
          }
          
          // Handle empty response
          if (responseText.trim() === '') {
            if (strictWriteAck) {
              throw new NonRetryableWebhookError(`${operationName} failed: empty response from webhook`);
            }
            console.log('[postData] Empty response received, treating as success');
            // Return a proper success object that can be serialized
            return { success: true, message: 'Data posted successfully', data: null };
          }

          // Try to parse JSON response
          try {
            const parsed = JSON.parse(responseText);
            console.log('[postData] Successfully parsed JSON response:', typeof parsed);
            // Ensure we always return an object (not null or undefined)
            if (parsed === null || parsed === undefined) {
              if (strictWriteAck) {
                throw new NonRetryableWebhookError(`${operationName} failed: webhook returned null/undefined payload`);
              }
              return { success: true, message: 'Data posted successfully', data: null };
            }
            if (strictWriteAck && parsed.success === false) {
              throw new NonRetryableWebhookError(
                `${operationName} failed: ${parsed.error || parsed.message || 'webhook reported success=false'}`
              );
            }
            if (
              strictWriteAck &&
              !hasExplicitSuccess(parsed) &&
              !hasWriteIdentifier(parsed) &&
              !hasAsyncWorkflowAck(parsed) &&
              !hasLenientN8nSuccessAck(parsed)
            ) {
              throw new NonRetryableWebhookError(
                `${operationName} failed: webhook response missing explicit success, created record identifier, or async workflow acknowledgement`
              );
            }
            return parsed;
          } catch (parseError: any) {
            if (strictWriteAck && parseError instanceof Error && parseError.name !== 'SyntaxError') {
              throw parseError;
            }
            if (strictWriteAck) {
              throw new NonRetryableWebhookError(`${operationName} failed: webhook returned non-JSON response`);
            }
            console.warn('[postData] Response is not JSON, returning as text');
            console.warn('[postData] Response text:', responseText.substring(0, 200));
            // Return a proper object structure
            return { success: true, message: 'Data posted successfully', data: { raw: responseText }, status: response.status };
          }
        } catch (fetchError: any) {
          clearTimeout(timeoutId);
          if (fetchError.name === 'AbortError') {
            throw new UpstreamTimeoutError();
          }
          throw fetchError;
        }
      } catch (error: any) {
        lastError = error;
        console.error(`[postData] Attempt ${attempt} failed:`, error.message);

        if (error instanceof NonRetryableWebhookError || error instanceof UpstreamTimeoutError) {
          throw error;
        }
        
        // If this is the last attempt, throw the error
        if (attempt === retries) {
          console.error(`[postData] All ${retries} attempts failed for ${webhookUrl}`);
          console.error(
            JSON.stringify({
              event: 'n8n_webhook_post_failed',
              operation: operationName,
              attempts: retries,
              webhook: sanitizeWebhookUrlForLog(webhookUrl),
              fileId: extractFileIdFromPayload(data) ?? null,
              error: error instanceof Error ? error.message : String(error),
            })
          );
          throw error;
        }
        
        // Wait before retrying (exponential backoff)
        const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000); // Max 5 seconds
        console.log(`[postData] Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    
    // Should never reach here, but just in case
    throw lastError || new Error('Failed to post data after all retries');
  }

  /**
   * Send PATCH or DELETE request to n8n webhook.
   */
  private async requestWebhook(
    method: 'PATCH' | 'DELETE',
    webhookUrl: string,
    data?: Record<string, any>
  ): Promise<any> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const response = await fetch(webhookUrl, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const responseText = await response.text();
      if (!response.ok) {
        throw new Error(`n8n ${method} webhook failed: ${response.status} ${response.statusText}. Response: ${responseText}`);
      }
      if (responseText.trim() === '') return { success: true };
      try {
        return JSON.parse(responseText);
      } catch {
        return { success: true, raw: responseText };
      }
    } catch (e: any) {
      clearTimeout(timeoutId);
      if (e?.name === 'AbortError') throw new UpstreamTimeoutError();
      throw e;
    }
  }

  /**
   * POST a link to the link webhook (e.g. document/share URL).
   * Payload: { file: string }
   */
  async postLink(link: string): Promise<any> {
    return this.postData(n8nConfig.postLinkUrl, { file: link });
  }

  // Specific POST methods for each webhook
  async postAdminActivityLog(data: Record<string, any>) {
    return this.postData(n8nConfig.postLogUrl, data);
  }

  /**
   * @deprecated Client Form Mapping is deprecated. Form config now uses Form Link + Record Titles.
   */
  async postClientFormMapping(data: Record<string, any>) {
    console.log('[postClientFormMapping] Starting POST to Client Form Mapping webhook');
    console.log('[postClientFormMapping] Webhook URL:', n8nConfig.postClientFormMappingUrl);
    console.log('[postClientFormMapping] Data:', JSON.stringify(data, null, 2));
    
    try {
      const result = await this.postData(n8nConfig.postClientFormMappingUrl, data);
      console.log('[postClientFormMapping] Webhook response:', JSON.stringify(result, null, 2));
      
      // Invalidate cache for Client Form Mapping and related tables
      this.invalidateCache('Client Form Mapping');
      this.invalidateCache('Form Categories');
      this.invalidateCache('Form Fields');
      
      console.log('[postClientFormMapping] Cache invalidated, returning result');
      return result;
    } catch (error: any) {
      console.error('[postClientFormMapping] Error posting to webhook:', error.message);
      console.error('[postClientFormMapping] Error stack:', error.stack);
      throw error;
    }
  }

  async postCommissionLedger(data: Record<string, any>) {
    const result = await this.postData(n8nConfig.postCommissionLedgerUrl, data);
    // Invalidate cache for Commission Ledger
    this.invalidateCache('Commission Ledger');
    return result;
  }

  async postCreditTeamUser(data: Record<string, any>) {
    // Validate email if provided
    const email = data['Email'] || data.Email || '';
    if (email && !this.isValidEmail(email)) {
      throw new Error(`Invalid email format in Credit Team Users: "${email}". Email must be a valid email address.`);
    }
    // Ensure exact fields are sent to CREDITTEAMUSERS webhook
    const creditUserData = {
      id: data.id, // for matching
      'Credit User ID': data['Credit User ID'] || data.id,
      'Name': data['Name'] || data.Name || '',
      'Email': data['Email'] || data.Email || '',
      'Phone': data['Phone'] || data.Phone || '',
      'Role': data['Role'] || data.Role || 'credit_team',
      'Status': data['Status'] || data.Status || 'Active',
    };
    const result = await this.postData(n8nConfig.postCreditTeamUsersUrl, creditUserData);
    // Invalidate cache for Credit Team Users
    this.invalidateCache('Credit Team Users');
    return result;
  }

  async postDailySummary(data: Record<string, any>) {
    // Ensure only exact fields are sent to DAILYSUMMARY webhook
    // Only send: id, Report Date, Summary Content, Generated Timestamp, Delivered To
    let deliveredTo = data['Delivered To'] || data.deliveredTo || '';
    
    // Convert array to comma-separated string if needed
    if (Array.isArray(deliveredTo)) {
      deliveredTo = deliveredTo.join(', ');
    }
    
    const dailySummaryData = {
      id: data.id, // for matching
      'Report Date': data['Report Date'] || data.reportDate || '',
      'Summary Content': data['Summary Content'] || data.summaryContent || '',
      'Generated Timestamp': data['Generated Timestamp'] || data.generatedTimestamp || new Date().toISOString(),
      'Delivered To': deliveredTo,
      'Generated By': data['Generated By'] || data.generatedBy || '',
      Scope: data.Scope || data.scope || '',
    };
    const result = await this.postData(n8nConfig.postDailySummaryUrl, dailySummaryData);
    // Invalidate cache for Daily Summary Report
    this.invalidateCache('Daily Summary Report');
    return result;
  }

  /**
   * POST Email via n8n webhook (Outlook Send a message)
   * 
   * Webhook Path: /webhook/email
   * Used for sending daily summary reports to management
   * 
   * Expected payload format:
   * {
   *   to: string | string[], // Email recipient(s)
   *   subject: string,
   *   body: string, // HTML or plain text
   *   cc?: string | string[],
   *   bcc?: string | string[],
   * }
   */
  async postEmail(data: {
    to: string | string[];
    subject: string;
    body: string;
    cc?: string | string[];
    bcc?: string | string[];
  }): Promise<any> {
    const emailData = {
      to: Array.isArray(data.to) ? data.to.join(', ') : data.to,
      subject: data.subject,
      body: data.body,
      cc: data.cc ? (Array.isArray(data.cc) ? data.cc.join(', ') : data.cc) : '',
      bcc: data.bcc ? (Array.isArray(data.bcc) ? data.bcc.join(', ') : data.bcc) : '',
    };
    
    return this.postData(n8nConfig.postEmailUrl, emailData);
  }

  async postFileAuditLog(data: Record<string, any>) {
    // Ensure only exact fields are sent to Fileauditinglog webhook
    // Only send: id, Log Entry ID, File, Timestamp, Actor, Action/Event Type, Details/Message, Target User/Role, Resolved
    const fileAuditLogData = {
      id: data.id, // for matching
      'Log Entry ID': data['Log Entry ID'] || data.logEntryId || data.id,
      'File': data['File'] || data.file || '',
      'Timestamp': data['Timestamp'] || data.timestamp || new Date().toISOString(),
      'Actor': data['Actor'] || data.actor || '',
      'Action/Event Type': data['Action/Event Type'] || data.actionEventType || '',
      'Details/Message': data['Details/Message'] || data.detailsMessage || '',
      'Target User/Role': data['Target User/Role'] || data.targetUserRole || '',
      'Resolved': data['Resolved'] || data.resolved || 'False',
    };
    const result = await this.postData(n8nConfig.postFileAuditLogUrl, fileAuditLogData);
    // Invalidate cache for File Auditing Log
    this.invalidateCache('File Auditing Log');
    return result;
  }

  /**
   * @deprecated Form Categories is deprecated. Form config now uses Form Link + Record Titles.
   */
  async postFormCategory(data: Record<string, any>) {
    // Ensure only exact fields are sent to FormCategory webhook
    // Only send: id, Category ID, Category Name, Description, Display Order, Active
    const formCategoryData = {
      id: data.id, // for matching
      'Category ID': data['Category ID'] || data.categoryId || data.id,
      'Category Name': data['Category Name'] || data.categoryName || '',
      'Description': data['Description'] || data.description || '',
      'Display Order': data['Display Order'] || data.displayOrder || '0',
      'Active': data['Active'] || data.active || 'True',
    };
    const result = await this.postData(n8nConfig.postFormCategoryUrl, formCategoryData);
    // Invalidate cache for Form Categories and related tables
    this.invalidateCache('Form Categories');
    this.invalidateCache('Client Form Mapping');
    return result;
  }

  /**
   * @deprecated Form Fields is deprecated. Form config now uses Form Link + Record Titles.
   */
  async postFormField(data: Record<string, any>) {
    // Ensure only exact fields are sent to FormFields webhook
    // Only send: id, Field ID, Category, Field Label, Field Type, Field Placeholder, Field Options, Is Mandatory, Display Order, Active
    const formFieldData = {
      id: data.id, // for matching
      'Field ID': data['Field ID'] || data.fieldId || data.id,
      'Category': data['Category'] || data.category || '',
      'Field Label': data['Field Label'] || data.fieldLabel || '',
      'Field Type': data['Field Type'] || data.fieldType || '',
      'Field Placeholder': data['Field Placeholder'] || data.fieldPlaceholder || '',
      'Field Options': data['Field Options'] || data.fieldOptions || '',
      'Is Mandatory': data['Is Mandatory'] || data.isMandatory || 'False',
      'Display Order': data['Display Order'] || data.displayOrder || '0',
      'Active': data['Active'] || data.active || 'True',
    };
    const result = await this.postData(n8nConfig.postFormFieldsUrl, formFieldData);
    // Invalidate cache for Form Fields and related tables
    this.invalidateCache('Form Fields');
    this.invalidateCache('Form Categories');
    return result;
  }

  /**
   * POST Form Link row (Client ID, Form link, Product ID, Mapping ID)
   * Used by Form Configuration page for simple form config.
   */
  async postFormLink(data: Record<string, any>) {
    const formLinkData = {
      id: data.id,
      'Client ID': data['Client ID'] || data.clientId || '',
      'Form link': data['Form link'] || data.formLink || '',
      'Product ID': data['Product ID'] || data.productId || '',
      'Mapping ID': data['Mapping ID'] || data.mappingId || '',
    };
    const result = await this.postData(n8nConfig.postFormLinkUrl, formLinkData);
    this.invalidateCache('Form Link');
    return result;
  }

  /**
   * POST Record Title row (Mapping ID, Record Title, Display Order, Is Required)
   * Used by Form Configuration page for simple form config.
   */
  async postRecordTitle(data: Record<string, any>) {
    const isRequired = data['Is Required'] ?? data.isRequired ?? false;
    const recordTitleData = {
      id: data.id,
      'Mapping ID': data['Mapping ID'] || data.mappingId || '',
      'Record Title': data['Record Title'] || data.recordTitle || '',
      'Display Order': data['Display Order'] ?? data.displayOrder ?? 0,
      'Is Required': isRequired === true || isRequired === 'True' || String(isRequired).toLowerCase() === 'true',
    };
    const result = await this.postData(n8nConfig.postRecordTitlesUrl, recordTitleData);
    this.invalidateCache('Record Titles');
    return result;
  }

  /**
   * PATCH Form Link row (update existing record; requires id).
   */
  async patchFormLink(data: Record<string, any>) {
    const id = data.id ?? data['id'];
    if (!id) throw new Error('Form Link id is required for PATCH');
    const payload = {
      id,
      'Client ID': data['Client ID'] ?? data.clientId ?? '',
      'Form link': data['Form link'] ?? data.formLink ?? '',
      'Product ID': data['Product ID'] ?? data.productId ?? '',
      'Mapping ID': data['Mapping ID'] ?? data.mappingId ?? '',
    };
    const result = await this.requestWebhook('PATCH', n8nConfig.patchFormLinkUrl, payload);
    this.invalidateCache('Form Link');
    return result;
  }

  /**
   * DELETE Form Link row (requires id).
   */
  async deleteFormLink(id: string) {
    const result = await this.requestWebhook('DELETE', n8nConfig.deleteFormLinkUrl, { id });
    this.invalidateCache('Form Link');
    return result;
  }

  /**
   * PATCH Record Title row (update existing record; requires id).
   */
  async patchRecordTitle(data: Record<string, any>) {
    const id = data.id ?? data['id'];
    if (!id) throw new Error('Record Title id is required for PATCH');
    const isRequired = data['Is Required'] ?? data.isRequired ?? false;
    const payload = {
      id,
      'Mapping ID': data['Mapping ID'] ?? data.mappingId ?? '',
      'Record Title': data['Record Title'] ?? data.recordTitle ?? '',
      'Display Order': data['Display Order'] ?? data.displayOrder ?? 0,
      'Is Required': isRequired === true || isRequired === 'True' || String(isRequired).toLowerCase() === 'true',
    };
    const result = await this.requestWebhook('PATCH', n8nConfig.patchRecordTitlesUrl, payload);
    this.invalidateCache('Record Titles');
    return result;
  }

  /**
   * DELETE Record Title row (requires id).
   */
  async deleteRecordTitle(id: string) {
    const result = await this.requestWebhook('DELETE', n8nConfig.deleteRecordTitlesUrl, { id });
    this.invalidateCache('Record Titles');
    return result;
  }

  /**
   * POST Product Document row (Product ID, Record Title, Display Order, Is Required).
   * Used by Form Configuration page for product-centric form config.
   */
  async postProductDocument(data: Record<string, any>) {
    const isRequired = data['Is Required'] ?? data.isRequired ?? false;
    const productDocumentData = {
      id: data.id,
      'Product ID': data['Product ID'] || data.productId || '',
      'Record Title': data['Record Title'] || data.recordTitle || '',
      'Display Order': data['Display Order'] ?? data.displayOrder ?? 0,
      'Is Required': isRequired === true || isRequired === 'True' || String(isRequired).toLowerCase() === 'true',
    };
    const result = await this.postData(n8nConfig.postProductDocumentsUrl, productDocumentData);
    this.invalidateCache('Product Documents');
    return result;
  }

  /**
   * PATCH Product Document row (update existing record; requires id).
   */
  async patchProductDocument(data: Record<string, any>) {
    const id = data.id ?? data['id'];
    if (!id) throw new Error('Product Document id is required for PATCH');
    const isRequired = data['Is Required'] ?? data.isRequired ?? false;
    const payload = {
      id,
      'Product ID': data['Product ID'] ?? data.productId ?? '',
      'Record Title': data['Record Title'] ?? data.recordTitle ?? '',
      'Display Order': data['Display Order'] ?? data.displayOrder ?? 0,
      'Is Required': isRequired === true || isRequired === 'True' || String(isRequired).toLowerCase() === 'true',
    };
    const result = await this.requestWebhook('PATCH', n8nConfig.patchProductDocumentsUrl, payload);
    this.invalidateCache('Product Documents');
    return result;
  }

  /**
   * DELETE Product Document row (requires id).
   */
  async deleteProductDocument(id: string) {
    const result = await this.requestWebhook('DELETE', n8nConfig.deleteProductDocumentsUrl, { id });
    this.invalidateCache('Product Documents');
    return result;
  }

  /**
   * Validate email format
   */
  private isValidEmail(email: string): boolean {
    if (!email || typeof email !== 'string') return false;
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email.trim());
  }

  async postKamUser(data: Record<string, any>) {
    // Validate email if provided
    const email = data['Email'] || data.Email || '';
    if (email && !this.isValidEmail(email)) {
      throw new Error(`Invalid email format in KAM Users: "${email}". Email must be a valid email address.`);
    }
    const result = await this.postData(n8nConfig.postKamUsersUrl, data);
    // Invalidate cache for KAM Users
    this.invalidateCache('KAM Users');
    return result;
  }

  /**
   * Build the loan application payload for POST /webhook/loanapplications.
   * Fixed format and key order for n8n mapping. Always send all keys so n8n receives a consistent structure.
   * Used by postLoanApplication and by the AI summary big-brain-bro webhook.
   *
   * N8N workflow upserts by "File ID": when File ID is new, Airtable creates a record; when it exists, n8n updates that row.
   * Re-import SEVEN-DASHBOARD(2).json if creates fail (matchingColumns must be File ID, not id).
   */
  buildLoanApplicationPayload(data: Record<string, any>): Record<string, any> {
    let formData = data['Form Data'] || data.formData || '';
    let parsedFormData: Record<string, any> = {};
    if (typeof formData === 'object' && formData !== null) {
      parsedFormData = formData;
      formData = JSON.stringify(formData);
    }
    if (typeof formData === 'string' && formData.trim() !== '') {
      try {
        const parsed = JSON.parse(formData);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedFormData = parsed as Record<string, any>;
        }
      } catch {
        parsedFormData = {};
      }
    }
    if (formData == null || (typeof formData === 'string' && formData.trim() === '')) {
      formData = '';
    }

    const firstNonEmpty = (...values: unknown[]): string => {
      for (const value of values) {
        if (value === undefined || value === null) continue;
        const str = String(value).trim();
        if (str !== '') return str;
      }
      return '';
    };

    const resolveRequestedLoanAmount = (...values: unknown[]): string | number => {
      for (const value of values) {
        if (value === undefined || value === null || value === '') continue;
        if (typeof value === 'number') return value;
        const str = String(value).trim();
        if (str !== '') return str;
      }
      return '';
    };

    // Client: single string (client record id)
    const rawClient = data['Client'] ?? data.client ?? '';
    const clientId =
      typeof rawClient === 'string'
        ? rawClient
        : Array.isArray(rawClient) && rawClient.length > 0
          ? String(rawClient[0])
          : rawClient && typeof rawClient === 'object' && (rawClient.id ?? rawClient.ID ?? rawClient['Client ID'])
          ? String((rawClient as any).id ?? (rawClient as any).ID ?? (rawClient as any)['Client ID'])
          : '';
    // KAM ID: string (normalize from linked record or text)
    const rawKamId = data['KAM ID'] ?? data.kamId ?? '';
    const kamId =
      typeof rawKamId === 'string'
        ? rawKamId.trim()
        : Array.isArray(rawKamId) && rawKamId.length > 0
          ? String(rawKamId[0]).trim()
          : rawKamId && typeof rawKamId === 'object' && (rawKamId.id ?? rawKamId['KAM ID'])
          ? String((rawKamId as any).id ?? (rawKamId as any)['KAM ID']).trim()
          : '';
    const md = data['MD'] ?? data.md ?? '';
    const mobileNumber = firstNonEmpty(
      data['Mobile Number'],
      data.mobileNumber,
      parsedFormData._mobileNumber,
      parsedFormData['borrower.mobile'],
      parsedFormData['_meta.panLookup.mobileNumber']
    );
    const emailId = firstNonEmpty(
      data['Email Id'],
      data['Email ID'],
      data.emailId,
      parsedFormData._email,
      parsedFormData['borrower.email'],
      parsedFormData['_meta.panLookup.borrowerEmail']
    );
    const remarks = data['Remarks'] ?? parsedFormData.Remarks ?? '';
    const airtableStatus = mapLoanStatusForAirtablePost(data['Status'] ?? data.status);
    const packedFormData = packLoanApplicationFormData(parsedFormData, {}, data);
    const formDataJson = JSON.stringify(packedFormData);
    const selectValue =
      firstNonEmpty(data.Select, data.select) || resolveSelectFromFormData(packedFormData);
    const documentsValue = resolveDocumentsFromFormData(packedFormData, data);

    const allowedPayload: Record<string, unknown> = {
      'File ID': data['File ID'] || data.fileId || '',
      Client: clientId,
      'KAM ID': kamId,
      'Applicant Name': firstNonEmpty(
        data['Applicant Name'],
        data.applicantName,
        parsedFormData.applicantName,
        parsedFormData.applicant_name,
        parsedFormData['borrower.customerName']
      ),
      'Loan Product':
        data['Loan Product'] ||
        data.loanProduct ||
        parsedFormData.productId ||
        parsedFormData.loan_product_id ||
        '',
      'Requested Loan Amount': resolveRequestedLoanAmount(
        data['Requested Loan Amount'],
        data.requestedLoanAmount,
        parsedFormData.requestedLoanAmount,
        parsedFormData.requested_loan_amount,
        parsedFormData['loan.amount']
      ),
      'Mobile Number': mobileNumber,
      'Email Id': emailId,
      Remarks: remarks,
      Select: selectValue,
      Documents: documentsValue,
      'Assigned Credit Analyst': data['Assigned Credit Analyst'] || data.assignedCreditAnalyst || '',
      'Assigned NBFC': data['Assigned NBFC'] || data.assignedNBFC || '',
      'Lender Decision Status': data['Lender Decision Status'] || data.lenderDecisionStatus || '',
      'Lender Decision Date': data['Lender Decision Date'] || data.lenderDecisionDate || '',
      'Lender Decision Remarks': data['Lender Decision Remarks'] || data.lenderDecisionRemarks || '',
      'Approved Loan Amount': data['Approved Loan Amount'] || data.approvedLoanAmount || '',
      'AI File Summary': data['AI File Summary'] || data.aiFileSummary || '',
      'Form Data': formDataJson,
      'Creation Date': data['Creation Date'] || data.creationDate || '',
      'Submitted Date': data['Submitted Date'] || data.submittedDate || '',
      'Last Updated': data['Last Updated'] || data.lastUpdated || '',
      MD: md,
    };

    if (airtableStatus !== undefined) {
      allowedPayload.Status = airtableStatus;
    }

    const payload: Record<string, unknown> = {};
    for (const key of LOAN_APPLICATION_AIRTABLE_COLUMNS) {
      if (key in allowedPayload) {
        payload[key] = allowedPayload[key];
      }
    }
    return payload;
  }

  /**
   * POST Loan Application to n8n webhook
   * 
   * Webhook Path: /webhook/loanapplications1 - POST create/update operations
   * Airtable Table: Loan Applications
   * 
   * Note: GET operations use /webhook/loanapplication (singular) via fetchTable('Loan Application')
   * 
   * Called from:
   * - LoanController.createApplication() - Create new application
   * - LoanController.updateApplicationForm() - Update form data
   * - LoanController.submitApplication() - Submit draft
   * - KAMController.editApplication() - KAM edits application
   * - KAMController.forwardToCredit() - Forward to credit
   * - CreditController.markInNegotiation() - Mark in negotiation
   * - CreditController.assignNBFCs() - Assign to NBFC
   * - CreditController.captureNBFCDecision() - Record NBFC decision
   * - CreditController.markDisbursed() - Mark as disbursed
   * - NBFController.recordDecision() - NBFC records decision
   * - AIController.generateSummary() - Update AI File Summary
   * 
   * See WEBHOOK_MAPPING_TABLE.md for complete mapping
   */
  async postLoanApplication(data: Record<string, any>, options: PostDataOptions = {}) {
    const loanApplicationData = this.buildLoanApplicationPayload(data);
    const result = await this.postData(n8nConfig.postApplicationsUrl, loanApplicationData, 3, {
      ...options,
      // Lenient by default: production n8n often returns empty body, {}, or a bare message while still updating Airtable.
      strictWriteAck: options.strictWriteAck ?? false,
      operationName: options.operationName || 'loan application sync',
    });
    this.invalidateCache('Loan Application');
    cacheService.invalidate('table:Loan Application');
    return result;
  }

  async postLoanProduct(data: Record<string, any>) {
    // Forward full Airtable-shaped payloads (sections, Status, ICONS, etc.). Strip API-only
    // camelCase duplicates from list endpoints so we do not write junk columns.
    const omitKeys = new Set([
      'productId',
      'productName',
      'description',
      'active',
      'requiredDocumentsFields',
      'applicableStatuses',
      'assignedKamIds',
      'assignedKamNames',
      'iconUrl',
    ]);

    const loanProductData: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (omitKeys.has(key) || value === undefined) continue;
      loanProductData[key] = value;
    }

    const id = data.id ?? data.recordId;
    loanProductData.id = id;
    loanProductData['Product ID'] = data['Product ID'] ?? data.productId ?? id;
    loanProductData['Product Name'] = data['Product Name'] ?? data.productName ?? '';
    loanProductData['Description'] = data['Description'] ?? data.description ?? '';

    const activeRaw = data['Active'] ?? data.active;
    loanProductData['Active'] =
      typeof activeRaw === 'boolean'
        ? activeRaw
          ? 'True'
          : 'False'
        : activeRaw ?? 'True';

    const reqDocs = data['Required Documents/Fields'] ?? data.requiredDocumentsFields;
    if (reqDocs !== undefined) {
      loanProductData['Required Documents/Fields'] = reqDocs;
    }

    const result = await this.postData(n8nConfig.postLoanProductsUrl, loanProductData);
    // Invalidate cache for Loan Products
    this.invalidateCache('Loan Products');
    return result;
  }

  /**
   * PATCH Loan Product - update form config (Section N, Field N, Field N.M).
   * Payload must include id (Airtable record id). The n8n workflow MUST update only the
   * single record with that id; updating all records would cause one product's field
   * changes to affect other products (document field removal would appear global).
   */
  async patchLoanProduct(payload: Record<string, any>) {
    const id = payload.id ?? payload['id'];
    if (!id) throw new Error('Loan Product id is required for PATCH');
    const result = await this.requestWebhook('PATCH', n8nConfig.patchLoanProductsUrl, payload);
    this.invalidateCache('Loan Products');
    return result;
  }

  /**
   * DELETE Loan Product - remove a loan product record.
   * Requires id. Uses the legacy loanproducts webhook (DELETE is not on Hostinger).
   */
  async deleteLoanProduct(id: string) {
    const result = await this.requestWebhook('DELETE', n8nConfig.deleteLoanProductsUrl, { id });
    this.invalidateCache('Loan Products');
    return result;
  }

  async postNBFCPartner(data: Record<string, any>) {
    const url = n8nConfig.postNBFCPartnersUrl;
    if (!url || typeof url !== 'string' || url.trim() === '') {
      if (!_warnedNbfcPostUrlMissing) {
        _warnedNbfcPostUrlMissing = true;
        console.warn(
          'NBFC Partners POST webhook URL is not configured (N8N_POST_NBFC_PARTNERS_URL or N8N_BASE_URL). Sync to NBFC Partners table will fail.'
        );
      }
      throw new Error(
        'NBFC Partners POST webhook URL is not configured (N8N_POST_NBFC_PARTNERS_URL or N8N_BASE_URL). Sync to NBFC Partners table will fail.'
      );
    }
    // Ensure only exact fields are sent to NBFC webhook
    // Only send: id, Lender ID, Lender Name, Contact Person, Contact Email/Phone, Address/Region, Active
    const nbfcPartnerData = {
      id: data.id, // for matching
      'Lender ID': data['Lender ID'] || data.lenderId || data.id,
      'Lender Name': data['Lender Name'] || data.lenderName || '',
      'Contact Person': data['Contact Person'] || data.contactPerson || '',
      'Contact Email/Phone': data['Contact Email/Phone'] || data.contactEmailPhone || '',
      'Address/Region': data['Address/Region'] || data.addressRegion || '',
      'Active': data['Active'] || data.active || 'True',
    };
    const result = await this.postData(url, nbfcPartnerData, 3, {
      strictWriteAck: true,
      operationName: 'NBFC partner sync',
    });
    console.log('[postNBFCPartner] Sync success for id:', nbfcPartnerData.id);
    // Invalidate cache for NBFC Partners
    this.invalidateCache('NBFC Partners');
    return result;
  }

  async postUserAccount(data: Record<string, any>, options: PostDataOptions = {}) {
    // Ensure only exact fields are sent to adduser webhook
    // Only send: id, Username, PIN, Role, Associated Profile, Last Login, Account Status
    // Note: n8n adduser workflow expects PIN (not Password); value should be hashed before calling
    const userAccountData: Record<string, any> = {
      ...(typeof data.id === 'string' && data.id.startsWith('rec') ? { id: data.id } : {}),
      'Username': data['Username'] || data.username || data.email || '',
      'PIN': data['Password'] || data.password || data.PIN || data.pin || '', // n8n expects PIN
      'Role': data['Role'] || data.role || '',
      'Associated Profile': data['Associated Profile'] || data.associatedProfile || '',
      'Account Status': data['Account Status'] || data.accountStatus || 'Active',
    };
    const clientId = data.client_ID ?? data['client_ID'];
    if (clientId !== undefined) userAccountData.client_ID = clientId;
    if (data.Kam_ID !== undefined) userAccountData.Kam_ID = data.Kam_ID;
    if (data.NBFC_ID !== undefined) userAccountData.NBFC_ID = data.NBFC_ID;
    if (data.CreditTeam_ID !== undefined) userAccountData.CreditTeam_ID = data.CreditTeam_ID;
    if (data['Last Login'] != null || data.lastLogin != null) {
      userAccountData['Last Login'] = data['Last Login'] || data.lastLogin || '';
    }
    // Explicitly exclude Password - n8n adduser expects PIN only
    delete userAccountData.Password;
    delete userAccountData.password;
    const result = await this.postData(n8nConfig.postAddUserUrl, userAccountData, 3, {
      ...options,
      operationName: options.operationName || 'user account sync',
    });
    // Invalidate cache for User Accounts
    this.invalidateCache('User Accounts');
    // Also clear auth service cache to prevent stale user data
        const { AuthService } = await import('../../auth/auth.service.js');
    AuthService.clearUserAccountsCache();
    return result;
  }

  async postClient(data: Record<string, any>) {
    console.log('[postClient] Webhook URL:', legacyWebhook('airtable_write'));
    const commission = data['Commission Rate'] ?? data.commissionRate;
    
    const clientData: Record<string, any> = {
      ...(typeof data.id === 'string' && data.id.startsWith('rec') ? { id: data.id } : {}),
      'Client ID': data['Client ID'] || data.clientId || (typeof data.id === 'string' && data.id.startsWith('rec') ? '' : data.id) || '',
      'Client Name': data['Client Name'] || data.clientName || '',
      'Primary Contact Name': data['Primary Contact Name'] || data.primaryContactName || '',
      'Contact Email / Phone': data['Contact Email / Phone'] || data.contactEmailPhone || '',
      'Assigned KAM': data['Assigned KAM'] || data.assignedKAM || '',
      'Enabled Modules': data['Enabled Modules'] || data.enabledModules || '',
      'Status': data['Status'] || data.status || 'Active',
      Products: data.Products ?? data.products ?? '',
    };
    if (commission != null && commission !== '') {
      clientData['Commission Rate'] = String(commission);
    }
    if (data['Client KYC'] !== undefined) {
      clientData['Client KYC'] = data['Client KYC'];
    }
    
    const recordId = typeof clientData.id === 'string' ? clientData.id : '';
    delete clientData.id;
    console.log('[postClient] Calling postData', {
      hasRecordId: recordId !== '',
      clientId: clientData['Client ID'] || '',
    });
    
    try {
      const result = await this.postData(legacyWebhook('airtable_write'), {
        table: AIRTABLE_TABLE_NAMES.CLIENTS,
        ...(recordId ? { record_id: recordId } : {}),
        fields: clientData,
      });
      console.log('[postClient] postData completed', {
        hasError: Boolean(result && result.error),
      });
      
      // Invalidate cache for Clients and related tables only after successful POST
      if (result && !result.error) {
        this.invalidateCache('Clients');
        this.invalidateCache('User Accounts');
        // Also clear auth service cache when client is updated (may affect user accounts)
        const { AuthService } = await import('../../auth/auth.service.js');
        AuthService.clearUserAccountsCache();
        console.log('[postClient] Cache invalidated for Clients, User Accounts, and AuthService');
      } else {
        console.warn('[postClient] Result contains error, not invalidating cache:', result);
      }
      return result;
    } catch (error: any) {
      console.error('[postClient] Error in postData:', error.message);
      console.error('[postClient] Error stack:', error.stack);
      throw error;
    }
  }

  async listClientKyc(): Promise<ParsedRecord[]> {
    const url = legacyWebhook('clientkyc');
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`Client KYC webhook failed: ${response.status} ${response.statusText}`);
    }
    const text = (await response.text()).trim();
    if (!text) return [];
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error('Client KYC webhook did not return a list');
    }
    return parsed as ParsedRecord[];
  }

  async postClientKyc(data: Record<string, any>) {
    const kycData: Record<string, any> = {
      ...(typeof data.id === 'string' && data.id.startsWith('rec') ? { id: data.id } : {}),
      'Client KYC Record': data['Client KYC Record'] || data.id || '',
      'Client ID': data['Client ID'] || '',
      'Login Email': data['Login Email'] || '',
      Status: data.Status || 'Active',
      'KYC Verified': kycVerifiedText(data['KYC Verified']),
      'Dealer ID': data['Dealer ID'] || '',
      'Trade Name': data['Trade Name'] || '',
      'Dealer Name': data['Dealer Name'] || '',
      'Dealer Contact': data['Dealer Contact'] || '',
      'Dealer Email': data['Dealer Email'] || '',
      'GST Number': data['GST Number'] || '',
      'Dealer PAN': data['Dealer PAN'] || '',
      'Dealer Address': data['Dealer Address'] || '',
      'Dealer City': data['Dealer City'] || '',
      'Dealer State': data['Dealer State'] || '',
      'Dealer Pincode': data['Dealer Pincode'] || '',
      'Dealer Bank Name': data['Dealer Bank Name'] || '',
      'Dealer Account Number': data['Dealer Account Number'] || '',
      'Dealer IFSC Code': data['Dealer IFSC Code'] || '',
      'Name in Bank': data['Name in Bank'] || '',
      'Selected Dealer Display': data['Selected Dealer Display'] || '',
      Notes: data.Notes || '',
      'Client Link': Array.isArray(data['Client Link']) ? data['Client Link'] : [],
    };
    const verifiedDate = typeof data['KYC Verified Date'] === 'string' ? data['KYC Verified Date'].trim() : '';
    if (verifiedDate) kycData['KYC Verified Date'] = verifiedDate;
    const result = await this.postData(n8nConfig.postClientKycUrl, kycData, 3, {
      operationName: 'client kyc sync',
    });
    if (result && !result.error) {
      this.invalidateCache('Client KYC');
    }
    return result;
  }

  async postNotification(data: Record<string, any>) {
    // Ensure only exact fields are sent to notification webhook
    // Only send: id, Notification ID, Recipient User, Recipient Role, Related File,
    // Related Client, Related Ledger Entry, Notification Type, Title, Message,
    // Channel, Is Read, Created At, Read At, Action Link
    const notificationData = {
      id: data.id, // for matching
      'Notification ID': data['Notification ID'] || data.notificationId || data.id,
      'Recipient User': data['Recipient User'] || data.recipientUser || '',
      'Recipient Role': data['Recipient Role'] || data.recipientRole || '',
      'Related File': data['Related File'] || data.relatedFile || '',
      'Related Client': data['Related Client'] || data.relatedClient || '',
      'Related Ledger Entry': data['Related Ledger Entry'] || data.relatedLedgerEntry || '',
      'Notification Type': data['Notification Type'] || data.notificationType || '',
      'Title': data['Title'] || data.title || '',
      'Message': data['Message'] || data.message || '',
      'Channel': data['Channel'] || data.channel || 'in_app',
      'Is Read': data['Is Read'] || data.isRead || 'False',
      'Created At': data['Created At'] || data.createdAt || new Date().toISOString(),
      'Read At': data['Read At'] || data.readAt || '',
      'Action Link': data['Action Link'] || data.actionLink || '',
    };
    const result = await this.postData(n8nConfig.postNotificationUrl, notificationData);
    // Invalidate cache for Notifications
    this.invalidateCache('Notifications');
    return result;
  }
}

export const n8nClient = new N8nClient();


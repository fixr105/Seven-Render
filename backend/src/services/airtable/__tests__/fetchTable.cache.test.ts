import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fetch from 'node-fetch';
import { cacheService } from '../cache.service.js';
import { n8nClient } from '../n8nClient.js';

jest.mock('node-fetch', () => ({
  __esModule: true,
  default: jest.fn(),
}));

const mockFetch = fetch as unknown as jest.Mock;

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => JSON.stringify(body),
  };
}

describe('fetchTable cache', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    cacheService.clearAll();
    process.env.N8N_LMS_BASE_URL ||= 'https://n8n.test.example';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not cache an empty read', async () => {
    mockFetch.mockResolvedValue(jsonResponse([]) as never);
    const rows = await n8nClient.fetchTable('Loan Application', false);
    expect(rows).toEqual([]);
    expect(cacheService.getStale('table:Loan Application')).toBeNull();
  });

  it('returns the last non-empty list when the webhook times out', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(5_000);
    mockFetch.mockResolvedValueOnce(
      jsonResponse([{ id: 'rec1', fields: { 'File ID': 'SF1', Status: 'Draft' } }]) as never
    );
    await n8nClient.fetchTable('Loan Application', false);

    jest.spyOn(Date, 'now').mockReturnValue(5_000 + 61_000);
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    mockFetch.mockRejectedValueOnce(abort as never);

    const rows = await n8nClient.fetchTable('Loan Application', true);
    expect(rows.map((row) => row.id)).toEqual(['rec1']);
  });

  it('throws a timeout only when nothing is cached', async () => {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    mockFetch.mockRejectedValue(abort as never);
    await expect(n8nClient.fetchTable('Loan Application', false)).rejects.toMatchObject({
      name: 'UpstreamTimeoutError',
    });
  });

  it('keeps client_ID when reading user accounts', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse([
        {
          id: 'recUser',
          fields: {
            Username: 'dealer@example.com',
            PIN: 'hash',
            Role: 'client',
            'Account Status': 'Active',
            client_ID: 'USER-1',
          },
        },
      ]) as never
    );
    const rows = await n8nClient.getUserAccounts(5_000);
    expect(rows[0]?.client_ID).toBe('USER-1');
  });
});

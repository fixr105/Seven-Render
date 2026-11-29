import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { CacheService } from '../cache.service.js';

describe('CacheService TTL', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('treats an expired entry as a miss and still returns it from getStale', () => {
    const cache = new CacheService();
    jest.spyOn(Date, 'now').mockReturnValue(1_000);
    cache.set('table:Loan Application', [{ id: 'rec1' }], 60_000);

    jest.spyOn(Date, 'now').mockReturnValue(1_000 + 60_000);
    expect(cache.get('table:Loan Application')).toBeNull();
    expect(cache.getStale('table:Loan Application')).toEqual([{ id: 'rec1' }]);
  });
});

/**
 * Cache Service for Webhook Data
 * Prevents excessive webhook executions by caching GET responses
 */

const DEFAULT_TTL_MS = 60_000;

interface CacheEntry<T> {
  data: T;
  timestamp: number;
  expiresAt: number;
}

export class CacheService {
  private cache: Map<string, CacheEntry<any>> = new Map();

  /**
   * Fresh cache hit. An expired entry is a miss; it stays stored for getStale.
   */
  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) {
      return null;
    }
    if (Date.now() >= entry.expiresAt) {
      return null;
    }
    return entry.data as T;
  }

  /** Last stored value, including after the TTL. Used when a refresh times out. */
  getStale<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    return entry.data as T;
  }

  /**
   * Store a value until ttl milliseconds have passed (default 60s).
   */
  set<T>(key: string, data: T, ttl?: number): void {
    const now = Date.now();
    const lifetime = ttl ?? DEFAULT_TTL_MS;

    this.cache.set(key, {
      data,
      timestamp: now,
      expiresAt: now + lifetime,
    });
  }

  invalidate(key: string): void {
    this.clear(key);
  }

  /**
   * Clear specific cache entry
   */
  clear(key: string): void {
    this.cache.delete(key);
  }

  /**
   * Clear all cache entries matching a pattern
   */
  clearPattern(pattern: string | RegExp): void {
    const regex = typeof pattern === 'string' ? new RegExp(pattern) : pattern;
    const keysToDelete: string[] = [];

    this.cache.forEach((_, key) => {
      if (regex.test(key)) {
        keysToDelete.push(key);
      }
    });

    keysToDelete.forEach(key => this.cache.delete(key));
  }

  /**
   * Clear all cache
   */
  clearAll(): void {
    this.cache.clear();
  }

  /**
   * Get cache statistics
   */
  getStats(): { size: number; keys: string[] } {
    return {
      size: this.cache.size,
      keys: Array.from(this.cache.keys()),
    };
  }
}

// Singleton instance
export const cacheService = new CacheService();


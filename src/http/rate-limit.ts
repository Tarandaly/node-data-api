/**
 * Counts requests per key (a token, or an address without a valid token) in fixed windows.
 *
 * The default store keeps counts in memory, which is right for one process. With several processes
 * or servers, give a shared store (Redis...) through the `rateLimit.store` option.
 */
export interface RateLimitStore {
  /**
   * Counts one request for `key` in a window of `windowMs` milliseconds that starts with the first
   * request. Returns the requests counted in the current window, this one included, and the
   * milliseconds until the window ends.
   */
  hit(key: string, windowMs: number): Promise<RateLimitHit> | RateLimitHit;
}

export interface RateLimitHit {
  count: number;
  resetMs: number;
}

export class MemoryRateLimitStore implements RateLimitStore {
  readonly #windows = new Map<string, { count: number; resetAt: number }>();
  #nextSweep = 0;

  hit(key: string, windowMs: number): RateLimitHit {
    const now = Date.now();
    this.#sweep(now);
    let window = this.#windows.get(key);
    if (window === undefined || window.resetAt <= now) {
      window = { count: 0, resetAt: now + windowMs };
      this.#windows.set(key, window);
    }
    window.count++;
    return { count: window.count, resetMs: window.resetAt - now };
  }

  /** Forgets ended windows now and then, so that memory does not grow with addresses. */
  #sweep(now: number): void {
    if (now < this.#nextSweep) {
      return;
    }
    this.#nextSweep = now + 60_000;
    for (const [key, window] of this.#windows) {
      if (window.resetAt <= now) {
        this.#windows.delete(key);
      }
    }
  }
}

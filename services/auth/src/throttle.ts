// Per-pod login throttle. An attempt is reserved *before* the slow password check, so concurrent
// guesses cannot all pass the limit check; a successful login releases its reservation and clears
// the history. Keys with no recent failures are removed and the map size is capped.
// Limitation (ADR 0006): state is per pod, so N Auth replicas allow up to N x limit per window.
export class LoginThrottle {
  private readonly attempts = new Map<string, number[]>();
  readonly windowMs: number;
  readonly limit: number;
  readonly maxKeys: number;

  constructor(windowSeconds: number, limit: number, maxKeys = 10_000) {
    this.windowMs = windowSeconds * 1000;
    this.limit = limit;
    this.maxKeys = maxKeys;
  }

  private recent(key: string, now: number): number[] {
    const list = (this.attempts.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) this.attempts.delete(key);
    else this.attempts.set(key, list);
    return list;
  }

  /** Returns a reservation token, or undefined when the key is over the limit. */
  reserve(key: string, now = Date.now()): number | undefined {
    const list = this.recent(key, now);
    if (list.length >= this.limit) return undefined;
    if (!this.attempts.has(key) && this.attempts.size >= this.maxKeys) {
      // Make room by evicting the oldest key that is NOT currently throttled (expired keys disappear too).
      // Throttled keys are never evicted; only if every tracked key is throttled do we refuse new keys.
      let freed = false;
      for (const k of this.attempts.keys()) {
        if (this.recent(k, now).length < this.limit) {
          this.attempts.delete(k);
          freed = true;
          break;
        }
      }
      if (!freed) return undefined;
    }
    list.push(now);
    this.attempts.set(key, list);
    return now;
  }

  /** Successful login: forget the failures for this key. */
  succeed(key: string): void {
    this.attempts.delete(key);
  }

  size(): number {
    return this.attempts.size;
  }
}

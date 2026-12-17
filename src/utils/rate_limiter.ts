export interface TokenBucketOptions {
  capacityPerMinute: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Deterministic token bucket capping Gmail API quota units per minute (<= 4,000 units/min).
 */
export class QuotaTokenBucket {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private tokens: number;
  private lastRefillMs: number;
  private consumedTotal = 0;

  constructor(options: TokenBucketOptions) {
    this.capacity = Math.min(4000, Math.max(1, options.capacityPerMinute));
    this.refillPerMs = this.capacity / 60_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.tokens = this.capacity;
    this.lastRefillMs = this.now();
  }

  private refill(): void {
    const current = this.now();
    const elapsed = Math.max(0, current - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
      this.lastRefillMs = current;
    }
  }

  public async consume(units: number): Promise<void> {
    const cost = Math.max(1, units);
    while (true) {
      this.refill();
      if (this.tokens >= cost) {
        this.tokens -= cost;
        this.consumedTotal += cost;
        return;
      }
      const deficit = cost - this.tokens;
      const waitMs = Math.ceil(deficit / this.refillPerMs);
      await this.sleep(Math.max(5, waitMs));
    }
  }

  public get totalConsumed(): number {
    return this.consumedTotal;
  }
}

export function computeBackoffMs(
  attempt: number,
  retryAfterSeconds?: number,
  baseMs = 500,
  maxMs = 30_000
): number {
  if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
    return Math.min(maxMs, Math.ceil(retryAfterSeconds * 1000));
  }
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(Math.random() * Math.min(500, exp * 0.25));
  return Math.min(maxMs, exp + jitter);
}

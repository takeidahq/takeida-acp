import type { ErrorCode } from './protocol.js';

/** An ACP failure with a protocol error code (spec §5.6). */
export class AcpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

/** The subset of a pino-style logger ACP uses. Pass your own; the default is silent. */
export interface AcpLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

const noop = (): void => undefined;
export const silentLogger: AcpLogger = { debug: noop, info: noop, warn: noop, error: noop };

/** Counts events per key inside a sliding window; used for invite rate limits. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** True if `key` may act now (and records the hit), false if over the limit. */
  allow(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    this.hits.set(key, [...recent, now]);
    return true;
  }
}

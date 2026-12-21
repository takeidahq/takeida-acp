import { ProviderError } from './types.js';

/** The HTTP plumbing every hosted speech provider shares: one timeout, the caller's abort, and errors that say whether a retry could help. */
export async function request(url: string, init: RequestInit, signal: AbortSignal | undefined, timeoutMs: number): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: combined });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ProviderError(`speech provider unreachable: ${(err as Error).message}`, true);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new ProviderError(`speech provider returned HTTP ${res.status}: ${detail}`, res.status >= 500 || res.status === 429);
  }
  return res;
}

export function auth(apiKey: string | undefined): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

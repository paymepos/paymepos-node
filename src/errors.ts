import type { PaymeErrorReason } from './generated/reasons.ts';

/**
 * A PayMe error answer (problem+json), or a request that never got an answer (`status` 0, the
 * original error in `cause`). Branch on `reason`, not on `code`.
 */
export class PaymeError extends Error {
  readonly status: number;
  /** Stable machine-readable reason; typed from `error-reasons.json`, open for reasons added later. */
  readonly reason: PaymeErrorReason | (string & {}) | undefined;
  readonly code: string | undefined;
  readonly detail: string | undefined;
  /** Seconds PayMe asked to wait (`Retry-After`), when it did. */
  readonly retryAfterSeconds: number | undefined;

  constructor(status: number, problem: Record<string, unknown>, retryAfterSeconds?: number, cause?: unknown) {
    const detail = typeof problem.detail === 'string' ? problem.detail : undefined;
    super(detail ?? `PayMe answered ${status}`, { cause });
    this.name = 'PaymeError';
    this.status = status;
    this.reason = typeof problem.reason === 'string' ? problem.reason : undefined;
    this.code = typeof problem.code === 'string' ? problem.code : undefined;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Parses a response body without throwing: a non-JSON body becomes `{ detail }` with its first 200 characters. */
export function parseJson(text: string): Record<string, unknown> {
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return { detail: text.slice(0, 200) };
  }
}

/** Reads a `Retry-After` header (seconds or HTTP-date) as whole seconds; `undefined` when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

/** Turns a non-2xx response into a `PaymeError`. */
export async function errorFromResponse(response: Response): Promise<PaymeError> {
  const problem = parseJson(await response.text());
  return new PaymeError(response.status, problem, parseRetryAfter(response.headers.get('Retry-After')));
}

/** Wraps a failure that produced no answer (network error, timeout) as a `PaymeError` with `status` 0. */
export function networkError(cause: unknown): PaymeError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new PaymeError(0, { detail }, undefined, cause);
}

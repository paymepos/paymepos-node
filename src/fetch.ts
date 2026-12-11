import { errorFromResponse, networkError, parseRetryAfter, PaymeError } from './errors.ts';

/** What one call may change about the wrapper. Helpers pass it through `callFetch`. */
export interface CallPolicy {
  /** Per attempt, in milliseconds. Default 15 000. */
  timeoutMs?: number;
  /** Set `false` when the helper has its own retry loop, so attempts never multiply. Default `true`. */
  retry?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
/** The longest wait between two attempts the SDK accepts, `Retry-After` included. */
export const MAX_WAIT_SECONDS = 30;
const BASE_BACKOFF_MS = 500;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Waits `ms`, or rejects with the signal's reason when the caller aborts (or already has). */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The loop of a helper that owns its retries (its `fetch` has `retry: false`): calls `send` again
 * while `waitSeconds` names a wait for the `PaymeError`, at most `attempts` calls, and never waits
 * past `deadlineMs` from the first call. Any other error, or `undefined` from `waitSeconds`, throws.
 */
export async function retryOnError<T>(
  send: () => Promise<T>,
  waitSeconds: (error: PaymeError) => number | undefined,
  { attempts, deadlineMs = Infinity, signal = new AbortController().signal }: { attempts: number; deadlineMs?: number; signal?: AbortSignal },
): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await send();
    } catch (error) {
      const seconds = error instanceof PaymeError && attempt < attempts ? waitSeconds(error) : undefined;
      if (seconds === undefined || Date.now() + seconds * 1000 > deadline) throw error;
      await sleep(seconds * 1000, signal);
    }
  }
}

/**
 * Builds the `fetch` that `openapi-fetch` calls with a ready `Request`. Per attempt it sends a clone
 * with the caller's signal and a timeout, retries per the rules below and, on a final non-2xx,
 * throws a `PaymeError`, so a call either resolves with data or rejects.
 *
 * Retry rule: safe methods (GET) retry on a network error, a timeout, 5xx and 429; a POST retries
 * only with an `Idempotency-Key` header. At most 3 attempts. The wait is
 * `Retry-After` (seconds or HTTP-date) or a small exponential backoff, capped at 30 s. A caller
 * abort rejects with the abort reason and is never retried.
 *
 * `getFetch` is read per attempt, so a `fetch` stub installed after the client was made still works.
 */
export function createRetryFetch(
  getFetch: () => typeof fetch,
  policy: CallPolicy = {},
): (request: Request) => Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, retry = true } = policy;
  return (request) => {
    const caller = request.signal;
    const mayRetry = retry && (SAFE_METHODS.has(request.method) || request.headers.has('Idempotency-Key'));
    const attempt = async (number: number): Promise<Response> => {
      let response: Response | undefined;
      let failure: unknown;
      try {
        const signal = AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]);
        response = await getFetch()(request.clone(), { signal });
      } catch (error) {
        if (caller.aborted) throw caller.reason;
        failure = error;
      }
      if (response?.ok) return response;
      const retryable = !response || response.status >= 500 || response.status === 429;
      if (!mayRetry || !retryable || number === MAX_ATTEMPTS) {
        throw response ? await errorFromResponse(response) : networkError(failure);
      }
      const retryAfter = response ? parseRetryAfter(response.headers.get('Retry-After')) : undefined;
      await response?.body?.cancel();
      const waitMs = retryAfter === undefined ? BASE_BACKOFF_MS * 2 ** (number - 1) : retryAfter * 1000;
      await sleep(Math.min(waitMs, MAX_WAIT_SECONDS * 1000), caller);
      return attempt(number + 1);
    };
    return attempt(1);
  };
}

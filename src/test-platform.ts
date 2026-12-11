import { callFetch, requireKey, unwrap, type CallOptions, type PaymeClient } from './client.ts';
import { MAX_WAIT_SECONDS, retryOnError, sleep } from './fetch.ts';
import type { IntegrationStatus, TestSandbox, TestSandboxRequest } from './extra-paths.ts';
import type { components as TestPlatformComponents } from './generated/test-platform.ts';
import { getPaymentSession } from './online.ts';
import type { PaymentSession } from './online.ts';

/** What `createTestSandbox` needs: the request body plus an `idempotencyKey` the caller stored before the call. */
export interface CreateTestSandboxInput extends TestSandboxRequest {
  /** A UUID you generated and stored first; a repeat with the same key returns the same client with new keys. */
  idempotencyKey: string;
}

/** The payment session a test payment answers with, in its current (still `pending`) state. */
export type TestPaymentSession = TestPlatformComponents['schemas']['PaymentSession'];

type Outcome = 'authorised' | 'refused';

/**
 * Exactly one of `paymentSessionUuid` (a checkout session) and `paymentRequestUuid` (a payment
 * link), plus the `outcome`. `amount` is only for an open-amount payment link.
 */
export type CreateTestPaymentInput = {
  /** `authorised` pays; `refused` is a declined payment. */
  outcome: Outcome;
  amount?: { amount: number; currency: string };
} & (
  | { paymentSessionUuid: string; paymentRequestUuid?: never }
  | { paymentRequestUuid: string; paymentSessionUuid?: never }
);

const SANDBOX_ATTEMPTS = 5;
const SANDBOX_DEADLINE_MS = 180_000;
const SANDBOX_TIMEOUT_MS = 70_000;
const PAYMENT_ATTEMPTS = 4;
const PAYMENT_DEADLINE_MS = 120_000;
const SESSION_INTERVAL_MS = 2000;
const SESSION_DEADLINE_MS = 60_000;

/**
 * Creates a test client with test keys and a virtual terminal, without an account. Test platform
 * only. Needs no key: pass any client made for the test platform; its `Authorization` header is
 * left out. Send an `idempotencyKey` you stored first: a repeat with the same key returns the
 * same client with new keys.
 *
 * The helper owns its retry loop (the fetch wrapper's retries are off, so attempts never multiply,
 * at most five requests of 70 s within 180 s): a 409 with `Retry-After` (the first request is
 * still running) waits and repeats; a 409 without it throws; a 503 (set-up stopped, it resumes on
 * a repeat) repeats up to four times, waiting `Retry-After` or 5 s, at most 30 s.
 *
 * Guide: https://www.paymepos.com/docs/guides/quickstart.md#get-test-keys-without-an-account
 */
export async function createTestSandbox(
  client: PaymeClient,
  input: CreateTestSandboxInput,
  options: CallOptions = {},
): Promise<TestSandbox> {
  const { idempotencyKey, ...body } = input;
  const key = requireKey(idempotencyKey);
  const send = callFetch(client, { timeoutMs: SANDBOX_TIMEOUT_MS, retry: false });
  // The route takes no key: leave the client's Authorization header out.
  const withoutKey = (request: Request) => {
    const bare = new Request(request);
    bare.headers.delete('Authorization');
    return send(bare);
  };
  const { signal } = options;
  const params = { header: { 'Idempotency-Key': key } };
  return retryOnError(
    async () => unwrap<TestSandbox>(await client.api.POST('/authentication/v1/auth/testSandboxes', { body, params, fetch: withoutKey, signal })),
    // 409: the first request is still running (wait only when PayMe says how long). 503: set-up resumes on a repeat.
    (error) =>
      error.status === 503 || (error.status === 409 && error.retryAfterSeconds !== undefined)
        ? Math.min(error.retryAfterSeconds ?? 5, MAX_WAIT_SECONDS)
        : undefined,
    { attempts: SANDBOX_ATTEMPTS, deadlineMs: SANDBOX_DEADLINE_MS, signal },
  );
}

/**
 * Reads the integration status: progress per guide, one recipe each (`slug`, `done` once all its
 * outcomes were seen, and the progress fields PayMe adds). Test platform only. Read one recipe
 * with `status.recipes.find((recipe) => recipe.slug === slug)`.
 * Guide: https://www.paymepos.com/docs/guides/quickstart.md#build-a-recipe
 */
export async function getIntegrationStatus(client: PaymeClient, options: CallOptions = {}): Promise<IntegrationStatus> {
  const result = await client.api.GET('/developers/v1/client/integrationStatus', { signal: options.signal });
  return unwrap<IntegrationStatus>(result);
}

/**
 * Pays (`authorised`) or declines (`refused`) a checkout session or a payment link without a
 * browser. Test platform only: it throws before any request when the client holds a `live_` key.
 * Answers the session still `pending`; follow it with {@link waitForPaymentSession}. A
 * `404` with reason `test_payments_unavailable` means the route is not on this platform. Repeating
 * the call never pays a session twice, so the helper owns its loop (wrapper retries off, at most
 * four requests within 120 s): 502 repeats after `Retry-After` or 2 s, 429 repeats after
 * `Retry-After` (5 s without it) and throws at once when that is over 30 s, such as the daily
 * limit (`test_payment_limit_reached`).
 *
 * Guide: https://www.paymepos.com/docs/guides/checkout.md#pay-it-without-a-browser
 */
export async function createTestPayment(
  client: PaymeClient,
  input: CreateTestPaymentInput,
  options: CallOptions = {},
): Promise<TestPaymentSession> {
  if (client.environment === 'live') {
    throw new TypeError('createTestPayment works on the test platform only: it refuses a live_ key');
  }
  if (Boolean(input.paymentSessionUuid) === Boolean(input.paymentRequestUuid)) {
    throw new TypeError('createTestPayment needs exactly one of paymentSessionUuid and paymentRequestUuid');
  }
  const { signal } = options;
  return retryOnError(
    async () => unwrap<TestPaymentSession>(await client.api.POST('/ecom/v1/client/testPayments', { body: input, signal })),
    (error) => {
      if (error.status === 502) return error.retryAfterSeconds ?? 2;
      const wait = error.retryAfterSeconds ?? 5;
      return error.status === 429 && wait <= MAX_WAIT_SECONDS ? wait : undefined;
    },
    { attempts: PAYMENT_ATTEMPTS, deadlineMs: PAYMENT_DEADLINE_MS, signal },
  );
}

/**
 * Reads a payment session every 2 s until its `state` leaves `pending`, then returns it: `paid`,
 * `expired` (final, it never changes again) or `failed`. `failed` means the last attempt failed; the
 * payer may still retry at the checkout, so it can later become `paid`. Throws when 60 s pass first,
 * naming the last state. A caller abort rejects with the abort reason, so for a shorter wait pass
 * `signal: AbortSignal.timeout(ms)`.
 *
 * Guide: https://www.paymepos.com/docs/guides/checkout.md#session-states
 */
export async function waitForPaymentSession(
  client: PaymeClient,
  uuid: string,
  options: CallOptions = {},
): Promise<PaymentSession> {
  const signal = options.signal ?? new AbortController().signal;
  const deadline = Date.now() + SESSION_DEADLINE_MS;
  for (;;) {
    const current = await getPaymentSession(client, uuid, { signal });
    if (current.state !== 'pending') return current;
    if (Date.now() + SESSION_INTERVAL_MS > deadline) {
      throw new Error(`Payment session ${uuid} was still ${current.state} after ${SESSION_DEADLINE_MS / 1000} s`);
    }
    await sleep(SESSION_INTERVAL_MS, signal);
  }
}

import { callFetch, requireKey, unwrap, type CallOptions, type IdempotencyKey, type PaymeClient } from './client.ts';
import { retryOnError } from './fetch.ts';
import type { components as ClientComponents, operations as ClientOperations } from './generated/client.ts';

/** Money in minor units: `{ amount: 1250, currency: 'EUR' }` is 12.50 euro. */
export type Money = ClientComponents['schemas']['Money'];

/**
 * Where a terminal payment is in its life: `pending` (not yet on the terminal), `in_progress`,
 * then one of the final statuses `paid`, `refused`, `cancelled` or `not_charged` (it never reached
 * the terminal). `needs_review` is not final-looking but must be treated as unresolved: PayMe is
 * checking with the acquirer and the payment ends `paid` or `not_charged`, so keep waiting for it
 * and do not release the goods or start a new payment meanwhile.
 */
export type TerminalPaymentStatus = NonNullable<ClientComponents['schemas']['TerminalPayment']['status']>;

/**
 * A payment on a terminal. Read `status` and `final`, a 2xx alone is not a success: a start can
 * answer `not_charged` with `final: true`.
 */
export interface TerminalPayment {
  /** Terminal payment id for reading and cancelling. A refund takes `paymentUuid`, never this. */
  uuid: string;
  /** See {@link TerminalPaymentStatus}, including `needs_review`. */
  status: TerminalPaymentStatus;
  /** Goes up by one with every change; pass it as `since` to wait for the next change. */
  version: number;
  /** True when the checkout can continue: no further change is expected. */
  final: boolean;
  /** True when starting a new payment for the same order is safe after this one ended without a charge. */
  canRetry: boolean;
  amount: Money;
  /** Currency of the terminal store, the same as in every amount of the payment. */
  currency?: string;
  reference: string;
  terminalUuid: string;
  environment: 'test' | 'live';
  /** Id to refund with; null until the paid payment is linked to its ledger row, so read again. */
  paymentUuid: string | null;
  /** Why the payment ended without a charge, when it did. */
  reason: string | null;
  /**
   * True when the shopper approved on the terminal after the payment already ended (for example
   * after a cancel or a time-out). The money may have moved: treat the payment as paid and check it.
   */
  lateApproval?: boolean;
  /**
   * True when the shopper may have been charged twice for the same sale (a refused payment that was
   * approved late next to a retry). Do not retry blindly: review and refund the extra payment.
   */
  possibleDoubleCharge?: boolean;
  result?: {
    cardBrand?: string | null;
    lastFour?: string | null;
    authCode?: string | null;
  } | null;
}

/** A terminal that can take a payment. */
export type Terminal = Required<ClientComponents['schemas']['TerminalAvailability']>;

type StartBody = NonNullable<ClientOperations['client.terminalPayments.create']['requestBody']>['content']['application/json'];

/** The start body from the spec (`terminalUuid`, `amount`, `reference` and the optional fields), plus the key. */
export type StartTerminalPaymentInput = StartBody & IdempotencyKey;

/** The longest held read PayMe allows, in seconds. */
const MAX_HOLD_SECONDS = 25;
const HOLD_ATTEMPTS = 3;

/**
 * Starts a card payment on a terminal. Answers the payment in `in_progress`, or already final
 * (`not_charged`) when it never reached the terminal: that is a normal result, read `status` and
 * `final`. Send the same `idempotencyKey` again after a timeout or a crash to get the same payment
 * back. Waits `Retry-After` (2 s without it, at most 10 s) and repeats while the terminal finishes
 * the previous payment (`terminal_hold`): three requests at most, the third `terminal_hold` throws.
 * The helper owns that loop, so the fetch wrapper's own retries are off and attempts never multiply;
 * after a network error or a 5xx, call again with the same key.
 * Guide: https://www.paymepos.com/docs/guides/point-of-sale-payments.md#start-a-payment
 */
export async function startTerminalPayment(
  client: PaymeClient,
  input: StartTerminalPaymentInput,
  options: CallOptions = {},
): Promise<TerminalPayment> {
  const { idempotencyKey, ...body } = input;
  const key = requireKey(idempotencyKey);
  const { signal } = options;
  // PayMe sends the payment to the terminal before it answers: up to about 10 seconds.
  const fetch = callFetch(client, { timeoutMs: 30_000, retry: false });
  return retryOnError(
    async () => {
      const params = { header: { 'idempotency-key': key } };
      return unwrap(await client.api.POST('/pos/v1/client/terminalPayments', { body, params, fetch, signal })) as TerminalPayment;
    },
    // terminal_hold: the terminal is finishing the previous payment.
    (error) => (error.reason === 'terminal_hold' ? Math.min(error.retryAfterSeconds ?? 2, 10) : undefined),
    { attempts: HOLD_ATTEMPTS, signal },
  );
}

/**
 * Reads a terminal payment. With `since` (the version you hold) and `wait` (seconds, clamped to 25)
 * PayMe holds the answer until the payment changes; a final payment answers at once.
 * Guide: https://www.paymepos.com/docs/guides/point-of-sale-payments.md#follow-the-payment
 */
export async function getTerminalPayment(
  client: PaymeClient,
  uuid: string,
  hold?: { since: number; wait: number },
  options: CallOptions = {},
): Promise<TerminalPayment> {
  const wait = hold ? Math.min(hold.wait, MAX_HOLD_SECONDS) : 0;
  const result = await client.api.GET('/pos/v1/client/terminalPayments/{uuid}', {
    params: { path: { uuid }, query: hold ? { since: hold.since, wait } : {} },
    // PayMe holds the read at most `wait` plus 2 seconds; the timeout leaves room beyond that.
    fetch: callFetch(client, { timeoutMs: (wait + 10) * 1000 }),
    signal: options.signal,
  });
  return unwrap(result) as TerminalPayment;
}

/**
 * Follows a payment to its final state and returns it. `onChange` gets the payment as it stands,
 * then every change, the final one included. It uses held reads with the last `version`, so it
 * needs no webhook. A caller abort rejects with the abort reason and no further request is sent.
 * After a cancel keep waiting: a shopper who approves in time still ends `paid`.
 *
 * ```ts
 * const payment = await waitForTerminalPayment(client, uuid, { onChange: render });
 * ```
 * Guide: https://www.paymepos.com/docs/guides/point-of-sale-payments.md#follow-the-payment
 */
export async function waitForTerminalPayment(
  client: PaymeClient,
  uuid: string,
  options: CallOptions & { onChange?: (payment: TerminalPayment) => void } = {},
): Promise<TerminalPayment> {
  const { onChange } = options;
  let current = await getTerminalPayment(client, uuid, undefined, options);
  onChange?.(current);
  while (!current.final) {
    options.signal?.throwIfAborted();
    const next = await getTerminalPayment(client, uuid, { since: current.version, wait: MAX_HOLD_SECONDS }, options);
    // A held read that timed out answers the same version: wait again.
    if (next.version === current.version) continue;
    current = next;
    onChange?.(current);
  }
  return current;
}

/**
 * Asks the terminal to stop a payment. The shopper may still approve in time, so keep waiting
 * for the payment until it is final.
 * Guide: https://www.paymepos.com/docs/guides/point-of-sale-payments.md#cancel-a-payment
 */
export async function cancelTerminalPayment(
  client: PaymeClient,
  uuid: string,
  options: CallOptions = {},
): Promise<TerminalPayment> {
  const result = await client.api.POST('/pos/v1/client/terminalPayments/{uuid}/cancel', {
    params: { path: { uuid } },
    signal: options.signal,
  });
  return unwrap(result) as TerminalPayment;
}

/**
 * Lists the terminal payments of one reference, oldest change first.
 * Guide: https://www.paymepos.com/docs/guides/point-of-sale-payments.md#follow-the-payment
 */
export async function findTerminalPaymentsByReference(
  client: PaymeClient,
  reference: string,
  options: CallOptions = {},
): Promise<TerminalPayment[]> {
  const result = await client.api.GET('/pos/v1/client/terminalPayments', {
    params: { query: { reference, limit: 100 } },
    signal: options.signal,
  });
  return unwrap(result) as TerminalPayment[];
}

/**
 * Lists the terminals that can take a payment.
 * Guide: https://www.paymepos.com/docs/guides/point-of-sale-payments.md#find-a-terminal
 */
export async function listTerminals(client: PaymeClient, options: CallOptions = {}): Promise<Terminal[]> {
  const result = await client.api.GET('/pos/v1/client/terminalAvailability', { signal: options.signal });
  return unwrap(result) as Terminal[];
}

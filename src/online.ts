import { requireKey, unwrap, type CallOptions, type IdempotencyKey, type PaymeClient } from './client.ts';
import type { components as ClientComponents, operations as ClientOperations } from './generated/client.ts';

type Schemas = ClientComponents['schemas'];
type Money = Schemas['Money'];

/** A payment session as the API returns it: `state`, `paymentUrl`, and `paymentUuid` once an attempt exists. */
export type PaymentSession = Schemas['PaymentSession'];
/** A payment link as the API returns it: `status`, `url`, `amount`, `mode`. */
export type PaymentLink = Schemas['PaymentLinkDetail'];
/** A refund: starts `pending`, then becomes `received`, `failed` or `reversed`. */
export type Refund = Schemas['Refund'];

/** `pending | paid | expired | failed`. `paid` and `expired` are final. Treat an unknown state as not paid. */
export type PaymentSessionState = PaymentSession['state'];
/** `active | paid | expired | cancelled`. */
export type PaymentLinkState = PaymentLink['status'];


type RefundBody = NonNullable<ClientOperations['client.payments.refund']['requestBody']>['content']['application/json'];

export interface CreatePaymentSessionParams extends IdempotencyKey, CallOptions {
  /** Minor units, EUR only. */
  amount: Money;
  /** 1 to 255 characters; the payer sees it on the checkout page. */
  description: string;
  /** The online store (`stores.ecom.uuid` on a test client). */
  storeUuid: string;
  /** An `https` URL the payer returns to. */
  returnUrl: string;
  /** Your own reference, such as an order number. */
  reference?: string;
  shopperEmail?: string;
}

export interface CreatePaymentLinkParams extends IdempotencyKey, CallOptions {
  /** Minor units, EUR only, 50 to 5 000 000. For an open amount it is the prefilled amount. */
  amount: Money;
  description: string;
  /** The online store, or pass `checkoutPageUuid` instead. */
  storeUuid?: string;
  checkoutPageUuid?: string;
  /** `fixed` (default), or `open` to let the payer choose between `minAmount` and `maxAmount`. */
  amountType?: 'fixed' | 'open';
  /** Only with `amountType: 'open'`. */
  minAmount?: Money;
  /** Only with `amountType: 'open'`. */
  maxAmount?: Money;
  /** Only with `amountType: 'open'`; at most 4. */
  suggestedAmounts?: Money[];
  reference?: string;
  recipientName?: string;
  recipientEmail?: string;
  recipientPhone?: string;
  /** `single` closes the link after one payment, `reusable` keeps it open until it expires. */
  mode?: 'single' | 'reusable';
  /** ISO time between 1 hour and 60 days from now. */
  expiresAt?: string;
}

/** The refund body from the spec (`refundReason`, `refundReasonText`, `amount`), plus the payment and the key. */
export interface RefundPaymentParams extends RefundBody, IdempotencyKey, CallOptions {
  /** The payment uuid. For a terminal payment that is its `paymentUuid`, never the terminal payment `uuid`. */
  paymentUuid: string;
}


/**
 * Creates a hosted checkout for one payment. Redirect the payer to `paymentUrl`, then read the
 * outcome with {@link getPaymentSession}. Needs an online (`ecom`) key. The key goes in the
 * `Idempotency-Key` header, so a timeout, 5xx or 429 is retried with the same key and never makes
 * a second session.
 *
 * ```ts
 * const s = await createPaymentSession(client, { amount: { amount: 1250, currency: 'EUR' }, description: 'Order 10234',
 *   storeUuid, returnUrl: 'https://shop.example.com/return', idempotencyKey: 'order-10234-attempt-1' }); // pay with iDEAL | Wero
 * ```
 *
 * Guide: https://www.paymepos.com/docs/guides/checkout.md#create-a-payment-session (also #idempotency-keys)
 */
export async function createPaymentSession(client: PaymeClient, params: CreatePaymentSessionParams): Promise<PaymentSession> {
  const { idempotencyKey, signal, ...fields } = params;
  const key = requireKey(idempotencyKey);
  const result = await client.api.POST('/ecom/v1/client/paymentSessions', {
    body: fields,
    params: { header: { 'idempotency-key': key } },
    signal,
  });
  return unwrap<PaymentSession>(result);
}

/**
 * Reads one payment session. Poll it after the payer returns to learn the `state`; `paid` and
 * `expired` are final, and use `paymentUuid` to refund.
 *
 * Guide: https://www.paymepos.com/docs/guides/checkout.md#session-states
 */
export async function getPaymentSession(client: PaymeClient, uuid: string, options: CallOptions = {}): Promise<PaymentSession> {
  const result = await client.api.GET('/ecom/v1/client/paymentSessions/{uuid}', {
    params: { path: { uuid } },
    signal: options.signal,
  });
  return unwrap<PaymentSession>(result);
}

/**
 * Creates a payment link, for a fixed amount or an open one the payer chooses (`amountType: 'open'`
 * with `minAmount`, `maxAmount`, `suggestedAmounts`). Share the returned `url`. The key goes in the
 * `Idempotency-Key` header, so a retry returns the link that was made.
 *
 * Guide: https://www.paymepos.com/docs/guides/payment-links.md#create-a-link
 */
export async function createPaymentLink(client: PaymeClient, params: CreatePaymentLinkParams): Promise<PaymentLink> {
  const { idempotencyKey, signal, ...body } = params;
  const key = requireKey(idempotencyKey);
  const result = await client.api.POST('/ecom/v1/client/paymentRequests', {
    // The spec types this body as `unknown` (a oneOf of single and batch); the fields above are the single link.
    body: body as never,
    params: { header: { 'idempotency-key': key } },
    signal,
  });
  return unwrap<PaymentLink>(result);
}

/**
 * Cancels a payment link so it can no longer be paid. Safe to repeat: a cancelled link stays
 * cancelled. A paid single-use link answers 409 `payment_request_paid`. Sends no body.
 *
 * Guide: https://www.paymepos.com/docs/guides/payment-links.md#change-or-cancel-a-link
 */
export async function cancelPaymentLink(client: PaymeClient, uuid: string, options: CallOptions = {}): Promise<PaymentLink> {
  const result = await client.api.POST('/ecom/v1/client/paymentRequests/{uuid}/cancel', {
    params: { path: { uuid } },
    signal: options.signal,
  });
  return unwrap<PaymentLink>(result);
}

/**
 * Refunds a captured or settled payment, all of it or part. Pass `paymentUuid`: a terminal payment
 * is refunded by its `paymentUuid`, never its own `uuid` (that answers 404). A POS key refunds only
 * its own cloud terminal payments; online keys refund online payments. With `amount` it is a
 * partial refund; without, the body has no amount and what remains is refunded. The key goes in the
 * `Idempotency-Key` header. The refund starts `pending`; its outcome arrives later.
 *
 * Guide: https://www.paymepos.com/docs/guides/checkout.md#refunds
 */
export async function refundPayment(client: PaymeClient, params: RefundPaymentParams): Promise<Refund> {
  const { paymentUuid, idempotencyKey, signal, ...body } = params;
  const key = requireKey(idempotencyKey);
  const result = await client.api.POST('/finance/v1/client/payments/{uuid}/refund', {
    body,
    params: { path: { uuid: paymentUuid }, header: { 'idempotency-key': key } },
    signal,
  });
  return unwrap<Refund>(result);
}

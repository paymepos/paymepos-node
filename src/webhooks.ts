import { unwrap, type CallOptions, type PaymeClient } from './client.ts';
import type { operations } from './generated/client.ts';

type RequestJson<Name extends keyof operations> = operations[Name] extends {
  requestBody: { content: { 'application/json': infer Body } };
}
  ? Body
  : never;

/**
 * The envelope of a `terminalPayment.updated` event. `data` is the terminal payment; compare
 * `data.version` and keep the highest, because events can arrive out of order.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#terminal-payment-events
 */
export type TerminalPaymentUpdatedEvent = RequestJson<'webhooks.terminalPayment.updated'>;

/**
 * The envelope of a `payment.updated` event. `data.paymentRequestUuid` is the uuid of the payment
 * link for a payment made on a link, and `null` for any other payment.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#the-request
 */
export type PaymentUpdatedEvent = RequestJson<'webhooks.payment.updated'>;

/**
 * The envelope of a `refund.failed` event. `data.refundUuid` is `null` when PayMe holds no refund
 * for the reference.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#event-types
 */
export type RefundFailedEvent = RequestJson<'webhooks.refund.failed'>;

/**
 * The envelope of a `webhook.test` event, sent by `sendTestWebhook`. `data.example` is a fixed,
 * fake payment in the `payment.updated` shape.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#event-types
 */
export type WebhookTestEvent = RequestJson<'webhooks.webhook.test'>;

/**
 * Every event `verifyWebhook` can return. Narrow it on `type`. Ignore event types you do not
 * know: new ones are additive.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#event-types
 */
export type PaymeEvent = TerminalPaymentUpdatedEvent | PaymentUpdatedEvent | RefundFailedEvent | WebhookTestEvent;

/** Time a delivery's timestamp may be off the clock, in either direction (Standard Webhooks). */
const TOLERANCE_SECONDS = 300;
const SECRET_PREFIX = 'whsec_';

/** The headers of a delivery: a `Headers` object, or the plain record a Node framework hands over. */
export type WebhookHeaders = Headers | Record<string, string | string[] | undefined>;

/** The value of a delivery header (any case); throws an `Error` naming it when it is missing or empty. */
function requiredHeader(headers: WebhookHeaders, name: string): string {
  const raw = headers instanceof Headers ? headers.get(name) : Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const value = Array.isArray(raw) ? raw.join(' ') : raw;
  if (!value) throw new Error(`Missing ${name} header`);
  return value;
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/**
 * Checks PayMe's Standard Webhooks (v1) signature on the exact bytes received, and that the
 * timestamp is at most 5 minutes off, in either direction. Any matching `v1` entry in the
 * `webhook-signature` header is enough, so a secret rotation needs no downtime. Returns the
 * parsed event; throws an `Error` for a missing header, a bad secret, a stale timestamp or a
 * signature that does not match. Pass the raw body (a string, or the `Buffer` your framework
 * gives you), never re-serialised JSON. Uses WebCrypto only, so it runs on Node, Deno, Bun and
 * Workers. It throws a plain `Error`, not a `PaymeError`: nothing here came from an API answer.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#verify-the-signature
 */
export async function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: WebhookHeaders,
  secret: string,
): Promise<PaymeEvent> {
  const id = requiredHeader(headers, 'webhook-id');
  const timestamp = requiredHeader(headers, 'webhook-timestamp');
  const signatures = requiredHeader(headers, 'webhook-signature');

  if (!/^\d+$/.test(timestamp)) throw new Error('Invalid webhook-timestamp header');
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) {
    throw new Error('Webhook timestamp is outside the 5 minute tolerance');
  }

  let key: CryptoKey;
  try {
    const keyBytes = decodeBase64(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret);
    key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  } catch {
    throw new Error('Invalid webhook secret: expected whsec_ followed by base64');
  }

  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const body = typeof rawBody === 'string' ? encoder.encode(rawBody) : rawBody;
  const content = new Uint8Array(prefix.length + body.length);
  content.set(prefix);
  content.set(body, prefix.length);

  for (const entry of signatures.split(/\s+/)) {
    const comma = entry.indexOf(',');
    if (comma === -1 || entry.slice(0, comma) !== 'v1') continue;
    let signature: Uint8Array<ArrayBuffer>;
    try {
      signature = decodeBase64(entry.slice(comma + 1));
    } catch {
      continue;
    }
    // subtle.verify compares in constant time; there is no timingSafeEqual in standard WebCrypto.
    if (await crypto.subtle.verify('HMAC', key, signature, content)) {
      const text = typeof rawBody === 'string' ? rawBody : new TextDecoder().decode(rawBody);
      return JSON.parse(text) as PaymeEvent;
    }
  }
  throw new Error('No matching v1 signature in the webhook-signature header');
}


/** The input of `createWebhook`. The URL must be https and public. */
export type CreateWebhookInput = RequestJson<'client.webhooks.create'>;

/** A channel a webhook subscription can be limited to. Leave `channels` out for every channel. */
export type WebhookChannel = NonNullable<CreateWebhookInput['channels']>[number];

/** An event type a subscription can ask for. `webhook.test` is sent on request and is not listed. */
export type WebhookEventType = CreateWebhookInput['eventTypes'][number];

type ListJson = operations['client.webhooks.paginate']['responses'][200]['content']['application/json'];

/** A webhook subscription as the list returns it: target URL, event types, channels, status. */
export type Webhook = NonNullable<ListJson['data']>[number];

/** The answer of create and rotate. `secret` starts with `whsec_` and is shown once. */
export interface WebhookSecret {
  uuid: string;
  secret: string;
  secretLast4: string;
}

/**
 * Lists the webhook subscriptions (up to 100), newest first. List before you create, and reuse
 * or repair one you already have.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#set-up-an-endpoint
 */
export async function listWebhooks(client: PaymeClient, options: CallOptions = {}): Promise<Webhook[]> {
  const result = await client.api.GET('/webhooks/v1/client/webhooks', {
    params: { query: { limit: 100 } },
    signal: options.signal,
  });
  return unwrap<Webhook[]>(result);
}

/**
 * Creates a subscription. The answer holds the `whsec_` secret once and never again: store it in
 * environment config. If the answer was lost, rotate the secret instead of creating a second one.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#set-up-an-endpoint
 */
export async function createWebhook(
  client: PaymeClient,
  input: CreateWebhookInput,
  options: CallOptions = {},
): Promise<WebhookSecret> {
  const result = await client.api.POST('/webhooks/v1/client/webhooks', { body: input, signal: options.signal });
  return unwrap(result) as WebhookSecret;
}

/**
 * Gives a subscription a new secret, for when the old one was lost or a create answer never
 * arrived. The old secret keeps signing for 24 hours unless `previousSecret` is `'revoke'`.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#rotate-the-secret
 */
export async function rotateWebhookSecret(
  client: PaymeClient,
  uuid: string,
  options: CallOptions & { previousSecret?: 'revoke' } = {},
): Promise<WebhookSecret> {
  const { signal, ...body } = options;
  const result = await client.api.POST('/webhooks/v1/client/webhooks/{uuid}/rotateSecret', {
    params: { path: { uuid } },
    body,
    signal,
  });
  return unwrap(result) as WebhookSecret;
}

/**
 * Queues a signed `webhook.test` event to a subscription and returns the uuid of the test
 * delivery. At most 10 tests per subscription per hour; the 11th rejects with status 429.
 * Guide: https://www.paymepos.com/docs/guides/webhooks.md#set-up-an-endpoint
 */
export async function sendTestWebhook(
  client: PaymeClient,
  uuid: string,
  options: CallOptions = {},
): Promise<{ uuid: string }> {
  const result = await client.api.POST('/webhooks/v1/client/webhooks/{uuid}/test', {
    params: { path: { uuid } },
    signal: options.signal,
  });
  return unwrap(result) as { uuid: string };
}

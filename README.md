# @paymepos/node

The TypeScript SDK for the PayMe (paymepos.com) API: terminal payments, hosted checkout, payment links and webhooks, plus free test keys without an account.

> Status: pre-1.0. Releases go out on the `next` dist-tag: `npm install @paymepos/node@next`.

## Prompt for your coding agent

```
Add PayMe payments to this app with @paymepos/node: run `npx @paymepos/node setup --source <this-app>` to get free test keys, read the README, build the payment flow, then run `npx @paymepos/node verify --recipe <slug>` until it exits 0.
```

## Install

```sh
npm install @paymepos/node@next
npx @paymepos/node setup --source <your-app>   # free test keys in .env, no account needed
```

`setup` writes `PAYME_TEST_POS_KEY`, `PAYME_TEST_ECOM_KEY`, `PAYME_TEST_STORE_UUID` and `PAYME_TERMINAL_UUID` to `.env` (keep it out of git) and prints a claim link that keeps the test client. Keys are never printed. Guide: [Get test keys](https://www.paymepos.com/docs/guides/quickstart.md#get-test-keys-without-an-account).

```sh
npx @paymepos/node verify --recipe <slug>   # exit 0 when the integration status shows the recipe done
npx @paymepos/node webhooks test <uuid>     # send a test event to a webhook subscription
```

From code, `import { setup } from '@paymepos/node/setup'` does the same as the command (Node only).

## The client

```ts
import { createPaymeClient } from '@paymepos/node';

const client = createPaymeClient({ key: process.env.PAYME_TEST_POS_KEY! });
```

- The key prefix (`test_` or `live_`) picks the API host. `PAYME_API_BASE_URL` or the `baseUrl` option overrides it.
- Failed calls throw a `PaymeError` with `status`, `reason` and `retryAfterSeconds`. Branch on `reason`.
- Requests time out after 15 s and are retried on a timeout, 5xx or 429. A POST is only retried when it carries an idempotency key.
- Every helper takes the client first and `{ signal }` last.

## Idempotency keys

Start terminal payment, create payment session, create payment link and refund all require an `idempotencyKey`. Generate it per attempt and **store it before you send the request**. After a timeout or a crash, repeat the request with the same key and you get the same payment back, never a second one. `createTestSandbox` works the same way.

## Terminal payments

```ts
import { startTerminalPayment, waitForTerminalPayment } from '@paymepos/node';

const payment = await startTerminalPayment(client, {
  terminalUuid,
  amount: { amount: 1000, currency: 'EUR' }, // minor units
  reference: 'order-10234',
  idempotencyKey,
});
const final = await waitForTerminalPayment(client, payment.uuid, { onChange: (p) => console.log(p.status) });
```

Also: `getTerminalPayment`, `cancelTerminalPayment`, `findTerminalPaymentsByReference`, `listTerminals`. A start can answer `not_charged` with `final: true`: read `status`, not just the HTTP success. Following needs no webhook. Guide: [Point of sale payments](https://www.paymepos.com/docs/guides/point-of-sale-payments.md#start-a-payment). Full file: [`examples/terminal-payment.ts`](examples/terminal-payment.ts).

## Online checkout and payment links

```ts
import { createPaymentSession, getPaymentSession } from '@paymepos/node';

const session = await createPaymentSession(ecomClient, {
  amount: { amount: 1250, currency: 'EUR' },
  description: 'Order 10234',
  storeUuid,
  returnUrl: 'https://shop.example.com/return',
  idempotencyKey,
});
// Redirect the payer to session.paymentUrl (iDEAL | Wero), then read the outcome:
const { state } = await getPaymentSession(ecomClient, session.uuid); // pending | paid | expired | failed
```

Also: `createPaymentLink`, `cancelPaymentLink`, `refundPayment`. Guides: [Checkout](https://www.paymepos.com/docs/guides/checkout.md#create-a-payment-session), [Payment links](https://www.paymepos.com/docs/guides/payment-links.md#create-a-link), [Refunds](https://www.paymepos.com/docs/guides/checkout.md#refunds). Full file: [`examples/checkout-session.ts`](examples/checkout-session.ts).

## Webhooks

```ts
import { verifyWebhook } from '@paymepos/node';

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text(); // the exact bytes, never re-serialised JSON
  const event = await verifyWebhook(rawBody, request.headers, process.env.PAYME_WEBHOOK_SECRET!);
  // Dedupe on the `webhook-id` header, then read the object from the API before you act.
  return new Response(null, { status: 204 });
}
```

`verifyWebhook` throws on a bad signature or a stale timestamp. Narrow the returned `PaymeEvent` on `type` and ignore types you do not know. Manage subscriptions with `listWebhooks`, `createWebhook`, `rotateWebhookSecret` and `sendTestWebhook`. Guide: [Receiving webhooks](https://www.paymepos.com/docs/guides/webhooks.md#verify-the-signature).

## Test platform

```ts
import { createTestPayment, getIntegrationStatus, waitForPaymentSession } from '@paymepos/node';

await createTestPayment(ecomClient, { paymentSessionUuid: session.uuid, outcome: 'authorised' }); // or 'refused'
const paid = await waitForPaymentSession(ecomClient, session.uuid);
const { recipes } = await getIntegrationStatus(client);
const done = recipes.find((recipe) => recipe.slug === 'checkout')?.done;
```

`createTestSandbox` creates a test client without an account. On the virtual terminal the last two digits of the amount pick the outcome: 00 approved, 05 declined, 10 not charged, 30 approved after 60 seconds. Guides: [Pay it without a browser](https://www.paymepos.com/docs/guides/checkout.md#pay-it-without-a-browser), [Build a recipe](https://www.paymepos.com/docs/guides/quickstart.md#build-a-recipe).

## Runtimes

Node 22 or later, Deno 2 or later, Bun and Cloudflare Workers. The library uses only `fetch`, `AbortSignal` and WebCrypto, and has one runtime dependency (`openapi-fetch`). Only `@paymepos/node/setup` and the `paymepos` command need Node.

```ts
// Deno
import { createPaymeClient } from 'npm:@paymepos/node';
```

On Workers, read keys from `env` bindings and pass them to `createPaymeClient({ key: env.PAYME_TEST_POS_KEY })`. There is no `.env` file.

## License

MIT

// Create a hosted checkout session, pay it without a browser on the test platform, and wait for the outcome.
// Needs PAYME_TEST_ECOM_KEY and PAYME_TEST_STORE_UUID in the environment: run `npx @paymepos/node setup --source <your-app>` first.
import { createPaymeClient, createPaymentSession, createTestPayment, waitForPaymentSession } from '@paymepos/node';

const key = process.env.PAYME_TEST_ECOM_KEY;
const storeUuid = process.env.PAYME_TEST_STORE_UUID;
if (!key || !storeUuid) throw new Error('Set PAYME_TEST_ECOM_KEY and PAYME_TEST_STORE_UUID (run `npx @paymepos/node setup`).');

const client = createPaymeClient({ key });

// Store this key with your order BEFORE you create the session; reuse it only to retry the same request.
const idempotencyKey = 'order-10234-attempt-1';

const session = await createPaymentSession(client, {
  amount: { amount: 1250, currency: 'EUR' }, // minor units: 12.50 euro
  description: 'Order 10234',
  storeUuid,
  returnUrl: 'https://shop.example.com/return',
  reference: 'order-10234',
  idempotencyKey,
});
// In a real shop you redirect the payer to session.paymentUrl (iDEAL | Wero and more).

// On the test platform there is no payer: pay the session from code.
await createTestPayment(client, { paymentSessionUuid: session.uuid, outcome: 'authorised' });

const final = await waitForPaymentSession(client, session.uuid);
console.log(`Session ${final.state}`);

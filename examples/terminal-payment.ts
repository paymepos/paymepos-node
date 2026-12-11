// Start a terminal payment and follow it to its final state.
// Needs PAYME_TEST_POS_KEY and PAYME_TERMINAL_UUID in the environment: run `npx @paymepos/node setup --source <your-app>` first.
import { createPaymeClient, startTerminalPayment, waitForTerminalPayment } from '@paymepos/node';

const key = process.env.PAYME_TEST_POS_KEY;
const terminalUuid = process.env.PAYME_TERMINAL_UUID;
if (!key || !terminalUuid) throw new Error('Set PAYME_TEST_POS_KEY and PAYME_TERMINAL_UUID (run `npx @paymepos/node setup`).');

const client = createPaymeClient({ key });

// Store this key with your order BEFORE you start the payment. After a timeout or a crash,
// start again with the same key and you get the same payment back, never a second charge.
const idempotencyKey = 'order-10234-attempt-1';

const started = await startTerminalPayment(client, {
  terminalUuid,
  amount: { amount: 1000, currency: 'EUR' }, // minor units; on the virtual terminal 10.00 is approved
  reference: 'order-10234',
  idempotencyKey,
});

// A start can already be final (`not_charged`), so read `status`, not just the HTTP success.
const last = await waitForTerminalPayment(client, started.uuid, {
  onChange: (payment) => console.log(`status ${payment.status} (version ${payment.version})`),
});

console.log(last.status === 'paid' ? 'Paid.' : `Not paid: ${last.status}${last.canRetry ? ' (a new attempt is safe)' : ''}`);

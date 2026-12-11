import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPaymeClient } from '../src/client.ts';
import { PaymeError } from '../src/errors.ts';
import {
  cancelPaymentLink,
  createPaymentLink,
  createPaymentSession,
  getPaymentSession,
  refundPayment,
  type PaymentLinkState,
  type PaymentSessionState,
} from '../src/online.ts';
import { ok, problem, queuedFetch, type Answer } from './helpers.ts';

const STORE = '9b2e6f1a-3c4d-4e5f-8a7b-1c2d3e4f5a6b';
const money = (amount: number) => ({ amount, currency: 'EUR' as const });

function setup(answers: Answer[]) {
  const stub = queuedFetch(answers);
  const client = createPaymeClient({ key: 'test_abc', fetch: stub.fetch });
  return { client, calls: stub.calls };
}

const session = {
  amount: money(1250),
  description: 'Order 10234',
  reference: 'ORDER-10234',
  returnUrl: 'https://shop.example.com/return',
  storeUuid: STORE,
  idempotencyKey: 'order-10234-attempt-1',
};

test('create session sends the fields and the key header, returns paymentUrl', async () => {
  const { client, calls } = setup([ok({ uuid: 's1', state: 'pending', paymentUrl: 'https://pay.example/s1' }, 201)]);
  const created = await createPaymentSession(client, session);
  assert.equal(created.paymentUrl, 'https://pay.example/s1');
  assert.equal(calls[0]?.method, 'POST');
  assert.match(calls[0]?.url ?? '', /\/ecom\/v1\/client\/paymentSessions$/);
  assert.equal(calls[0]?.headers.get('idempotency-key'), 'order-10234-attempt-1');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), {
    amount: money(1250),
    description: 'Order 10234',
    reference: 'ORDER-10234',
    returnUrl: 'https://shop.example.com/return',
    storeUuid: STORE,
  });
});

test('create session retries a 503 with the same key', async () => {
  const { client, calls } = setup([problem(503, 'unavailable', { 'Retry-After': '0' }), ok({ uuid: 's1' }, 201)]);
  await createPaymentSession(client, session);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.headers.get('idempotency-key'), 'order-10234-attempt-1');
});

test('create session without a usable key throws before sending', async () => {
  const { client, calls } = setup([]);
  const bad = [undefined, '', 'x'.repeat(256)] as unknown as string[];
  for (const idempotencyKey of bad) {
    await assert.rejects(createPaymentSession(client, { ...session, idempotencyKey }), TypeError);
  }
  assert.equal(calls.length, 0);
});

test('get session returns the state typed as the union', async () => {
  const { client, calls } = setup([ok({ uuid: 's1', state: 'paid', paymentUuid: 'p1' })]);
  const found = await getPaymentSession(client, 's1');
  const state: PaymentSessionState = found.state;
  assert.equal(state, 'paid');
  assert.equal(calls[0]?.method, 'GET');
  assert.match(calls[0]?.url ?? '', /\/paymentSessions\/s1$/);
});

test('get session passes the caller signal and rejects with its reason', async () => {
  const seen = (input: string | URL | Request): Promise<Response> => {
    const signal = (input as Request).signal;
    return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve(ok({}));
  };
  const client = createPaymeClient({ key: 'test_abc', fetch: seen as typeof fetch });
  const controller = new AbortController();
  controller.abort(new Error('stop'));
  await assert.rejects(getPaymentSession(client, 's1', { signal: controller.signal }), /stop/);
});

test('get session surfaces a 404 as PaymeError', async () => {
  const { client } = setup([problem(404, 'payment_session_not_found')]);
  await assert.rejects(getPaymentSession(client, 'nope'), (e: unknown) => e instanceof PaymeError && e.status === 404);
});

test('create link with a fixed amount sends the body and the key header', async () => {
  const { client, calls } = setup([ok({ uuid: 'l1', status: 'active', url: 'https://pay.example/r/l1' }, 201)]);
  const link = await createPaymentLink(client, {
    amount: money(2500),
    description: 'Invoice 42',
    storeUuid: STORE,
    reference: 'INV-42',
    idempotencyKey: 'link-1',
  });
  const status: PaymentLinkState = link.status;
  assert.equal(status, 'active');
  assert.match(calls[0]?.url ?? '', /\/ecom\/v1\/client\/paymentRequests$/);
  assert.equal(calls[0]?.headers.get('idempotency-key'), 'link-1');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), {
    amount: money(2500),
    description: 'Invoice 42',
    storeUuid: STORE,
    reference: 'INV-42',
  });
});

test('create link with an open amount sends the amount rules', async () => {
  const { client, calls } = setup([ok({ uuid: 'l2', status: 'active' }, 201)]);
  await createPaymentLink(client, {
    amount: money(2500),
    amountType: 'open',
    minAmount: money(500),
    maxAmount: money(10000),
    suggestedAmounts: [money(1000), money(2500)],
    description: 'Donation',
    storeUuid: STORE,
    mode: 'reusable',
    idempotencyKey: 'link-2',
  });
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), {
    amount: money(2500),
    amountType: 'open',
    minAmount: money(500),
    maxAmount: money(10000),
    suggestedAmounts: [money(1000), money(2500)],
    description: 'Donation',
    storeUuid: STORE,
    mode: 'reusable',
  });
});

test('create link without a key throws before sending', async () => {
  const { client, calls } = setup([]);
  await assert.rejects(
    createPaymentLink(client, { amount: money(2500), description: 'x', storeUuid: STORE, idempotencyKey: '' }),
    TypeError,
  );
  assert.equal(calls.length, 0);
});

test('create link surfaces a 409 key reuse with its reason', async () => {
  const { client } = setup([problem(409, 'idempotency_key_reused')]);
  await assert.rejects(
    createPaymentLink(client, { amount: money(2500), description: 'x', storeUuid: STORE, idempotencyKey: 'k' }),
    (e: unknown) => e instanceof PaymeError && e.reason === 'idempotency_key_reused',
  );
});

test('cancel link posts with no body and returns cancelled', async () => {
  const { client, calls } = setup([ok({ uuid: 'l1', status: 'cancelled' })]);
  const link = await cancelPaymentLink(client, 'l1');
  const status: PaymentLinkState = link.status;
  assert.equal(status, 'cancelled');
  assert.equal(calls[0]?.method, 'POST');
  assert.match(calls[0]?.url ?? '', /\/paymentRequests\/l1\/cancel$/);
  assert.equal(calls[0]?.body, '');
});

test('cancel link carries no key, so a 503 is not retried (R7); the caller signal is passed', async () => {
  const { client, calls } = setup([problem(503, 'unavailable', { 'Retry-After': '0' }), ok({ status: 'cancelled' })]);
  const controller = new AbortController();
  await assert.rejects(cancelPaymentLink(client, 'l1', { signal: controller.signal }), (e: unknown) => e instanceof PaymeError && e.status === 503);
  assert.equal(calls.length, 1);
});

test('refund without an amount has no amount field and sends the key header', async () => {
  const { client, calls } = setup([ok({ uuid: 'r1', paymentUuid: 'p1', status: 'pending' }, 201)]);
  const refund = await refundPayment(client, {
    paymentUuid: 'p1',
    refundReason: 'customerCancelled',
    idempotencyKey: 'refund-1',
  });
  assert.equal(refund.status, 'pending');
  assert.match(calls[0]?.url ?? '', /\/finance\/v1\/client\/payments\/p1\/refund$/);
  assert.equal(calls[0]?.headers.get('idempotency-key'), 'refund-1');
  const body = JSON.parse(calls[0]?.body ?? '');
  assert.deepEqual(body, { refundReason: 'customerCancelled' });
  assert.equal('amount' in body, false);
});

test('refund with an amount and text sends a partial refund', async () => {
  const { client, calls } = setup([ok({ uuid: 'r2', status: 'pending' }, 201)]);
  await refundPayment(client, {
    paymentUuid: 'p1',
    refundReason: 'other',
    refundReasonText: 'goodwill',
    amount: money(1000),
    idempotencyKey: 'refund-2',
  });
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), {
    refundReason: 'other',
    refundReasonText: 'goodwill',
    amount: money(1000),
  });
});

test('refund without a key throws before sending', async () => {
  const { client, calls } = setup([]);
  await assert.rejects(
    refundPayment(client, { paymentUuid: 'p1', refundReason: 'duplicate', idempotencyKey: '' }),
    TypeError,
  );
  assert.equal(calls.length, 0);
});

test('refund 409 surfaces as PaymeError with its reason', async () => {
  const { client } = setup([problem(409, 'refund_pending')]);
  await assert.rejects(
    refundPayment(client, { paymentUuid: 'p1', refundReason: 'duplicate', idempotencyKey: 'k' }),
    (e: unknown) => e instanceof PaymeError && e.status === 409 && e.reason === 'refund_pending',
  );
});

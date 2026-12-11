import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createPaymeClient } from '../src/client.ts';
import { PaymeError } from '../src/errors.ts';
import type { IntegrationStatus, TestSandbox } from '../src/extra-paths.ts';
import {
  createTestPayment,
  createTestSandbox,
  getIntegrationStatus,
  waitForPaymentSession,
} from '../src/test-platform.ts';
import { drive, ok, problem, queuedFetch, type Answer } from './helpers.ts';

const SESSION = '11111111-1111-4111-8111-111111111111';
const LINK = '33333333-3333-4333-8333-333333333333';
const sandbox: TestSandbox = {
  client: { uuid: 'c' },
  stores: { pos: { uuid: 'p' }, ecom: { uuid: 'e' } },
  terminal: { uuid: 't', terminalId: 'T1' },
  apiKeys: { ecom: 'test_ecom', pos: 'test_pos' },
  claim: { url: 'https://example.test/claim', expiresAt: '2030-01-01T00:00:00Z' },
};
const sandboxInput = { idempotencyKey: 'idem-1', appDescription: 'My shop', company: 'Acme', source: 'sdk' };
const session = (state: string) => ({ uuid: SESSION, state });

const setup = (answers: Answer[], key = 'test_abc') => {
  const stub = queuedFetch(answers);
  return { client: createPaymeClient({ key, fetch: stub.fetch }), calls: stub.calls };
};

const settle = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

const fakeClock = (t: TestContext) => t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

// createTestSandbox

test('sandbox: 201 returns the sandbox; sends the key and body, no Authorization, 70 s timeout', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const { client, calls } = setup([ok(sandbox, 201)]);
  assert.deepEqual(await createTestSandbox(client, sandboxInput), sandbox);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/authentication/v1/auth/testSandboxes');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.get('Idempotency-Key'), 'idem-1');
  assert.equal(calls[0].headers.get('Authorization'), null);
  assert.deepEqual(JSON.parse(calls[0].body ?? ''), { appDescription: 'My shop', company: 'Acme', source: 'sdk' });
  assert.equal(timeout.mock.calls[0].arguments[0], 70_000);
});

test('sandbox: the client key is never sent to the route', async () => {
  const { client, calls } = setup([ok(sandbox, 200)]);
  const result = await createTestSandbox(client, sandboxInput);
  assert.equal(result.apiKeys.pos, 'test_pos');
  assert.equal(new URL(calls[0].url).pathname, '/authentication/v1/auth/testSandboxes');
  assert.equal(calls[0].headers.get('Authorization'), null);
});

test('sandbox: 409 with Retry-After waits, then 201 returns it; same key and body', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([problem(409, 'request_in_progress', { 'Retry-After': '3' }), ok(sandbox, 201)]);
  const promise = createTestSandbox(client, sandboxInput);
  assert.equal(await drive(t, promise), 3);
  assert.deepEqual(await promise, sandbox);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.get('Idempotency-Key'), 'idem-1');
  assert.equal(calls[1].body, calls[0].body);
});

test('sandbox: 409 without Retry-After throws at once', async () => {
  const { client, calls } = setup([problem(409, 'idempotency_key_reused'), ok(sandbox, 201)]);
  await assert.rejects(createTestSandbox(client, sandboxInput), (e: unknown) => e instanceof PaymeError && e.status === 409);
  assert.equal(calls.length, 1);
});

test('sandbox: a long Retry-After is capped at 30 s', async (t) => {
  fakeClock(t);
  const { client } = setup([problem(409, 'x', { 'Retry-After': '600' }), ok(sandbox, 201)]);
  const promise = createTestSandbox(client, sandboxInput);
  assert.equal(await drive(t, promise), 30);
  await promise;
});

test('sandbox: four 503 then 201 returns; 503 without Retry-After waits 5 s each', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([...Array.from({ length: 4 }, () => problem(503, 'unavailable')), ok(sandbox, 201)]);
  const promise = createTestSandbox(client, sandboxInput);
  assert.equal(await drive(t, promise), 20);
  assert.deepEqual(await promise, sandbox);
  assert.equal(calls.length, 5);
});

test('sandbox: five 503 throw after exactly five requests', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([...Array.from({ length: 6 }, () => problem(503, 'unavailable', { 'Retry-After': '1' })), ok(sandbox)]);
  const error = await (async () => {
    const settled = settle(createTestSandbox(client, sandboxInput));
    await drive(t, settled);
    return settled;
  })();
  assert.ok(error instanceof PaymeError && error.status === 503);
  assert.equal(calls.length, 5);
});

test('sandbox: another error and a network failure are thrown at once', async () => {
  const forbidden = setup([problem(404, 'not_found'), ok(sandbox)]);
  await assert.rejects(createTestSandbox(forbidden.client, sandboxInput), (e: unknown) => e instanceof PaymeError && e.status === 404);
  assert.equal(forbidden.calls.length, 1);
  const down = setup([new Error('boom')]);
  await assert.rejects(createTestSandbox(down.client, sandboxInput), (e: unknown) => e instanceof PaymeError && e.status === 0);
});

test('sandbox: the overall deadline stops the loop before the attempts run out', async (t) => {
  fakeClock(t);
  let calls = 0;
  const slow = (async () => {
    calls += 1;
    t.mock.timers.tick(100_000);
    return problem(503, 'unavailable', { 'Retry-After': '1' });
  }) as unknown as typeof fetch;
  const client = createPaymeClient({ key: 'test_abc', fetch: slow });
  const settled = settle(createTestSandbox(client, sandboxInput));
  await drive(t, settled);
  const error = await settled;
  assert.ok(error instanceof PaymeError && error.status === 503);
  assert.equal(calls, 2);
});

test('sandbox: needs an idempotency key before sending; abort during the wait rejects with the reason', async (t) => {
  const { client, calls } = setup([ok(sandbox)]);
  await assert.rejects(createTestSandbox(client, { ...sandboxInput, idempotencyKey: '' }), TypeError);
  assert.equal(calls.length, 0);
  fakeClock(t);
  const waiting = setup([problem(409, 'x', { 'Retry-After': '5' }), ok(sandbox)]);
  const controller = new AbortController();
  const settled = settle(createTestSandbox(waiting.client, sandboxInput, { signal: controller.signal }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error('stop'));
  assert.equal(((await settled) as Error).message, 'stop');
  assert.equal(waiting.calls.length, 1);
});

// getIntegrationStatus

const status: IntegrationStatus = { recipes: [{ slug: 'checkout', done: true }, { slug: 'terminal', done: false, seen: ['paid'] }] };

test('integration status is read with the key', async () => {
  const { client, calls } = setup([ok(status)]);
  assert.deepEqual(await getIntegrationStatus(client), status);
  assert.equal(new URL(calls[0].url).pathname, '/developers/v1/client/integrationStatus');
  assert.equal(calls[0].headers.get('Authorization'), 'Bearer test_abc');
});

// createTestPayment

test('AE4: a live key throws before any request', async () => {
  const { client, calls } = setup([ok(session('pending'), 202)], 'live_abc');
  await assert.rejects(createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' }), /live/);
  assert.equal(calls.length, 0);
});

test('test payment: a session is sent with exactly paymentSessionUuid and outcome', async () => {
  const { client, calls } = setup([ok(session('pending'), 202)]);
  const result = await createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' });
  assert.equal(result.state, 'pending');
  assert.equal(new URL(calls[0].url).pathname, '/ecom/v1/client/testPayments');
  assert.deepEqual(JSON.parse(calls[0].body ?? ''), { paymentSessionUuid: SESSION, outcome: 'authorised' });
});

test('test payment: a link is sent with paymentRequestUuid, outcome and an open amount', async () => {
  const { client, calls } = setup([ok(session('pending'), 202)]);
  const amount = { amount: 2500, currency: 'EUR' };
  await createTestPayment(client, { paymentRequestUuid: LINK, outcome: 'refused', amount });
  assert.deepEqual(JSON.parse(calls[0].body ?? ''), { paymentRequestUuid: LINK, outcome: 'refused', amount });
});

test('test payment: both targets or none throw before sending', async () => {
  const { client, calls } = setup([ok(session('pending'), 202)]);
  // @ts-expect-error exactly one target
  await assert.rejects(createTestPayment(client, { paymentSessionUuid: SESSION, paymentRequestUuid: LINK, outcome: 'authorised' }), TypeError);
  // @ts-expect-error exactly one target
  await assert.rejects(createTestPayment(client, { outcome: 'authorised' }), TypeError);
  assert.equal(calls.length, 0);
});

test('test payment: 502 then 202 returns the session; same body; wrapper does not add attempts', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([problem(502, 'payment_service_unavailable'), ok(session('pending'), 202)]);
  const promise = createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' });
  assert.equal(await drive(t, promise), 2);
  assert.equal((await promise).uuid, SESSION);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body, calls[0].body);
});

test('test payment: 502 with Retry-After waits that long', async (t) => {
  fakeClock(t);
  const { client } = setup([problem(502, 'payment_service_unavailable', { 'Retry-After': '3' }), ok(session('pending'), 202)]);
  const promise = createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' });
  assert.equal(await drive(t, promise), 3);
  await promise;
});

test('test payment: 429 with Retry-After waits that long, then retries; without it waits 5 s', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([
    problem(429, 'payment_request_mint_cap_reached', { 'Retry-After': '4' }),
    problem(429, 'payment_request_mint_cap_reached'),
    ok(session('pending'), 202),
  ]);
  const promise = createTestPayment(client, { paymentRequestUuid: LINK, outcome: 'authorised' });
  assert.equal(await drive(t, promise), 9);
  await promise;
  assert.equal(calls.length, 3);
});

test('test payment: a 429 that clears only after the cap (daily limit) throws at once', async () => {
  const { client, calls } = setup([problem(429, 'test_payment_limit_reached', { 'Retry-After': '3600' }), ok(session('pending'), 202)]);
  await assert.rejects(
    createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' }),
    (e: unknown) => e instanceof PaymeError && e.reason === 'test_payment_limit_reached',
  );
  assert.equal(calls.length, 1);
});

test('test payment: four 502 throw after exactly four requests', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([...Array.from({ length: 5 }, () => problem(502, 'payment_service_unavailable')), ok(session('pending'), 202)]);
  const settled = settle(createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' }));
  await drive(t, settled);
  const error = await settled;
  assert.ok(error instanceof PaymeError && error.status === 502);
  assert.equal(calls.length, 4);
});

test('test payment: other answers are thrown at once (404 route not deployed, 409, 503)', async () => {
  for (const [status, reason] of [[404, 'test_payments_unavailable'], [409, 'session_already_paid'], [503, 'service_unavailable']] as const) {
    const { client, calls } = setup([problem(status, reason), ok(session('pending'), 202)]);
    await assert.rejects(
      createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' }),
      (e: unknown) => e instanceof PaymeError && e.status === status && e.reason === reason,
    );
    assert.equal(calls.length, 1);
  }
});

test('test payment: the overall deadline stops the loop; abort during the wait rejects with the reason', async (t) => {
  fakeClock(t);
  let count = 0;
  const slow = (async () => {
    count += 1;
    t.mock.timers.tick(70_000);
    return problem(502, 'payment_service_unavailable');
  }) as unknown as typeof fetch;
  const slowSettled = settle(
    createTestPayment(createPaymeClient({ key: 'test_abc', fetch: slow }), { paymentSessionUuid: SESSION, outcome: 'authorised' }),
  );
  await drive(t, slowSettled);
  const error = await slowSettled;
  assert.ok(error instanceof PaymeError && error.status === 502);
  assert.equal(count, 2);

  const waiting = setup([problem(502, 'payment_service_unavailable'), ok(session('pending'), 202)]);
  const controller = new AbortController();
  const settled = settle(createTestPayment(waiting.client, { paymentSessionUuid: SESSION, outcome: 'authorised' }, { signal: controller.signal }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error('stop'));
  assert.equal(((await settled) as Error).message, 'stop');
  assert.equal(waiting.calls.length, 1);
});

// waitForPaymentSession

test('wait: pending, pending, paid returns paid after two waits', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([ok(session('pending')), ok(session('pending')), ok(session('paid'))]);
  const promise = waitForPaymentSession(client, SESSION);
  assert.equal(await drive(t, promise), 4);
  assert.equal((await promise).state, 'paid');
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[0].url).pathname, `/ecom/v1/client/paymentSessions/${SESSION}`);
});

test('wait: failed and expired are final too', async () => {
  for (const state of ['failed', 'expired', 'paid']) {
    const { client, calls } = setup([ok(session(state))]);
    assert.equal((await waitForPaymentSession(client, SESSION)).state, state);
    assert.equal(calls.length, 1);
  }
});

test('wait: never final throws after 60 s, one read every 2 s', async (t) => {
  fakeClock(t);
  const { client, calls } = setup(Array.from({ length: 40 }, () => ok(session('pending'))));
  const settled = settle(waitForPaymentSession(client, SESSION));
  assert.equal(await drive(t, settled), 60);
  const error = await settled;
  assert.ok(error instanceof Error && /still pending after 60 s/.test(error.message));
  assert.equal(calls.length, 31);
});

test('wait: abort during the wait rejects with the reason; an API error is thrown', async (t) => {
  fakeClock(t);
  const { client, calls } = setup([ok(session('pending')), ok(session('paid'))]);
  const controller = new AbortController();
  const settled = settle(waitForPaymentSession(client, SESSION, { signal: controller.signal }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error('stop'));
  assert.equal(((await settled) as Error).message, 'stop');
  assert.equal(calls.length, 1);
  const failing = setup([problem(404, 'session_not_found')]);
  await assert.rejects(waitForPaymentSession(failing.client, SESSION), (e: unknown) => e instanceof PaymeError && e.status === 404);
});

test('a caller abort mid-request rejects with its reason and is not retried', async () => {
  const hanging = ((_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as typeof fetch;
  const client = createPaymeClient({ key: 'test_abc', fetch: hanging });
  for (const run of [
    (signal: AbortSignal) => createTestSandbox(client, sandboxInput, { signal }),
    (signal: AbortSignal) => createTestPayment(client, { paymentSessionUuid: SESSION, outcome: 'authorised' }, { signal }),
  ]) {
    const controller = new AbortController();
    const settled = settle(run(controller.signal));
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort(new Error('stop'));
    assert.equal(((await settled) as Error).message, 'stop');
  }
});

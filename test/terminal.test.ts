import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPaymeClient } from '../src/client.ts';
import { PaymeError } from '../src/errors.ts';
import {
  cancelTerminalPayment,
  findTerminalPaymentsByReference,
  getTerminalPayment,
  listTerminals,
  startTerminalPayment,
  type TerminalPayment,
  waitForTerminalPayment,
} from '../src/terminal.ts';
import { drive, ok, problem, queuedFetch, type Answer } from './helpers.ts';

const UUID = '11111111-1111-4111-8111-111111111111';
const TERMINAL = '22222222-2222-4222-8222-222222222222';

const payment = (over: Partial<TerminalPayment> = {}): TerminalPayment => ({
  uuid: UUID,
  status: 'in_progress',
  version: 1,
  final: false,
  canRetry: false,
  amount: { amount: 1250, currency: 'EUR' },
  currency: 'EUR',
  reference: 'order-1',
  terminalUuid: TERMINAL,
  environment: 'test',
  paymentUuid: null,
  reason: null,
  ...over,
});

const setup = (answers: Answer[]) => {
  const stub = queuedFetch(answers);
  return { client: createPaymeClient({ key: 'test_abc', fetch: stub.fetch }), calls: stub.calls };
};

const signal = new AbortController().signal;
const input = { terminalUuid: TERMINAL, amount: { amount: 1250, currency: 'EUR' }, reference: 'order-1', idempotencyKey: 'key-1' };

test('start answers in_progress; sends the idempotency key, the body and a 30 s timeout', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const { client, calls } = setup([ok(payment(), 202)]);
  const result = await startTerminalPayment(client, input);
  assert.equal(result.status, 'in_progress');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.ok(calls[0].url.endsWith('/pos/v1/client/terminalPayments'));
  assert.equal(calls[0].headers.get('Idempotency-Key'), 'key-1');
  assert.deepEqual(JSON.parse(calls[0].body ?? ''), { terminalUuid: TERMINAL, amount: input.amount, reference: 'order-1' });
  assert.equal(timeout.mock.calls[0].arguments[0], 30_000);
});

test('AE3: not_charged with final true is returned, not thrown', async () => {
  const { client } = setup([ok(payment({ status: 'not_charged', final: true, reason: 'terminal_offline' }), 202)]);
  const result = await startTerminalPayment(client, input);
  assert.equal(result.status, 'not_charged');
  assert.equal(result.final, true);
});

test('terminal_hold twice with Retry-After, then 202: two waits, same key and body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hold = () => problem(409, 'terminal_hold', { 'Retry-After': '3' });
  const { client, calls } = setup([hold(), hold(), ok(payment(), 202)]);
  const promise = startTerminalPayment(client, input);
  assert.equal(await drive(t, promise), 6);
  assert.equal((await promise).uuid, UUID);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers.get('Idempotency-Key'), 'key-1');
  assert.equal(calls[2].body, calls[0].body);
});

test('terminal_hold without Retry-After waits 2 s; a long Retry-After is capped at 10 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client } = setup([problem(409, 'terminal_hold'), problem(409, 'terminal_hold', { 'Retry-After': '60' }), ok(payment(), 202)]);
  const promise = startTerminalPayment(client, input);
  assert.equal(await drive(t, promise), 12);
  await promise;
});

test('terminal_hold three times throws the third error after exactly three requests', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const hold = () => problem(409, 'terminal_hold', { 'Retry-After': '1' });
  const { client, calls } = setup([hold(), hold(), hold(), ok(payment())]);
  const promise = startTerminalPayment(client, input);
  const settled = promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  await drive(t, settled);
  const error = await settled;
  assert.ok(error instanceof PaymeError);
  assert.equal(error.reason, 'terminal_hold');
  assert.equal(calls.length, 3);
});

test('another error is thrown at once, and a 5xx is not repeated by the wrapper', async () => {
  const { client, calls } = setup([problem(503, 'unavailable'), ok(payment())]);
  await assert.rejects(startTerminalPayment(client, input), (e: unknown) => e instanceof PaymeError && e.status === 503);
  assert.equal(calls.length, 1);
});

test('a network failure surfaces as PaymeError status 0; a caller abort mid-request rejects with its reason', async () => {
  const { client } = setup([new Error('boom')]);
  await assert.rejects(startTerminalPayment(client, input), (e: unknown) => e instanceof PaymeError && e.status === 0);
  const hanging = ((_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))) as typeof fetch;
  const controller = new AbortController();
  const aborted = startTerminalPayment(createPaymeClient({ key: 'test_abc', fetch: hanging }), input, { signal: controller.signal });
  controller.abort(new Error('stop'));
  await assert.rejects(aborted, /stop/);
});

test('start without an idempotency key: type error and a runtime throw before sending', async () => {
  const { client, calls } = setup([ok(payment())]);
  const { idempotencyKey: _omitted, ...withoutKey } = input;
  // @ts-expect-error idempotencyKey is required
  await assert.rejects(startTerminalPayment(client, withoutKey), TypeError);
  await assert.rejects(startTerminalPayment(client, { ...input, idempotencyKey: '' }), TypeError);
  assert.equal(calls.length, 0);
});

test('start aborted by the caller during the hold wait rejects with the reason', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, calls } = setup([problem(409, 'terminal_hold', { 'Retry-After': '5' }), ok(payment())]);
  const controller = new AbortController();
  const promise = startTerminalPayment(client, input, { signal: controller.signal });
  const settled = promise.then(
    () => 'resolved',
    (error: unknown) => error,
  );
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error('stop'));
  assert.equal(((await settled) as Error).message, 'stop');
  assert.equal(calls.length, 1);
});

test('held read sends since and wait; wait above 25 is clamped; timeout is wait plus 10 s', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const { client, calls } = setup([ok(payment({ version: 2 }))]);
  const result = await getTerminalPayment(client, UUID, { since: 1, wait: 99 });
  assert.equal(result.version, 2);
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, `/pos/v1/client/terminalPayments/${UUID}`);
  assert.equal(url.searchParams.get('since'), '1');
  assert.equal(url.searchParams.get('wait'), '25');
  assert.equal(timeout.mock.calls[0].arguments[0], 35_000);
});

test('plain read has no since or wait', async () => {
  const { client, calls } = setup([ok(payment())]);
  await getTerminalPayment(client, UUID);
  assert.equal(new URL(calls[0].url).search, '');
});

test('wait reports versions 1, 2 and 3 and returns version 3, the final one', async () => {
  const { client, calls } = setup([
    ok(payment({ version: 1 })),
    ok(payment({ version: 2 })),
    ok(payment({ version: 3, status: 'paid', final: true })),
    ok(payment()),
  ]);
  const seen: number[] = [];
  const final = await waitForTerminalPayment(client, UUID, { onChange: (p) => seen.push(p.version) });
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(final.version, 3);
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[1].url).searchParams.get('since'), '1');
  assert.equal(new URL(calls[1].url).searchParams.get('wait'), '25');
  assert.equal(new URL(calls[2].url).searchParams.get('since'), '2');
});

test('wait skips a held read that timed out with the same version', async () => {
  const { client } = setup([
    ok(payment({ version: 2 })),
    ok(payment({ version: 2 })),
    ok(payment({ version: 3, status: 'paid', final: true })),
  ]);
  const seen: number[] = [];
  await waitForTerminalPayment(client, UUID, { onChange: (p) => seen.push(p.version) });
  assert.deepEqual(seen, [2, 3]);
});

test('wait on an already final payment reads once and returns it', async () => {
  const { client, calls } = setup([ok(payment({ version: 4, status: 'refused', final: true }))]);
  assert.equal((await waitForTerminalPayment(client, UUID)).status, 'refused');
  assert.equal(calls.length, 1);
});

test('wait aborted by the caller sends no further request', async () => {
  const { client, calls } = setup([ok(payment({ version: 1 })), ok(payment({ version: 2 }))]);
  const controller = new AbortController();
  const onChange = () => controller.abort(new Error('stop'));
  await assert.rejects(waitForTerminalPayment(client, UUID, { signal: controller.signal, onChange }), /stop/);
  assert.equal(calls.length, 1);
});

test('cancel returns the payment; waiting after cancel still reaches paid', async () => {
  const { client, calls } = setup([
    ok(payment({ version: 2 }), 202),
    ok(payment({ version: 2 })),
    ok(payment({ version: 3, status: 'paid', final: true, lateApproval: true })),
  ]);
  const cancelled = await cancelTerminalPayment(client, UUID, { signal });
  assert.equal(cancelled.status, 'in_progress');
  assert.equal(calls[0].method, 'POST');
  assert.ok(calls[0].url.endsWith(`/terminalPayments/${UUID}/cancel`));
  const last = await waitForTerminalPayment(client, UUID);
  assert.equal(last.status, 'paid');
  assert.equal(last.lateApproval, true);
});

test('find by reference builds reference and limit=100 into the query', async () => {
  const { client, calls } = setup([ok([payment()])]);
  const found = await findTerminalPaymentsByReference(client, 'order-1', { signal });
  assert.equal(found.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.searchParams.get('reference'), 'order-1');
  assert.equal(url.searchParams.get('limit'), '100');
});

test('listTerminals returns the available terminals', async () => {
  const { client, calls } = setup([ok([{ uuid: TERMINAL, name: 'Counter', storeUuid: UUID, currency: 'EUR', busy: false, online: true }])]);
  const terminals = await listTerminals(client, { signal });
  assert.equal(terminals[0].busy, false);
  assert.ok(calls[0].url.endsWith('/pos/v1/client/terminalAvailability'));
});

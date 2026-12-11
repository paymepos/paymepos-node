import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { PaymeError, parseRetryAfter } from '../src/errors.ts';
import { createRetryFetch, sleep } from '../src/fetch.ts';
import { drive, ok, problem, queuedFetch, type Answer } from './helpers.ts';

const URL_ = 'https://api.example.test/thing';
const get = (init?: RequestInit) => new Request(URL_, init);
const post = (headers: Record<string, string> = {}) =>
  new Request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"a":1}' });

function setup(answers: Answer[], policy?: Parameters<typeof createRetryFetch>[1]) {
  const stub = queuedFetch(answers);
  return { run: createRetryFetch(() => stub.fetch, policy), calls: stub.calls };
}

test('a 2xx answer is returned as it is', async () => {
  const { run, calls } = setup([ok({ a: 1 })]);
  const response = await run(get());
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
});

test('GET 503 then 200 returns after one retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, calls } = setup([problem(503, 'unavailable'), ok({ a: 1 })]);
  const promise = run(get());
  const waited = await drive(t, promise);
  assert.equal((await promise).status, 200);
  assert.equal(calls.length, 2);
  assert.equal(waited, 1);
});

test('GET 429 with Retry-After 2 waits about 2 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, calls } = setup([problem(429, 'rate_limited', { 'Retry-After': '2' }), ok({})]);
  const promise = run(get());
  assert.equal(await drive(t, promise), 2);
  await promise;
  assert.equal(calls.length, 2);
});

test('429 without Retry-After and with a garbage Retry-After use the backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bare = setup([problem(429, 'rate_limited'), problem(429, 'rate_limited', { 'Retry-After': 'soon' }), ok({})]);
  const promise = bare.run(get());
  assert.equal(await drive(t, promise), 2);
  await promise;
  assert.equal(bare.calls.length, 3);
});

test('Retry-After as an HTTP-date waits until then, capped at 30 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const soon = setup([problem(503, 'x', { 'Retry-After': new Date(Date.now() + 4000).toUTCString() }), ok({})]);
  const promise = soon.run(get());
  const waited = await drive(t, promise);
  await promise;
  assert.ok(waited >= 3 && waited <= 5, `waited ${waited}`);

  const far = setup([problem(503, 'x', { 'Retry-After': new Date(Date.now() + 3_600_000).toUTCString() }), ok({})]);
  const capped = far.run(get());
  assert.equal(await drive(t, capped), 30);
  await capped;

  const hugeSeconds = setup([problem(503, 'x', { 'Retry-After': '3600' }), ok({})]);
  const cappedSeconds = hugeSeconds.run(get());
  assert.equal(await drive(t, cappedSeconds), 30);
  await cappedSeconds;
});

test('a Retry-After date in the past retries at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const past = setup([problem(503, 'x', { 'Retry-After': new Date(Date.now() - 60_000).toUTCString() }), ok({})]);
  const promise = past.run(get());
  assert.equal(await drive(t, promise), 1);
  await promise;
});

test('a retried POST resends the same body and key', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, calls } = setup([new TypeError('fetch failed'), ok({}, 201)]);
  const promise = run(post({ 'Idempotency-Key': 'key-1' }));
  await drive(t, promise);
  assert.equal((await promise).status, 201);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.body, '{"a":1}');
    assert.equal(call.headers.get('Idempotency-Key'), 'key-1');
  }
});

test('a POST without an idempotency key fails after one attempt', async () => {
  const { run, calls } = setup([problem(503, 'unavailable'), ok({})]);
  await assert.rejects(run(post()), (error: PaymeError) => error.status === 503 && error.reason === 'unavailable');
  assert.equal(calls.length, 1);
});

test('retry: false turns the retries off, even for GET', async () => {
  const { run, calls } = setup([problem(503, 'x'), ok({})], { retry: false });
  await assert.rejects(run(get()), PaymeError);
  assert.equal(calls.length, 1);
});

test('a 4xx other than 429 is not retried', async () => {
  const { run, calls } = setup([problem(404, 'not_found'), ok({})]);
  await assert.rejects(run(get()), (error: PaymeError) => error.status === 404 && error.reason === 'not_found');
  assert.equal(calls.length, 1);
});

test('three 5xx answers throw the last one after three attempts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, calls } = setup([problem(500, 'a'), problem(502, 'b'), problem(503, 'c'), ok({})]);
  const promise = run(get());
  promise.catch(() => undefined);
  await drive(t, promise);
  await assert.rejects(promise, (error: PaymeError) => error.status === 503 && error.reason === 'c');
  assert.equal(calls.length, 3);
});

test('a network error on every attempt rejects with status 0 and the original cause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = new TypeError('fetch failed');
  const { run, calls } = setup([original, new TypeError('again'), original]);
  const promise = run(get());
  promise.catch(() => undefined);
  await drive(t, promise);
  await assert.rejects(promise, (error: PaymeError) => error.status === 0 && error.cause === original);
  assert.equal(calls.length, 3);
});

test('a POST network error without a key rejects after one attempt', async () => {
  const { run, calls } = setup([new TypeError('fetch failed'), ok({})]);
  await assert.rejects(run(post()), (error: PaymeError) => error.status === 0);
  assert.equal(calls.length, 1);
});

/** A fetch that never answers; it rejects with the signal's reason when the signal aborts. */
/**
 * A fetch that never answers until its signal aborts. Like a real request's socket it holds the
 * event loop open: `AbortSignal.timeout` does not, so without the handle a fast runner drains the
 * loop before the timeout fires and the test runner cancels the test.
 */
const hanging = (seen: AbortSignal[] = []): (() => typeof fetch) => {
  const stub = (_input: unknown, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      seen.push(signal);
      const socket = setInterval(() => {}, 60_000);
      signal.addEventListener('abort', () => (clearInterval(socket), reject(signal.reason)), { once: true });
    });
  return () => stub as typeof fetch;
};

test('the caller aborting rejects with the abort reason and does not retry', async () => {
  const seen: AbortSignal[] = [];
  const run = createRetryFetch(hanging(seen));
  const controller = new AbortController();
  const promise = run(get({ signal: controller.signal }));
  const reason = new Error('stop');
  controller.abort(reason);
  await assert.rejects(promise, (error) => error === reason);
  assert.equal(seen.length, 1);
});

test('the caller aborting during the wait between attempts rejects at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stub = queuedFetch([problem(503, 'x'), ok({})]);
  const run = createRetryFetch(() => stub.fetch);
  const controller = new AbortController();
  const promise = run(get({ signal: controller.signal }));
  promise.catch(() => undefined);
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(promise, (error: Error) => error.name === 'AbortError');
  assert.equal(stub.calls.length, 1);
});

test('sleep with an already aborted signal rejects at once with its reason', async () => {
  const reason = new Error('gone');
  await assert.rejects(sleep(60_000, AbortSignal.abort(reason)), (error) => error === reason);
});

test('a timeout rejects as a network error and honours the retry rule', async () => {
  const seen: AbortSignal[] = [];
  const run = createRetryFetch(hanging(seen), { timeoutMs: 10, retry: false });
  await assert.rejects(
    run(get()),
    (error: PaymeError) => error.status === 0 && (error.cause as Error).name === 'TimeoutError',
  );
  assert.equal(seen.length, 1);
});

test('a timeout on a GET is retried', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const stub = (input: unknown, init?: RequestInit): Promise<Response> => {
    attempts += 1;
    if (attempts > 1) return Promise.resolve(ok({}));
    return hanging()()(input as Request, init);
  };
  const run = createRetryFetch(() => stub as typeof fetch, { timeoutMs: 10 });
  const promise = run(get());
  await drive(t, promise);
  assert.equal((await promise).status, 200);
  assert.equal(attempts, 2);
});

test('the policy timeout reaches AbortSignal.timeout, default 15 seconds', async () => {
  const spy = mock.method(AbortSignal, 'timeout');
  try {
    await setup([ok({}), ok({})]).run(get());
    await setup([ok({})], { timeoutMs: 30_000 }).run(get());
    assert.deepEqual(
      spy.mock.calls.map((call) => call.arguments[0]),
      [15_000, 30_000],
    );
  } finally {
    spy.mock.restore();
  }
});

test('parseRetryAfter reads seconds, dates and garbage', () => {
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter('0'), 0);
  assert.equal(parseRetryAfter('7'), 7);
  assert.equal(parseRetryAfter('later'), undefined);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 500), 10);
  assert.equal(parseRetryAfter(new Date(0).toUTCString(), 5000), 0);
});

test('a retried answer without a body is fine', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, calls } = setup([new Response(null, { status: 503 }), ok({})]);
  const promise = run(get());
  await drive(t, promise);
  assert.equal((await promise).status, 200);
  assert.equal(calls.length, 2);
});

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { inspect } from 'node:util';
import { callFetch, createPaymeClient, unwrap } from '../src/client.ts';
import { PaymeError } from '../src/errors.ts';
import { ok, problem, queuedFetch, withFetch } from './helpers.ts';

const STATUS = '/developers/v1/client/integrationStatus';
const status = { recipes: [{ slug: 'terminal', done: true }] };

/** Runs `body` with `globalThis.process` replaced, then restores it. */
async function withProcess(process: unknown, body: () => Promise<void>): Promise<void> {
  const saved = globalThis.process;
  Object.defineProperty(globalThis, 'process', { value: process, configurable: true, writable: true });
  try {
    await body();
  } finally {
    Object.defineProperty(globalThis, 'process', { value: saved, configurable: true, writable: true });
  }
}

const withEnv = (value: string | undefined, body: () => Promise<void>) =>
  withProcess({ env: { PAYME_API_BASE_URL: value } }, body);

const urlOf = async (options: Parameters<typeof createPaymeClient>[0]) => {
  const stub = queuedFetch([ok(status)]);
  const client = createPaymeClient({ ...options, fetch: stub.fetch });
  await client.api.GET(STATUS);
  return stub.calls[0]?.url;
};

test('a test_ key goes to the test platform, a live_ key to live', async () => {
  await withEnv(undefined, async () => {
    assert.equal(await urlOf({ key: 'test_abc' }), 'https://api.paymepos.dev/developers/v1/client/integrationStatus');
    assert.equal(await urlOf({ key: 'live_abc' }), 'https://api.paymepos.com/developers/v1/client/integrationStatus');
  });
});

test('the key is not on the client, so logging the client does not print it', () => {
  const client = createPaymeClient({ key: 'test_secret_value' });
  assert.deepEqual(Object.keys(client), ['api', 'environment']);
  assert.ok(!inspect(client, { depth: 5 }).includes('test_secret_value'));
});

test('an explicit baseUrl wins over the prefix and loses its trailing slash', async () => {
  await withEnv(undefined, async () => {
    assert.equal(await urlOf({ key: 'test_abc', baseUrl: 'https://api.example.test/' }), `https://api.example.test${STATUS}`);
  });
});

test('PAYME_API_BASE_URL wins over the prefix; the baseUrl option wins over it', async () => {
  await withEnv('https://env.example.test', async () => {
    assert.equal(await urlOf({ key: 'test_abc' }), `https://env.example.test${STATUS}`);
    assert.equal(await urlOf({ key: 'test_abc', baseUrl: 'https://opt.example.test' }), `https://opt.example.test${STATUS}`);
  });
});

test('an empty PAYME_API_BASE_URL counts as unset', async () => {
  await withEnv('', async () => {
    assert.equal(await urlOf({ key: 'live_abc' }), `https://api.paymepos.com${STATUS}`);
  });
});

test('no env access at all (Workers) counts as unset', async () => {
  await withProcess(undefined, async () => {
    assert.equal(await urlOf({ key: 'test_abc' }), `https://api.paymepos.dev${STATUS}`);
  });
});

test('an env lookup that throws (Deno without permission) falls back to the prefix', async () => {
  const env = new Proxy({}, {
    get: () => {
      throw new Error('NotCapable: Requires env access');
    },
  });
  await withProcess({ env }, async () => {
    assert.equal(await urlOf({ key: 'live_abc' }), `https://api.paymepos.com${STATUS}`);
  });
});

test('a key with an unknown prefix and no base URL throws before any request', async () => {
  await withEnv(undefined, async () => {
    const stub = queuedFetch([]);
    assert.throws(() => createPaymeClient({ key: 'abc', fetch: stub.fetch }), /test_.*live_.*baseUrl/s);
    assert.throws(() => createPaymeClient({ key: '', fetch: stub.fetch }), Error);
    assert.equal(stub.calls.length, 0);
  });
});

test('an unknown prefix works with a baseUrl and counts as test', async () => {
  const client = createPaymeClient({ key: 'custom', baseUrl: 'https://api.example.test' });
  assert.equal(client.environment, 'test');
});

test('the environment follows the key prefix', () => {
  assert.equal(createPaymeClient({ key: 'test_abc' }).environment, 'test');
  assert.equal(createPaymeClient({ key: 'live_abc' }).environment, 'live');
});

test('the Bearer header carries the key and a bodyless POST has no Content-Type', async () => {
  const stub = queuedFetch([ok({ uuid: 'p' }, 202)]);
  const client = createPaymeClient({ key: 'test_abc', fetch: stub.fetch });
  await client.api.POST('/pos/v1/client/terminalPayments/{uuid}/cancel', { params: { path: { uuid: 'p' } } });
  const call = stub.calls[0];
  assert.equal(call?.headers.get('Authorization'), 'Bearer test_abc');
  assert.equal(call?.headers.has('Content-Type'), false);
  assert.equal(call?.method, 'POST');
});

test('the global fetch is read at call time, so a later stub still works', async () => {
  const client = createPaymeClient({ key: 'test_abc' });
  await withFetch([ok(status)], async (calls) => {
    const result = await client.api.GET(STATUS);
    assert.deepEqual(result.data, { data: status });
    assert.equal(calls.length, 1);
  });
});

test('a non-2xx answer rejects with a PaymeError instead of resolving with { error }', async () => {
  const stub = queuedFetch([problem(404, 'not_found')]);
  const client = createPaymeClient({ key: 'test_abc', fetch: stub.fetch });
  await assert.rejects(client.api.GET(STATUS), (error: PaymeError) => error.status === 404 && error.reason === 'not_found');
});

test('callFetch carries its own timeout; 15 s is the default', async () => {
  const spy = mock.method(AbortSignal, 'timeout');
  try {
    const stub = queuedFetch([ok(status), ok(status), ok(status)]);
    const client = createPaymeClient({ key: 'test_abc', fetch: stub.fetch });
    await client.api.GET(STATUS);
    await client.api.GET(STATUS, { fetch: callFetch(client, { timeoutMs: 30_000 }) });
    await client.api.GET(STATUS, { fetch: callFetch(client, {}) });
    assert.deepEqual(
      spy.mock.calls.map((call) => call.arguments[0]),
      [15_000, 30_000, 15_000],
    );
  } finally {
    spy.mock.restore();
  }
});

test('callFetch keeps the retry of a POST with a key header and can switch the wrapper retries off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stub = queuedFetch([problem(503, 'x'), ok({ data: 1 }, 201), problem(503, 'x'), ok({}, 201)]);
  const client = createPaymeClient({ key: 'test_abc', fetch: stub.fetch });
  const body = { appDescription: 'demo' };
  const headers = { 'Idempotency-Key': 'k' };
  const retried = client.api.POST('/authentication/v1/auth/testSandboxes', {
    body,
    params: { header: headers },
    fetch: callFetch(client, {}),
  });
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  assert.equal((await retried).response.status, 201);
  await assert.rejects(
    client.api.POST('/authentication/v1/auth/testSandboxes', {
      body,
      params: { header: headers },
      fetch: callFetch(client, { retry: false }),
    }),
    PaymeError,
  );
  assert.equal(stub.calls.length, 3);
});

test('callFetch refuses an object that is not a PaymeClient', () => {
  assert.throws(() => callFetch({} as never, {}), TypeError);
});

test('unwrap returns the data field and throws when it is missing', () => {
  assert.deepEqual(unwrap({ data: { data: status } }), status);
  assert.throws(() => unwrap({}), /without a data field/);
  assert.throws(() => unwrap({ data: {} }), /without a data field/);
});

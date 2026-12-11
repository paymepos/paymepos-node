import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createPaymeClient } from '../src/client.ts';
import { PaymeError } from '../src/errors.ts';
import {
  createWebhook,
  listWebhooks,
  rotateWebhookSecret,
  sendTestWebhook,
  verifyWebhook,
  type PaymeEvent,
} from '../src/webhooks.ts';
import { GO_VECTOR, GO_VECTOR_NOW_MS, sign, signedHeaders, TEST_SECRET } from './fixtures/standard-webhooks.ts';
import { ok, problem, queuedFetch } from './helpers.ts';

const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;
const ID = 'evt-1';

// verifyWebhook reads the clock with Date.now(): pin it for every test in this file.
mock.timers.enable({ apis: ['Date'], now: NOW_MS });

const event = {
  id: ID,
  type: 'payment.updated',
  version: '1',
  environment: 'test',
  createdAt: '2026-12-01T10:00:00Z',
  data: { uuid: 'p-1', state: 'captured', paymentRequestUuid: 'link-1' },
};
const BODY = JSON.stringify(event);

const signed = (body: string | Uint8Array = BODY, secret = TEST_SECRET, ts: number = NOW_S) =>
  signedHeaders(secret, ID, ts, body);

const rejects = (promise: Promise<unknown>, pattern: RegExp) => assert.rejects(promise, pattern);

test('the Go reference vector verifies with the clock at its timestamp', async (t) => {
  mock.timers.setTime(GO_VECTOR_NOW_MS);
  t.after(() => mock.timers.setTime(NOW_MS));
  const headers = { 'webhook-id': GO_VECTOR.id, 'webhook-timestamp': GO_VECTOR.timestamp, 'webhook-signature': GO_VECTOR.signature };
  const parsed = await verifyWebhook(GO_VECTOR.body, headers, GO_VECTOR.secret);
  assert.deepEqual(parsed, { test: 2432232314 });
});

test('our own signer reproduces the Go vector signature', async () => {
  assert.equal(await sign(GO_VECTOR.secret, GO_VECTOR.id, GO_VECTOR.timestamp, GO_VECTOR.body), GO_VECTOR.signature);
});

test('a valid signature returns the parsed event, narrowed by type', async () => {
  const parsed: PaymeEvent = await verifyWebhook(BODY, await signed(), TEST_SECRET);
  assert.equal(parsed.type, 'payment.updated');
  if (parsed.type === 'payment.updated') assert.equal(parsed.data.paymentRequestUuid, 'link-1');
  assert.equal(parsed.id, ID);
});

test('a Uint8Array body (a Node Buffer) verifies like the string', async () => {
  const bytes = new TextEncoder().encode(BODY);
  assert.equal((await verifyWebhook(bytes, await signed(bytes), TEST_SECRET)).id, ID);
  assert.equal((await verifyWebhook(bytes, await signed(), TEST_SECRET)).id, ID);
});

test('a Headers object and a plain record with upper-case names both work', async () => {
  const plain = await signed();
  assert.equal((await verifyWebhook(BODY, new Headers(plain), TEST_SECRET)).id, ID);
  const upper = Object.fromEntries(Object.entries(plain).map(([k, v]) => [k.toUpperCase(), v]));
  assert.equal((await verifyWebhook(BODY, upper, TEST_SECRET)).id, ID);
});

test('array header values are joined, and undefined values count as missing', async () => {
  const plain = await signed();
  const first = await sign(TEST_SECRET, ID, NOW_S, BODY);
  const other = await sign(`whsec_${btoa('another-secret-another-secret-12')}`, ID, NOW_S, BODY);
  const headers = { ...plain, 'webhook-signature': [other, first] };
  assert.equal((await verifyWebhook(BODY, headers, TEST_SECRET)).id, ID);
  await rejects(verifyWebhook(BODY, { ...plain, 'webhook-id': undefined }, TEST_SECRET), /webhook-id/);
});

test('a secret without the whsec_ prefix is plain base64', async () => {
  const bare = TEST_SECRET.slice('whsec_'.length);
  assert.equal((await verifyWebhook(BODY, await signed(), bare)).id, ID);
});

test('a secret that is not base64 throws a clear error', async () => {
  await rejects(verifyWebhook(BODY, await signed(), 'whsec_!!!not base64!!!'), /secret/i);
  await rejects(verifyWebhook(BODY, await signed(), 'whsec_'), /secret/i);
});

test('a signature made with another secret throws', async () => {
  const other = `whsec_${btoa('a-completely-different-secret!!')}`;
  await rejects(verifyWebhook(BODY, await signed(BODY, other), TEST_SECRET), /signature/i);
});

test('with two signatures, the second valid one is enough (secret rotation)', async () => {
  const good = await sign(TEST_SECRET, ID, NOW_S, BODY);
  const old = await sign(`whsec_${btoa('the-old-secret-the-old-secret-12')}`, ID, NOW_S, BODY);
  const headers = { ...(await signed()), 'webhook-signature': `${old} ${good}` };
  assert.equal((await verifyWebhook(BODY, headers, TEST_SECRET)).id, ID);
});

test('a v2a entry next to a valid v1 entry verifies on the v1 entry', async () => {
  const good = await sign(TEST_SECRET, ID, NOW_S, BODY);
  const headers = { ...(await signed()), 'webhook-signature': `v2a,AAAA ${good}` };
  assert.equal((await verifyWebhook(BODY, headers, TEST_SECRET)).id, ID);
  await rejects(verifyWebhook(BODY, { ...headers, 'webhook-signature': 'v2a,AAAA' }, TEST_SECRET), /signature/i);
});

test('garbage signature headers throw a clear error', async () => {
  const base = await signed();
  for (const garbage of [',,, v1,not,base64  ', 'v1,', 'v1', 'v1x', 'garbage', ',v1', '', '   ', 'v1,%%%%']) {
    await rejects(verifyWebhook(BODY, { ...base, 'webhook-signature': garbage }, TEST_SECRET), /signature/i);
  }
});

test('a timestamp 6 minutes old or 6 minutes ahead throws, 5 minutes is fine', async () => {
  await rejects(verifyWebhook(BODY, await signed(BODY, TEST_SECRET, NOW_S - 360), TEST_SECRET), /timestamp/i);
  await rejects(verifyWebhook(BODY, await signed(BODY, TEST_SECRET, NOW_S + 360), TEST_SECRET), /timestamp/i);
  await verifyWebhook(BODY, await signed(BODY, TEST_SECRET, NOW_S - 300), TEST_SECRET);
  await verifyWebhook(BODY, await signed(BODY, TEST_SECRET, NOW_S + 300), TEST_SECRET);
});

test('a non-numeric timestamp throws', async () => {
  for (const ts of ['soon', '12.5', '-5', '']) {
    const headers = { ...(await signed()), 'webhook-timestamp': ts };
    await rejects(verifyWebhook(BODY, headers, TEST_SECRET), /timestamp/i);
  }
});

test('a body changed by one byte throws', async () => {
  const headers = await signed();
  await rejects(verifyWebhook(BODY.replace('captured', 'captureD'), headers, TEST_SECRET), /signature/i);
  const bytes = new TextEncoder().encode(BODY);
  bytes[0] = 0x20;
  await rejects(verifyWebhook(bytes, headers, TEST_SECRET), /signature/i);
});

test('a missing webhook-id, webhook-timestamp or webhook-signature throws', async () => {
  const headers = await signed();
  for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
    const { [name]: _gone, ...rest } = headers;
    await rejects(verifyWebhook(BODY, rest, TEST_SECRET), new RegExp(name));
    await rejects(verifyWebhook(BODY, new Headers(rest), TEST_SECRET), new RegExp(name));
  }
});

test('every event type of the union parses', async () => {
  const types = ['terminalPayment.updated', 'refund.failed', 'webhook.test'];
  for (const type of types) {
    const body = JSON.stringify({ ...event, type, data: {} });
    assert.equal((await verifyWebhook(body, await signed(body), TEST_SECRET)).type, type);
  }
});

const client = (answers: Parameters<typeof queuedFetch>[0]) => {
  const stub = queuedFetch(answers);
  return { api: createPaymeClient({ key: 'test_abc', fetch: stub.fetch }), calls: stub.calls };
};

test('listWebhooks asks for up to 100 and returns the data', async () => {
  const { api, calls } = client([ok([{ uuid: 'w-1', targetUrl: 'https://example.com/hook' }])]);
  const hooks = await listWebhooks(api);
  assert.equal(hooks[0]?.uuid, 'w-1');
  assert.equal(calls[0]?.method, 'GET');
  assert.match(calls[0]?.url ?? '', /\/webhooks\/v1\/client\/webhooks\?limit=100$/);
});

test('createWebhook sends the body and returns the whsec_ secret', async () => {
  const { api, calls } = client([ok({ uuid: 'w-1', secret: 'whsec_abc', secretLast4: 'sabc' }, 201)]);
  const created = await createWebhook(api, {
    targetUrl: 'https://example.com/hook',
    eventTypes: ['payment.updated', 'terminalPayment.updated'],
    channels: ['pos', 'ecom', 'link'],
    label: 'orders',
  });
  assert.equal(created.secret, 'whsec_abc');
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), {
    targetUrl: 'https://example.com/hook',
    eventTypes: ['payment.updated', 'terminalPayment.updated'],
    channels: ['pos', 'ecom', 'link'],
    label: 'orders',
  });
});

test('createWebhook channels accept only pos, ecom and link', () => {
  const input = { targetUrl: 'https://example.com/hook', eventTypes: ['payment.updated' as const] };
  // Type-level check: the next line must not compile if the channel type were `string`.
  // @ts-expect-error 'kiosk' is not a channel
  const bad: Parameters<typeof createWebhook>[1] = { ...input, channels: ['kiosk'] };
  assert.ok(bad);
});

test('createWebhook surfaces an API refusal as a PaymeError', async () => {
  const { api } = client([problem(400, 'bad_request')]);
  await assert.rejects(
    createWebhook(api, { targetUrl: 'http://example.com', eventTypes: ['payment.updated'] }),
    (error: unknown) => error instanceof PaymeError && error.status === 400,
  );
});

test('rotateWebhookSecret posts to the uuid and can revoke the old secret', async () => {
  const { api, calls } = client([ok({ uuid: 'w-1', secret: 'whsec_new', secretLast4: 'snew' }), ok({ uuid: 'w-1', secret: 'whsec_n2', secretLast4: 'sn2' })]);
  assert.equal((await rotateWebhookSecret(api, 'w-1')).secret, 'whsec_new');
  await rotateWebhookSecret(api, 'w-1', { previousSecret: 'revoke' });
  assert.match(calls[0]?.url ?? '', /\/webhooks\/w-1\/rotateSecret$/);
  assert.equal(calls[0]?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1]?.body ?? ''), { previousSecret: 'revoke' });
});

test('sendTestWebhook returns the uuid of the test delivery', async () => {
  const { api, calls } = client([ok({ uuid: 'd-1' }, 202)]);
  assert.deepEqual(await sendTestWebhook(api, 'w-1'), { uuid: 'd-1' });
  assert.match(calls[0]?.url ?? '', /\/webhooks\/w-1\/test$/);
});

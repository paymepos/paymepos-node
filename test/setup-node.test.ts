import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { PaymeError } from '../src/errors.ts';
import type { TestSandbox } from '../src/extra-paths.ts';
import { setup } from '../src/setup-node.ts';
import { ok, problem, queuedFetch } from './helpers.ts';

const sandbox: TestSandbox = {
  client: { uuid: 'c' },
  stores: { pos: { uuid: 'store-pos' }, ecom: { uuid: 'store-ecom' } },
  terminal: { uuid: 'terminal-1', terminalId: 'T1' },
  apiKeys: { ecom: 'test_ecom_fake', pos: 'test_pos_fake' },
  claim: { url: 'https://example.test/claim/fake', expiresAt: '2030-01-01T00:00:00Z' },
};
const FOUR = [
  'PAYME_TEST_POS_KEY=test_pos_fake',
  'PAYME_TEST_ECOM_KEY=test_ecom_fake',
  'PAYME_TEST_STORE_UUID=store-ecom',
  'PAYME_TERMINAL_UUID=terminal-1',
];

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'paymepos-setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('setup: the four values in .env -> found, no request', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, '.env'), `# keep\n${FOUR.join('\n')}\n`);
  const { fetch, calls } = queuedFetch([]);
  const result = await setup({ source: 'sample', cwd: dir, fetch });
  assert.equal(calls.length, 0);
  assert.equal(result.status, 'found');
  assert.ok(!('claim' in result));
  assert.deepEqual(result.values, {
    PAYME_TEST_POS_KEY: 'test_pos_fake',
    PAYME_TEST_ECOM_KEY: 'test_ecom_fake',
    PAYME_TEST_STORE_UUID: 'store-ecom',
    PAYME_TERMINAL_UUID: 'terminal-1',
  });
});

test('setup: cwd defaults to process.cwd(); quoted values are unquoted', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, '.env'), FOUR.map((line) => line.replace('=', '="') + '"').join('\r\n'));
  const before = process.cwd();
  process.chdir(dir);
  try {
    const { fetch, calls } = queuedFetch([]);
    const result = await setup({ source: 'sample', fetch });
    assert.equal(calls.length, 0);
    assert.equal(result.values.PAYME_TEST_POS_KEY, 'test_pos_fake');
  } finally {
    process.chdir(before);
  }
});

test('setup: stores the idempotency key before the request, then writes the four values, drops the key and keeps other lines', async (t) => {
  const dir = await tempDir(t);
  const original = '# my app\nFOO=bar\n\nexport KEEP="a b"  # note\n';
  await writeFile(join(dir, '.env'), original);
  const stub = queuedFetch([ok(sandbox, 201)]);
  let during = '';
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    during = await readFile(join(dir, '.env'), 'utf8');
    return stub.fetch(input, init);
  }) as typeof globalThis.fetch;

  const result = await setup({ source: 'sample-x', cwd: dir, fetch });

  const sent = stub.calls[0]!;
  assert.equal(stub.calls.length, 1);
  assert.match(sent.url, /\/authentication\/v1\/auth\/testSandboxes$/);
  assert.equal(sent.headers.get('Authorization'), null);
  assert.equal(JSON.parse(sent.body ?? '{}').source, 'sample-x');
  const key = sent.headers.get('Idempotency-Key');
  assert.ok(key);
  assert.equal(during, `${original}PAYME_TEST_IDEMPOTENCY_KEY=${key}\n`);
  assert.equal(await readFile(join(dir, '.env'), 'utf8'), `${original}${FOUR.join('\n')}\n`);
  assert.equal(result.status, 'created');
  assert.deepEqual(result.claim, sandbox.claim);
  assert.equal(result.values.PAYME_TEST_ECOM_KEY, 'test_ecom_fake');
});

test('setup: only the idempotency key stored (crash) -> re-sends the same key, then drops it', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, '.env'), 'PAYME_TEST_IDEMPOTENCY_KEY=stored-key-1\nPAYME_TEST_POS_KEY=\n');
  const { fetch, calls } = queuedFetch([ok(sandbox, 200)]);
  await setup({ source: 'sample', cwd: dir, fetch });
  assert.equal(calls[0]!.headers.get('Idempotency-Key'), 'stored-key-1');
  const text = await readFile(join(dir, '.env'), 'utf8');
  assert.equal(text, `${FOUR.join('\n')}\n`);
});

for (const reason of ['test_sandbox_expired', 'test_sandbox_claimed']) {
  test(`setup: a stored key answered with ${reason} -> stores a new key and creates a new test client`, async (t) => {
    const dir = await tempDir(t);
    await writeFile(join(dir, '.env'), 'PAYME_TEST_IDEMPOTENCY_KEY=stale-key\n');
    const { fetch, calls } = queuedFetch([problem(409, reason), ok(sandbox, 201)]);
    const result = await setup({ source: 'sample', cwd: dir, fetch });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.headers.get('Idempotency-Key'), 'stale-key');
    assert.match(calls[1]!.headers.get('Idempotency-Key') ?? '', /^[0-9a-f-]{36}$/);
    assert.equal(result.status, 'created');
    assert.equal(await readFile(join(dir, '.env'), 'utf8'), `${FOUR.join('\n')}\n`);
  });
}

test('setup: a stored key answered with another error -> propagates, one request, key kept', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, '.env'), 'PAYME_TEST_IDEMPOTENCY_KEY=stored-key-1\n');
  const { fetch, calls } = queuedFetch([problem(409, 'test_sandbox_in_progress')]);
  await assert.rejects(setup({ source: 'sample', cwd: dir, fetch }), { reason: 'test_sandbox_in_progress' });
  assert.equal(calls.length, 1);
  assert.equal(await readFile(join(dir, '.env'), 'utf8'), 'PAYME_TEST_IDEMPOTENCY_KEY=stored-key-1\n');
});

test('setup: a stored key and an answer without data -> the error propagates, no retry', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, '.env'), 'PAYME_TEST_IDEMPOTENCY_KEY=stored-key-1\n');
  const { fetch, calls } = queuedFetch([Response.json({}, { status: 201 })]);
  await assert.rejects(setup({ source: 'sample', cwd: dir, fetch }), /without a data field/);
  assert.equal(calls.length, 1);
});

test('setup: run again after the keys are cleared -> sends a new idempotency key', async (t) => {
  const dir = await tempDir(t);
  const { fetch, calls } = queuedFetch([ok(sandbox, 201), ok(sandbox, 201)]);
  await setup({ source: 'sample', cwd: dir, fetch });
  await writeFile(join(dir, '.env'), '');
  await setup({ source: 'sample', cwd: dir, fetch });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0]!.headers.get('Idempotency-Key'), calls[1]!.headers.get('Idempotency-Key'));
});

test('setup: no .env -> created, and a file without trailing newline gets one', async (t) => {
  const dir = await tempDir(t);
  const { fetch } = queuedFetch([ok(sandbox, 201), ok(sandbox, 201)]);
  await setup({ source: 'sample', cwd: dir, fetch });
  const text = await readFile(join(dir, '.env'), 'utf8');
  assert.equal(text, `${FOUR.join('\n')}\n`);

  const other = await tempDir(t);
  await writeFile(join(other, '.env'), 'A=1');
  await setup({ source: 'sample', cwd: other, fetch });
  assert.equal(await readFile(join(other, '.env'), 'utf8'), `A=1\n${FOUR.join('\n')}\n`);
});

test('setup: a PayMe error propagates and the idempotency key stays stored', async (t) => {
  const dir = await tempDir(t);
  const { fetch } = queuedFetch([problem(400, 'invalid_request')]);
  await assert.rejects(setup({ source: 'sample', cwd: dir, fetch }), (error) => error instanceof PaymeError && error.status === 400);
  assert.match(await readFile(join(dir, '.env'), 'utf8'), /^PAYME_TEST_IDEMPOTENCY_KEY=[0-9a-f-]{36}\n$/);
});

test('setup: a .env it cannot read throws before any request', async (t) => {
  const dir = await tempDir(t);
  await mkdir(join(dir, '.env'));
  const { fetch, calls } = queuedFetch([]);
  await assert.rejects(setup({ source: 'sample', cwd: dir, fetch }), { code: 'EISDIR' });
  assert.equal(calls.length, 0);
});

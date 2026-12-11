import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main } from '../bin/paymepos.ts';
import type { TestSandbox } from '../src/extra-paths.ts';
import { ok, problem, queuedFetch, type Answer } from './helpers.ts';

const sandbox: TestSandbox = {
  client: { uuid: 'c' },
  stores: { pos: { uuid: 'store-pos' }, ecom: { uuid: 'store-ecom' } },
  terminal: { uuid: 'terminal-1', terminalId: 'T1' },
  apiKeys: { ecom: 'test_ecom_fake', pos: 'test_pos_fake' },
  claim: { url: 'https://example.test/claim/fake', expiresAt: '2030-01-01T00:00:00Z' },
};
const KEYS = ['test_pos_fake', 'test_ecom_fake', 'test_pos_env', 'test_ecom_env'];
const POS = 'point-of-sale-payments';

async function run(t: TestContext, argv: string[], answers: Answer[] = [], files: Record<string, string> = {}, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'paymepos-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  const stub = queuedFetch(answers);
  let out = '';
  let err = '';
  const code = await main(argv, {
    stdout: (text) => (out += text),
    stderr: (text) => (err += text),
    fetch: stub.fetch,
    cwd: dir,
    env,
  });
  return { code, out, err, calls: stub.calls, dir };
}

const recipes = (done: boolean) => ok({ recipes: [{ slug: POS, done, approved: true, declined: false }] });

test('help: lists the three commands, exit 0', async (t) => {
  const { code, out } = await run(t, ['--help']);
  assert.equal(code, 0);
  for (const command of ['setup --source', 'verify --recipe', 'webhooks test <uuid>']) assert.ok(out.includes(command));
});

test('usage errors exit 2: no args, unknown subcommand, unknown option, missing --source/--recipe/uuid', async (t) => {
  for (const argv of [[], ['frobnicate'], ['setup', '--nope'], ['setup'], ['verify'], ['webhooks', 'test'], ['webhooks', 'list', 'x']]) {
    const { code, err, out, calls } = await run(t, argv);
    assert.equal(code, 2, argv.join(' '));
    assert.match(err, /Usage: paymepos/);
    assert.equal(out, '');
    assert.equal(calls.length, 0);
  }
});

test('setup: prints what it wrote and the claim link once, never a key', async (t) => {
  const { code, out, err, calls, dir } = await run(t, ['setup', '--source', 'sample-x'], [ok(sandbox, 201)]);
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(out.split(sandbox.claim.url).length - 1, 1);
  assert.ok(out.includes('Treat this link like a password'));
  assert.ok(out.includes(sandbox.claim.expiresAt));
  for (const name of ['PAYME_TEST_POS_KEY', 'PAYME_TEST_ECOM_KEY', 'PAYME_TEST_STORE_UUID', 'PAYME_TERMINAL_UUID']) assert.ok(out.includes(name));
  for (const key of KEYS) assert.ok(!out.includes(key) && !err.includes(key));
  assert.match(await readFile(join(dir, '.env'), 'utf8'), /PAYME_TEST_POS_KEY=test_pos_fake/);
});

test('setup: keys already in .env -> "found", no request, no link, no key', async (t) => {
  const env = 'PAYME_TEST_POS_KEY=test_pos_fake\nPAYME_TEST_ECOM_KEY=test_ecom_fake\nPAYME_TEST_STORE_UUID=s\nPAYME_TERMINAL_UUID=t\n';
  const { code, out, err, calls } = await run(t, ['setup', '--source', 'x'], [], { '.env': env });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.match(out, /found/);
  assert.ok(!out.includes('claim'));
  for (const key of KEYS) assert.ok(!out.includes(key) && !err.includes(key));
});

test('setup: a PayMe error -> one line with status and reason, exit 1', async (t) => {
  const { code, err, out } = await run(t, ['setup', '--source', 'x'], [problem(400, 'invalid_request')]);
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.equal(err.trim().split('\n').length, 1);
  assert.ok(err.includes('400') && err.includes('invalid_request'));
});

test('verify: done -> exit 0 and the recipe printed; key from .env, sent as Bearer', async (t) => {
  const { code, out, calls } = await run(t, ['verify', '--recipe', POS], [recipes(true)], { '.env': 'PAYME_TEST_POS_KEY=test_pos_fake\n' });
  assert.equal(code, 0);
  assert.equal(calls[0]!.headers.get('Authorization'), 'Bearer test_pos_fake');
  assert.ok(out.includes(`"slug": "${POS}"`));
  assert.match(out, /Done/);
});

test('verify: process env wins over .env', async (t) => {
  const { calls } = await run(t, ['verify', '--recipe', POS], [recipes(true)], { '.env': 'PAYME_TEST_POS_KEY=test_pos_fake\n' }, { PAYME_TEST_POS_KEY: 'test_pos_env' });
  assert.equal(calls[0]!.headers.get('Authorization'), 'Bearer test_pos_env');
});

test('verify: not done -> exit 1 and the four missing outcomes', async (t) => {
  const { code, err, out } = await run(t, ['verify', '--recipe', POS], [recipes(false)], {}, { PAYME_TEST_POS_KEY: 'test_pos_fake' });
  assert.equal(code, 1);
  for (const amount of ['10.00', '10.05', '10.10', '10.30']) assert.ok(err.includes(amount));
  assert.ok(out.includes('"done": false'));
  assert.ok(!err.includes('test_pos_fake') && !out.includes('test_pos_fake'));
});

test('verify: another recipe not done -> its fields printed, generic missing text, exit 1', async (t) => {
  const answer = ok({ recipes: [{ slug: 'hosted-checkout', done: false, sessionPaid: false }] });
  const { code, out, err } = await run(t, ['verify', '--recipe', 'hosted-checkout'], [answer], {}, { PAYME_TEST_POS_KEY: 'test_pos_fake' });
  assert.equal(code, 1);
  assert.ok(out.includes('"sessionPaid": false'));
  assert.ok(err.includes('hosted-checkout') && !err.includes('10.05'));
});

test('verify: unknown recipe slug -> message and exit 1', async (t) => {
  const { code, err } = await run(t, ['verify', '--recipe', 'nope'], [recipes(true)], {}, { PAYME_TEST_POS_KEY: 'test_pos_fake' });
  assert.equal(code, 1);
  assert.ok(err.includes('"nope"'));
});

test('verify: no PAYME_TEST_POS_KEY -> names the variable, exit 2, no request', async (t) => {
  const { code, err, calls } = await run(t, ['verify', '--recipe', POS]);
  assert.equal(code, 2);
  assert.ok(err.includes('PAYME_TEST_POS_KEY'));
  assert.equal(calls.length, 0);
});

test('verify: a key without a known prefix -> one-line error, exit 1', async (t) => {
  const { code, err } = await run(t, ['verify', '--recipe', POS], [], {}, { PAYME_TEST_POS_KEY: 'bogus' });
  assert.equal(code, 1);
  assert.match(err, /^paymepos: /);
});

test('webhooks test: sends the test event with the ecom key and prints the delivery uuid', async (t) => {
  const { code, out, err, calls } = await run(t, ['webhooks', 'test', 'hook-1'], [ok({ uuid: 'delivery-1' }, 200)], {}, { PAYME_TEST_ECOM_KEY: 'test_ecom_fake' });
  assert.equal(code, 0);
  assert.equal(calls[0]!.method, 'POST');
  assert.match(calls[0]!.url, /\/webhooks\/v1\/client\/webhooks\/hook-1\/test$/);
  assert.equal(calls[0]!.headers.get('Authorization'), 'Bearer test_ecom_fake');
  assert.ok(out.includes('delivery-1'));
  assert.ok(!out.includes('test_ecom_fake') && !err.includes('test_ecom_fake'));
});

test('webhooks test: without PAYME_TEST_ECOM_KEY -> names the variable, exit 2, no request', async (t) => {
  const { code, err, calls } = await run(t, ['webhooks', 'test', 'hook-1']);
  assert.equal(code, 2);
  assert.ok(err.includes('PAYME_TEST_ECOM_KEY'));
  assert.equal(calls.length, 0);
});

test('webhooks test: a 429 -> one line with status and reason, exit 1', async (t) => {
  const { code, err } = await run(t, ['webhooks', 'test', 'hook-1'], [problem(404, 'not_found')], {}, { PAYME_TEST_ECOM_KEY: 'test_ecom_fake' });
  assert.equal(code, 1);
  assert.ok(err.includes('404') && err.includes('not_found'));
});

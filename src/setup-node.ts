import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { createPaymeClient } from './client.ts';
import { PaymeError } from './errors.ts';
import type { TestSandbox } from './extra-paths.ts';
import { createTestSandbox } from './test-platform.ts';

const VALUE_NAMES = ['PAYME_TEST_POS_KEY', 'PAYME_TEST_ECOM_KEY', 'PAYME_TEST_STORE_UUID', 'PAYME_TERMINAL_UUID'] as const;

/** The four values `setup` keeps in `.env`. */
export type SetupValues = Record<(typeof VALUE_NAMES)[number], string>;

/**
 * What {@link setup} did and the values now in `.env`. `found`: the four values were already in
 * `.env`, no request was sent. `created`: a test client was created and written; `claim` is the
 * link that keeps it, shown once: treat it like a password.
 */
export type SetupResult =
  | { status: 'found'; values: SetupValues }
  | { status: 'created'; values: SetupValues; claim: TestSandbox['claim'] };

export interface SetupOptions {
  /** Names the app that asks for test keys, e.g. `sample-my-app`. Sent as `source`. */
  source: string;
  /** Directory of the `.env` file. Default `process.cwd()`. */
  cwd?: string;
  /** A `fetch` to use instead of the global one. */
  fetch?: typeof fetch;
}

const IDEMPOTENCY_NAME = 'PAYME_TEST_IDEMPOTENCY_KEY';
/** Reasons that mean a stored Idempotency-Key points at a test client PayMe can no longer return. */
const STALE_KEY_REASONS = new Set<string | undefined>(['test_sandbox_expired', 'test_sandbox_claimed']);

/** A file's text; a missing file reads as empty. */
async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** Sets keys in a dotenv file and removes the `remove` keys, keeping every other line as it is. Creates the file when missing. */
async function upsertEnvFile(path: string, entries: Record<string, string>, remove: readonly string[] = []): Promise<void> {
  const lines = (await readText(path)).split('\n').filter((line) => !remove.some((key) => line.startsWith(`${key}=`)));
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(entries)) {
    const index = lines.findIndex((line) => line.startsWith(`${key}=`));
    if (index === -1) lines.push(`${key}=${value}`);
    else lines[index] = `${key}=${value}`;
  }
  await writeFile(path, `${lines.join('\n')}\n`, { mode: 0o600 });
}

/**
 * Gets PayMe test keys into `.env` without an account (test platform only). Reuses the four
 * values when `.env` has them. Otherwise it stores an idempotency key in `.env` first (a retry
 * after a crash returns the same test client), creates the test client, then writes
 * `PAYME_TEST_POS_KEY`, `PAYME_TEST_ECOM_KEY`, `PAYME_TEST_STORE_UUID` and `PAYME_TERMINAL_UUID`
 * and removes the idempotency key. A stored key whose test client has expired or was claimed is
 * replaced by a new one. Other lines of `.env` stay as they are. It never logs a key: print the
 * claim link yourself.
 *
 * Guide: https://www.paymepos.com/docs/guides/quickstart.md#get-test-keys-without-an-account
 */
export async function setup(options: SetupOptions): Promise<SetupResult> {
  const cwd = options.cwd ?? process.cwd();
  const path = join(cwd, '.env');
  const env = parseEnv(await readText(path));
  if (VALUE_NAMES.every((name) => env[name])) {
    return { status: 'found', values: Object.fromEntries(VALUE_NAMES.map((name) => [name, env[name]])) as SetupValues };
  }

  // `test_none` only picks the test platform host; the sandbox route takes no key.
  const client = createPaymeClient({ key: 'test_none', fetch: options.fetch });
  const create = async (storedKey: string | undefined): Promise<TestSandbox> => {
    // Store the Idempotency-Key before sending: a retry after a crash returns the same test client.
    const idempotencyKey = storedKey || randomUUID();
    if (idempotencyKey !== storedKey) await upsertEnvFile(path, { [IDEMPOTENCY_NAME]: idempotencyKey });
    return createTestSandbox(client, {
      idempotencyKey,
      appDescription: `An app built on the PayMe SDK: ${options.source}.`,
      source: options.source,
    });
  };
  let sandbox: TestSandbox;
  try {
    sandbox = await create(env[IDEMPOTENCY_NAME]);
  } catch (error) {
    // A key left by an earlier run whose test client expired or was claimed: start over with a new one.
    if (!env[IDEMPOTENCY_NAME] || !(error instanceof PaymeError) || !STALE_KEY_REASONS.has(error.reason)) throw error;
    sandbox = await create(undefined);
  }
  const values: SetupValues = {
    PAYME_TEST_POS_KEY: sandbox.apiKeys.pos,
    PAYME_TEST_ECOM_KEY: sandbox.apiKeys.ecom,
    PAYME_TEST_STORE_UUID: sandbox.stores.ecom.uuid,
    PAYME_TERMINAL_UUID: sandbox.terminal.uuid,
  };
  // The key has done its job: a setup after the keys are cleared must create a new test client.
  await upsertEnvFile(path, values, [IDEMPOTENCY_NAME]);
  return { status: 'created', values, claim: sandbox.claim };
}

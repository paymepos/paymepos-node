// End-to-end smoke on the PayMe test platform: node e2e/smoke.ts, deno run, or bun run.
// Reads PAYME_TEST_POS_KEY, PAYME_TEST_ECOM_KEY, PAYME_TEST_STORE_UUID and PAYME_TERMINAL_UUID
// from the environment. Never prints a key. Exits non-zero on failure.
import { runSmoke, type SmokeEnv } from './steps.ts';

// Deno without --allow-env throws on process.env access, so read one name at a time.
function readEnv(name: keyof SmokeEnv): string | undefined {
  try {
    return process.env[name];
  } catch {
    return undefined;
  }
}

const env: SmokeEnv = {
  PAYME_TEST_POS_KEY: readEnv('PAYME_TEST_POS_KEY'),
  PAYME_TEST_ECOM_KEY: readEnv('PAYME_TEST_ECOM_KEY'),
  PAYME_TEST_STORE_UUID: readEnv('PAYME_TEST_STORE_UUID'),
  PAYME_TERMINAL_UUID: readEnv('PAYME_TERMINAL_UUID'),
};

const started = Date.now();
try {
  const result = await runSmoke(env, console.log);
  console.log(`OK  paid checks ${result.paidChecks} (probe ${result.probe}), ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (error) {
  console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

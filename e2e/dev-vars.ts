// Writes e2e/.dev.vars (gitignored) from the environment, for `wrangler dev` in local mode.
import { writeFileSync } from 'node:fs';

const NAMES = ['PAYME_TEST_POS_KEY', 'PAYME_TEST_ECOM_KEY', 'PAYME_TEST_STORE_UUID', 'PAYME_TERMINAL_UUID'];
const missing = NAMES.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing: ${missing.join(', ')}`);
  process.exit(1);
}
writeFileSync(new URL('./.dev.vars', import.meta.url), NAMES.map((name) => `${name}=${process.env[name]}\n`).join(''), { mode: 0o600 });

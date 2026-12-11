#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createPaymeClient, PaymeError, getIntegrationStatus, sendTestWebhook } from '../src/index.ts';
import { setup } from '../src/setup-node.ts';

/** Where `main` writes, reads and sends. Every field defaults to the real process. */
export interface MainIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  fetch?: typeof fetch;
  cwd?: string;
  /** Environment variables; they win over `.env`. */
  env?: Record<string, string | undefined>;
}

const USAGE = `Usage: paymepos <command>

Commands:
  setup --source <source>   Get test keys without an account and write them to .env
  verify --recipe <slug>    Check a recipe of the integration status; exit 0 when done
  webhooks test <uuid>      Send a test event to a webhook subscription

Options:
  -h, --help                Show this help

Keys are read from .env and the environment, and never printed.
`;

const CLAIM_WARNING = `Treat this link like a password: whoever opens it first owns the test client. Unclaimed test
clients are deleted after 7 days. Running setup again does not show the link again.`;

const POS_RECIPE = 'point-of-sale-payments';

/** Runs one command and returns the exit code: 0 done, 1 failed or not done, 2 wrong usage or missing key. */
export async function main(argv: string[], io: MainIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => void process.stderr.write(text));
  const usageError = (message?: string) => {
    stderr(`${message ? `${message}\n\n` : ''}${USAGE}`);
    return 2;
  };

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        source: { type: 'string' },
        recipe: { type: 'string' },
      },
    });
  } catch (error) {
    return usageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    stdout(USAGE);
    return 0;
  }

  const cwd = io.cwd ?? process.cwd();
  // A key from the environment, else from `.env` (a missing file reads as empty).
  const keyOf = async (name: string): Promise<string | undefined> => {
    const file = await readFile(join(cwd, '.env'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return (io.env ?? process.env)[name] || parseEnv(file)[name];
  };
  const missing = (name: string) =>
    usageError(`${name} is not set. Run \`paymepos setup --source <source>\` first, or set it in the environment.`);
  try {
    const [command, sub, uuid] = positionals;
    if (command === 'setup' && values.source) {
      return await runSetup(values.source, cwd, io, stdout);
    }
    if (command === 'verify' && values.recipe) {
      const key = await keyOf('PAYME_TEST_POS_KEY');
      if (!key) return missing('PAYME_TEST_POS_KEY');
      return await runVerify(values.recipe, key, io, stdout, stderr);
    }
    if (command === 'webhooks' && sub === 'test' && uuid) {
      const key = await keyOf('PAYME_TEST_ECOM_KEY');
      if (!key) return missing('PAYME_TEST_ECOM_KEY');
      const delivery = await sendTestWebhook(createPaymeClient({ key, fetch: io.fetch }), uuid);
      stdout(`Test event queued for webhook ${uuid}. Delivery: ${delivery.uuid}\n`);
      return 0;
    }
    return usageError(positionals.length === 0 ? undefined : 'Unknown command or missing argument.');
  } catch (error) {
    stderr(`paymepos: ${describe(error)}\n`);
    return 1;
  }
}

function describe(error: unknown): string {
  if (error instanceof PaymeError) return `${error.status} ${error.reason ?? 'error'}${error.detail ? `: ${error.detail}` : ''}`;
  return error instanceof Error ? error.message : String(error);
}

async function runSetup(source: string, cwd: string, io: MainIo, stdout: (text: string) => void): Promise<number> {
  const result = await setup({ source, cwd, fetch: io.fetch });
  if (result.status === 'found') {
    stdout('PayMe test keys found in .env.\n');
    return 0;
  }
  stdout(`Test client created. Wrote ${Object.keys(result.values).join(', ')} to .env.\n`);
  stdout(`\nKeep it by claiming it before ${result.claim.expiresAt}:\n  ${result.claim.url}\n${CLAIM_WARNING}\n`);
  return 0;
}

async function runVerify(slug: string, key: string, io: MainIo, stdout: (text: string) => void, stderr: (text: string) => void): Promise<number> {
  const status = await getIntegrationStatus(createPaymeClient({ key, fetch: io.fetch }));
  const recipe = status.recipes.find((r) => r.slug === slug);
  if (!recipe) {
    stderr(`The integration status has no "${slug}" recipe.\n`);
    return 1;
  }
  stdout(`${JSON.stringify(recipe, null, 2)}\n`);
  if (recipe.done) {
    stdout(`\nDone: recipe "${slug}" is complete.\n`);
    return 0;
  }
  stderr(
    slug === POS_RECIPE
      ? '\nNot done yet: take an approved (10.00), a declined (10.05), a not charged (10.10) and a cancelled (10.30) payment.\n'
      : `\nNot done yet: recipe "${slug}" has steps left. See the fields above.\n`,
  );
  return 1;
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}

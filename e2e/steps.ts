// The smoke steps, shared by every runtime (node, deno, bun, Workers). Uses only the public API.
import {
  cancelTerminalPayment,
  createPaymeClient,
  createPaymentLink,
  createPaymentSession,
  createTestPayment,
  getIntegrationStatus,
  startTerminalPayment,
  waitForPaymentSession,
  waitForTerminalPayment,
  type PaymeClient,
  type TerminalPayment,
} from '@paymepos/node';
import { classifyProbe } from './probe.ts';

export interface SmokeEnv {
  PAYME_TEST_POS_KEY?: string;
  PAYME_TEST_ECOM_KEY?: string;
  PAYME_TEST_STORE_UUID?: string;
  PAYME_TERMINAL_UUID?: string;
}

export interface SmokeResult {
  terminalRecipeDone: boolean;
  paidChecks: 'passed' | 'skipped';
  probe: string;
  lines: string[];
}

interface Case {
  /** Minor units: the last two digits pick the outcome on the virtual terminal. */
  amount: number;
  expected: TerminalPayment['status'];
  cancel?: boolean;
}

const CASES: Case[] = [
  { amount: 1000, expected: 'paid' },
  { amount: 1005, expected: 'refused' },
  { amount: 1010, expected: 'not_charged' },
  { amount: 1030, expected: 'cancelled', cancel: true },
];

const uuid = (): string => crypto.randomUUID();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function need(env: SmokeEnv, name: keyof SmokeEnv): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function recipeDone(client: PaymeClient, slug: string): Promise<boolean> {
  // The integration status counts outcomes a few seconds after they happen.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const { recipes } = await getIntegrationStatus(client);
    if (recipes.find((recipe) => recipe.slug === slug)?.done === true) return true;
    await sleep(3000);
  }
  return false;
}

/** Runs every step; throws on the first failure. `log` gets one line per check. */
export async function runSmoke(env: SmokeEnv, log: (line: string) => void): Promise<SmokeResult> {
  const lines: string[] = [];
  const out = (line: string): void => {
    lines.push(line);
    log(line);
  };
  const pos = createPaymeClient({ key: need(env, 'PAYME_TEST_POS_KEY') });
  const ecom = createPaymeClient({ key: need(env, 'PAYME_TEST_ECOM_KEY') });
  const storeUuid = need(env, 'PAYME_TEST_STORE_UUID');
  const terminalUuid = need(env, 'PAYME_TERMINAL_UUID');
  const run = uuid().slice(0, 8);

  // The virtual terminal takes one payment at a time: strictly one after another.
  for (const testCase of CASES) {
    const amount = { amount: testCase.amount, currency: 'EUR' };
    let payment = await startTerminalPayment(pos, {
      terminalUuid,
      amount,
      reference: `e2e-${run}-${testCase.amount}`,
      idempotencyKey: uuid(),
    });
    if (testCase.cancel) {
      await sleep(2000);
      payment = await cancelTerminalPayment(pos, payment.uuid);
    }
    payment = await waitForTerminalPayment(pos, payment.uuid);
    if (payment.status !== testCase.expected) {
      throw new Error(`Payment ${payment.uuid} (${testCase.amount}) ended ${payment.status}, expected ${testCase.expected}`);
    }
    out(`PASS  terminal ${(testCase.amount / 100).toFixed(2)} -> ${payment.status}`);
  }
  const terminalRecipeDone = await recipeDone(pos, 'point-of-sale-payments');
  if (!terminalRecipeDone) throw new Error('Recipe point-of-sale-payments is not done');
  out('PASS  recipe point-of-sale-payments done');

  const amount = { amount: 1000, currency: 'EUR' };
  const session = await createPaymentSession(ecom, {
    amount,
    description: 'SDK e2e smoke',
    storeUuid,
    returnUrl: 'https://example.com/return',
    reference: `e2e-${run}-session`,
    idempotencyKey: uuid(),
  });
  const link = await createPaymentLink(ecom, {
    amount,
    description: 'SDK e2e smoke',
    storeUuid,
    reference: `e2e-${run}-link`,
    idempotencyKey: uuid(),
  });
  out(`PASS  payment session ${session.uuid} and payment link ${link.uuid} created`);

  // KTD9: one probe call decides whether the paid checks run.
  let probeError: unknown;
  try {
    await createTestPayment(ecom, { paymentSessionUuid: session.uuid, outcome: 'authorised' });
  } catch (error) {
    probeError = error;
  }
  const verdict = classifyProbe(probeError);
  if (verdict === 'fail') throw probeError;
  if (verdict === 'skip') {
    const { status, reason } = probeError as { status: number; reason?: string };
    const probe = `${status} ${reason ?? '(no reason)'}`;
    out(`SKIP  paid session, paid link and checkout recipe: testPayments route not deployed (${probe})`);
    return { terminalRecipeDone, paidChecks: 'skipped', probe, lines };
  }

  const paid = await waitForPaymentSession(ecom, session.uuid);
  if (paid.state !== 'paid') throw new Error(`Payment session ${session.uuid} ended ${paid.state}, expected paid`);
  out('PASS  payment session paid');
  await createTestPayment(ecom, { paymentRequestUuid: link.uuid, outcome: 'authorised' });
  out('PASS  payment link paid');
  if (!(await recipeDone(ecom, 'checkout'))) throw new Error('Recipe checkout is not done');
  out('PASS  recipe checkout done');
  return { terminalRecipeDone, paidChecks: 'passed', probe: '202', lines };
}

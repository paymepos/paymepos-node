import createClient from 'openapi-fetch';
import type { ExtraPaths } from './extra-paths.ts';
import { createRetryFetch, type CallPolicy } from './fetch.ts';
import type { paths as ClientPaths } from './generated/client.ts';
import type { paths as TestPlatformPaths } from './generated/test-platform.ts';

/** Every route the SDK can call: the client API, the test platform and two routes not in a spec yet. */
export type Paths = ClientPaths & TestPlatformPaths & ExtraPaths;

/** What every helper accepts as its last argument: the caller's `AbortSignal`. */
export interface CallOptions {
  /** Aborts the call; the promise rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface PaymeClientOptions {
  /** API key, sent as a Bearer token. Its prefix (`test_` or `live_`) picks the API host. */
  key: string;
  /** API host. Wins over `PAYME_API_BASE_URL` and over the key prefix. */
  baseUrl?: string;
  /** A `fetch` to use instead of the global one. The global one is read at call time. */
  fetch?: typeof fetch;
}

export interface PaymeClient {
  /** The `openapi-fetch` client over every route. A non-2xx answer rejects with a `PaymeError`. */
  api: ReturnType<typeof createClient<Paths>>;
  /** From the key prefix; a key without a known prefix counts as `test`. */
  environment: 'test' | 'live';
}

const TEST_HOST = 'https://api.paymepos.dev';
const LIVE_HOST = 'https://api.paymepos.com';

/**
 * The one environment lookup, over `process.env` (Node, Bun, Deno 2). No env access (Workers) or
 * no permission (Deno without `--allow-env` throws) counts as unset.
 */
function readEnv(name: string): string | undefined {
  try {
    return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] || undefined;
  } catch {
    return undefined;
  }
}

/** The `fetch` getter of each client, so `callFetch` can build a per-call wrapper over it. */
const fetchOf = new WeakMap<PaymeClient, () => typeof fetch>();

/**
 * Creates the client every helper takes as its first argument. Base URL: `baseUrl` option, then
 * `PAYME_API_BASE_URL`, then the key prefix. Throws before any request when none gives one.
 *
 * ```ts
 * const client = createPaymeClient({ key: 'test_...' });
 * const { data } = await client.api.GET('/pos/v1/client/terminalAvailability');
 * ```
 */
export function createPaymeClient(options: PaymeClientOptions): PaymeClient {
  const { key } = options;
  const live = key.startsWith('live_');
  const derived = live ? LIVE_HOST : key.startsWith('test_') ? TEST_HOST : undefined;
  const base = options.baseUrl ?? readEnv('PAYME_API_BASE_URL') ?? derived;
  if (!base) {
    throw new Error('PayMe key must start with "test_" or "live_", or pass baseUrl (or set PAYME_API_BASE_URL).');
  }
  const baseUrl = base.replace(/\/+$/, '');
  const getFetch = () => options.fetch ?? globalThis.fetch;
  const api = createClient<Paths>({
    baseUrl,
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    fetch: createRetryFetch(getFetch),
  });
  // The key lives only in the request headers, never on the client: logging the client cannot print it.
  const client: PaymeClient = { api, environment: live ? 'live' : 'test' };
  fetchOf.set(client, getFetch);
  return client;
}

/**
 * Per-call policy for a helper: the `fetch` to hand to one `client.api` call, with its own timeout,
 * or the wrapper retries switched off when the helper runs its own retry loop.
 *
 * ```ts
 * await client.api.POST(path, { body, fetch: callFetch(client, { timeoutMs: 30_000, retry: false }) });
 * ```
 */
export function callFetch(client: PaymeClient, policy: CallPolicy): (request: Request) => Promise<Response> {
  const getFetch = fetchOf.get(client);
  if (!getFetch) throw new TypeError('callFetch needs a client made by createPaymeClient');
  return createRetryFetch(getFetch, policy);
}

/** Every start, create or refund call needs a key from the caller, so a retry never makes a second one. */
export interface IdempotencyKey {
  /** 1 to 255 characters. One key per attempt; reuse it only to retry the same request. */
  idempotencyKey: string;
}

/** Throws before any request when the key is missing, empty or longer than 255 characters (R8). */
export function requireKey(key: unknown): string {
  if (typeof key !== 'string' || key.length < 1 || key.length > 255) {
    throw new TypeError('idempotencyKey is required: a string of 1 to 255 characters.');
  }
  return key;
}

/**
 * The `data` of a `{ data }` answer. Errors already rejected, so this only guards a missing body.
 * The generated schemas mark the inner `data` optional; the API always sends it.
 */
export function unwrap<T>(result: { data?: { data?: T } }): T {
  const data = result.data?.data;
  if (data === undefined) throw new Error('PayMe answered without a data field');
  return data;
}

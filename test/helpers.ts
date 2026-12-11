import type { TestContext } from 'node:test';

/** One request the stubbed `fetch` received. */
export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string | null;
}

/** A queued answer: a `Response` to return, or an `Error` to throw as a network failure. */
export type Answer = Response | Error;

export const ok = (data: unknown, status = 200): Response => Response.json({ data }, { status });

export const problem = (status: number, reason: string, headers: Record<string, string> = {}): Response =>
  Response.json({ status, reason, code: '20111', detail: `detail for ${reason}` }, { status, headers });

/**
 * Builds a `fetch` replacement that records every call and answers from a queue.
 * Pass it to a client as its `fetch`, or install it with `withFetch`.
 */
export function queuedFetch(answers: Answer[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    calls.push({
      url: request ? request.url : String(input),
      method: request ? request.method : (init?.method ?? 'GET'),
      headers: new Headers(request ? request.headers : init?.headers),
      body: request ? await request.clone().text() : typeof init?.body === 'string' ? init.body : null,
    });
    const answer = answers.shift();
    if (!answer) throw new Error('No answer queued');
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetch: stub as typeof fetch, calls };
}

/** Replaces `globalThis.fetch` with a queue of answers for the duration of one test. */
export async function withFetch(answers: Answer[], test: (calls: Call[]) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const { fetch: stub, calls } = queuedFetch(answers);
  globalThis.fetch = stub;
  try {
    await test(calls);
  } finally {
    globalThis.fetch = original;
  }
}

/** Ticks the mocked clock a second at a time until the promise settles; returns the seconds waited. */
export async function drive(t: TestContext, promise: Promise<unknown>): Promise<number> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  let seconds = 0;
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    if (done) return seconds;
    t.mock.timers.tick(1000);
    seconds += 1;
  }
}

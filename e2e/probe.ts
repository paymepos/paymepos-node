// KTD9: decide what the answer of the one probe call to POST /ecom/v1/client/testPayments means.
// Only a 404 that is NOT one of the route's own reasons says the route is not deployed.

const ROUTE_REASONS = new Set([
  'session_not_found',
  'payment_request_not_found',
  'store_not_found',
  'test_payments_unavailable',
]);

export type ProbeVerdict = 'run' | 'skip' | 'fail';

/** `undefined` means the probe call succeeded (202). */
export function classifyProbe(error: unknown): ProbeVerdict {
  if (error === undefined) return 'run';
  const { status, reason } = (error ?? {}) as { status?: unknown; reason?: unknown };
  if (status === 404 && !(typeof reason === 'string' && ROUTE_REASONS.has(reason))) return 'skip';
  return 'fail';
}

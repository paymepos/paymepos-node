/**
 * Standard Webhooks test data. The reference vector is the public one from the Standard Webhooks
 * Go implementation; the secret is not a PayMe secret.
 */
export const GO_VECTOR = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: '1614265330',
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
} as const;

/** The clock to verify the Go vector with: its own timestamp, in milliseconds. */
export const GO_VECTOR_NOW_MS = Number(GO_VECTOR.timestamp) * 1000;

/** A secret for the scenarios that sign their own payloads. */
export const TEST_SECRET = `whsec_${btoa('0123456789abcdef0123456789abcdef')}`;

/** Signs `${id}.${timestamp}.${body}` the Standard Webhooks way. Returns `v1,<base64>`. */
export async function sign(
  secret: string,
  id: string,
  timestamp: string | number,
  body: string | Uint8Array,
): Promise<string> {
  const raw = atob(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret);
  const keyBytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bodyBytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  const prefix = new TextEncoder().encode(`${id}.${timestamp}.`);
  const content = new Uint8Array(prefix.length + bodyBytes.length);
  content.set(prefix);
  content.set(bodyBytes, prefix.length);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, content));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

/** The three signature headers of one delivery, signed with `secret`. */
export async function signedHeaders(
  secret: string,
  id: string,
  timestamp: string | number,
  body: string | Uint8Array,
): Promise<Record<string, string>> {
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': await sign(secret, id, timestamp, body),
  };
}

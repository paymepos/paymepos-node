import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorFromResponse, networkError, PaymeError } from '../src/errors.ts';

test('problem+json fills every field', async () => {
  const response = Response.json(
    { status: 409, reason: 'terminal_hold', code: '20111', detail: 'Terminal busy' },
    { status: 409, headers: { 'Retry-After': '3' } },
  );
  const error = await errorFromResponse(response);
  assert.ok(error instanceof PaymeError);
  assert.equal(error.name, 'PaymeError');
  assert.equal(error.status, 409);
  assert.equal(error.reason, 'terminal_hold');
  assert.equal(error.code, '20111');
  assert.equal(error.detail, 'Terminal busy');
  assert.equal(error.message, 'Terminal busy');
  assert.equal(error.retryAfterSeconds, 3);
});

test('a problem without fields leaves them undefined and gets a default message', async () => {
  const error = await errorFromResponse(new Response('{}', { status: 500 }));
  assert.equal(error.reason, undefined);
  assert.equal(error.code, undefined);
  assert.equal(error.detail, undefined);
  assert.equal(error.retryAfterSeconds, undefined);
  assert.equal(error.message, 'PayMe answered 500');
});

test('a non-JSON body becomes the first 200 characters of detail', async () => {
  const error = await errorFromResponse(new Response('x'.repeat(300), { status: 502 }));
  assert.equal(error.detail, 'x'.repeat(200));
  assert.equal(error.reason, undefined);
});

test('an empty body and a JSON body that is not an object do not crash', async () => {
  assert.equal((await errorFromResponse(new Response('', { status: 500 }))).detail, undefined);
  assert.equal((await errorFromResponse(new Response('null', { status: 500 }))).detail, undefined);
  assert.equal((await errorFromResponse(new Response('[1]', { status: 500 }))).detail, undefined);
});

test('Retry-After as an HTTP-date, garbage and a missing header', async () => {
  const date = new Date(Date.now() + 10_000).toUTCString();
  const withDate = await errorFromResponse(new Response('{}', { status: 429, headers: { 'Retry-After': date } }));
  assert.ok(withDate.retryAfterSeconds !== undefined && withDate.retryAfterSeconds >= 8 && withDate.retryAfterSeconds <= 11);
  const garbage = await errorFromResponse(new Response('{}', { status: 429, headers: { 'Retry-After': 'soon' } }));
  assert.equal(garbage.retryAfterSeconds, undefined);
});

test('a network failure is status 0 and keeps the original error as cause', () => {
  const cause = new TypeError('fetch failed');
  const error = networkError(cause);
  assert.equal(error.status, 0);
  assert.equal(error.cause, cause);
  assert.equal(error.detail, 'fetch failed');
  assert.equal(networkError('boom').detail, 'boom');
});

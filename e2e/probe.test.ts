import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyProbe } from './probe.ts';

test('a successful probe runs the paid checks', () => {
  assert.equal(classifyProbe(undefined), 'run');
});

test('404 route_not_found or without reason skips (AE5)', () => {
  assert.equal(classifyProbe({ status: 404, reason: 'route_not_found' }), 'skip');
  assert.equal(classifyProbe({ status: 404, reason: undefined }), 'skip');
});

test('the route own 404 reasons fail', () => {
  for (const reason of ['session_not_found', 'payment_request_not_found', 'store_not_found', 'test_payments_unavailable']) {
    assert.equal(classifyProbe({ status: 404, reason }), 'fail');
  }
});

test('every other error fails', () => {
  assert.equal(classifyProbe({ status: 500, reason: 'route_not_found' }), 'fail');
  assert.equal(classifyProbe({ status: 401 }), 'fail');
  assert.equal(classifyProbe(new Error('network')), 'fail');
});

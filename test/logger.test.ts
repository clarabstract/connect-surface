// What the surface's log keeps of an error: its class and stack frames, never its message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorDetails } from '../src/logger.ts';

test('an error is logged by its class and frames, never a line of its message that looks like a frame', () => {
  const error = new TypeError('quoted value\n    at /attacker/chosen:1:1');
  const details = errorDetails(error);
  assert.equal(details['type'], 'TypeError');
  assert.ok(!('message' in details));
  assert.ok(!(details['stack'] as string[]).some((frame) => frame.includes('attacker')));
  assert.ok((details['stack'] as string[]).length > 0);
});

test('a file URL frame keeps no query or fragment', () => {
  const error = new Error('x');
  error.stack = 'Error: x\n    at f (file:///srv/app.js?token=abc#frag:3:7)';
  assert.deepEqual(errorDetails(error)['stack'], ['file:///srv/app.js:3:7']);
});

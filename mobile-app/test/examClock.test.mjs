import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCountdown,
  formatCountdownHHMMSS,
  formatCountdownMMSS,
  readCountdown,
} from '../src/utils/examClock.ts';

test('countdown anchors to monotonic clock and prevents device wall-clock tampering', () => {
  const anchor = createCountdown(60, 10000);
  assert.ok(anchor);
  assert.equal(readCountdown(anchor, 10000), 60);
  assert.equal(readCountdown(anchor, 15000), 55);
  assert.equal(readCountdown(anchor, 75000), 0);
  assert.equal(readCountdown(null, 10000), null);
});

test('formats MM:SS and HH:MM:SS cleanly', () => {
  assert.equal(formatCountdownMMSS(65), '01:05');
  assert.equal(formatCountdownMMSS(-5), '00:00');
  assert.equal(formatCountdownHHMMSS(3665), '01:01:05');
  assert.equal(formatCountdownHHMMSS(125), '02:05');
});


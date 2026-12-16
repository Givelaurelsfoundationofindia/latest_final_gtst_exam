import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioDbAnalyzer, MIC } from '../src/utils/audioActivity.ts';

test('audio analyzer calibrates noise floor and detects speech modulation', () => {
  const analyzer = createAudioDbAnalyzer();
  // Baseline below ABS_MIN_DB settles as silence.
  let reading = analyzer.updateDb(0, -80);
  assert.equal(reading.activity, 'silence');

  // Dynamic speech pulses (-32 to -48 dB) should confirm audio input and classify as speech.
  for (let i = 1; i <= 6; i += 1) {
    reading = analyzer.updateDb(i * 150, i % 2 === 0 ? -32 : -48);
  }
  assert.equal(reading.inputConfirmed, true);
  assert.equal(reading.activity, 'speech');
  assert.ok(reading.level > 0);
});

test('audio analyzer classifies continuous digital zeros >= 3s as no-signal', () => {
  const analyzer = createAudioDbAnalyzer();
  let reading = analyzer.updateDb(0, -160, { isDigitalZero: true });
  assert.equal(reading.activity, 'silence');

  reading = analyzer.updateDb(MIC.NO_SIGNAL_MS + 100, -160, { isDigitalZero: true });
  assert.equal(reading.activity, 'no-signal');
  assert.equal(reading.inputConfirmed, false);
});

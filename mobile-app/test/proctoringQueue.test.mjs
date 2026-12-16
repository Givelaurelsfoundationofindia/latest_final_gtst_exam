import test from 'node:test';
import assert from 'node:assert/strict';
import { createProctoringQueue } from '../src/utils/proctoringQueue.ts';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: async (k) => store.get(k) ?? null,
    setItem: async (k, v) => {
      store.set(k, v);
    },
    dump: (k) => JSON.parse(store.get(k) || '[]'),
  };
}

test('proctoringQueue persists offline events and flushes sequentially with idempotent IDs', async () => {
  const storage = createMemoryStorage();
  const sent = [];
  let shouldFail = true;
  let seq = 0;

  const queue = createProctoringQueue({
    key: 'proctor:test-session',
    storage,
    uuid: () => `evt-${++seq}`,
    now: () => '2026-01-01T00:00:00.000Z',
    send: async (event) => {
      if (shouldFail) throw new Error('Network down');
      sent.push(event);
      return { success: true, recorded: true };
    },
  });

  const first = queue.enqueue('NO_FACE', 'Face left camera');
  await assert.rejects(() => first.flush);
  assert.equal(queue.pending(), 1);
  assert.equal(storage.dump('proctor:test-session').length, 1);

  shouldFail = false;
  const second = queue.enqueue('TAB_SWITCH', 'Left app');
  const ack = await second.flush;
  assert.equal(ack.recorded, true);
  assert.equal(queue.pending(), 0);
  assert.deepEqual(
    sent.map((e) => [e.clientEventId, e.eventType]),
    [
      ['evt-1', 'NO_FACE'],
      ['evt-2', 'TAB_SWITCH'],
    ]
  );
  assert.equal(storage.dump('proctor:test-session').length, 0);
});

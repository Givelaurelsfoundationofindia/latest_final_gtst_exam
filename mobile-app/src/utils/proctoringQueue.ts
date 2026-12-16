export interface QueuedProctoringEvent {
  clientEventId: string;
  occurredAt: string;
  eventType: string;
  eventMessage: string;
}

export interface ProctoringStorageAdapter {
  getItem: (key: string) => Promise<string | null> | string | null;
  setItem: (key: string, value: string) => Promise<void> | void;
}

export function generateUuid(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Durable, sequential, idempotent proctoring event queue.
 * Mirrors src/utils/proctoringQueue.js with async storage support for React Native.
 */
export function createProctoringQueue({
  key,
  storage,
  send,
  now = () => new Date().toISOString(),
  uuid = generateUuid,
}: {
  key: string;
  storage?: ProctoringStorageAdapter;
  send: (event: QueuedProctoringEvent) => Promise<any>;
  now?: () => string;
  uuid?: () => string;
}) {
  let events: QueuedProctoringEvent[] = [];
  let busy: Promise<Map<string, any>> | null = null;
  let hydrated = false;

  const hydrate = async () => {
    if (hydrated || !storage) {
      hydrated = true;
      return;
    }
    hydrated = true;
    try {
      const raw = await storage.getItem(key);
      const saved = JSON.parse(raw || '[]');
      if (Array.isArray(saved)) {
        const valid = saved.filter((e) => e?.clientEventId && e?.eventType && e?.occurredAt);
        const existingIds = new Set(events.map((e) => e.clientEventId));
        events = [...valid.filter((e) => !existingIds.has(e.clientEventId)), ...events];
      }
    } catch {
      // Memory queue remains usable if storage fails.
    }
  };

  const persist = async () => {
    if (!storage) return;
    try {
      await storage.setItem(key, JSON.stringify(events));
    } catch {
      // Memory fallback.
    }
  };

  const flush = () => {
    if (busy) return busy;
    busy = (async () => {
      await hydrate();
      const acknowledgements = new Map<string, any>();
      while (events.length) {
        const event = events[0];
        const response = await send(event);
        if (!response?.success) throw new Error('Event was not acknowledged');
        acknowledgements.set(event.clientEventId, response);
        events.shift();
        await persist();
      }
      return acknowledgements;
    })().finally(() => {
      busy = null;
    });
    return busy;
  };

  const enqueue = (eventType: string, eventMessage: string) => {
    const event: QueuedProctoringEvent = {
      clientEventId: uuid(),
      occurredAt: now(),
      eventType,
      eventMessage,
    };
    events.push(event);
    void persist();
    return {
      event,
      flush: flush().then((acks) => acks.get(event.clientEventId)),
    };
  };

  return {
    hydrate,
    enqueue,
    flush,
    pending: () => events.length,
  };
}


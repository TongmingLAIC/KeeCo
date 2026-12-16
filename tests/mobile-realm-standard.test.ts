import { expect, it } from 'vitest';
import {
  installRealmStandardFacilities,
  type RealmStandardFacilities
} from '../apps/mobile/host/realm-standard.js';
import type { TrustedAsyncEvent } from '../apps/mobile/src/trusted-abi.js';

function installTestRealm(network?: Pick<RealmStandardFacilities, 'http' | 'async'>) {
  const names = [
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    'TextDecoder',
    'FormData',
    'structuredClone',
    'AbortController',
    'AbortSignal',
    'ReadableStream',
    'Response',
    'fetch'
  ] as const;
  const saved = names.map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const unused = (): never => {
    throw new Error('unexpected native facility call');
  };
  const handle = installRealmStandardFacilities({
    http: { open: unused, read: unused, cancel: unused },
    timers: { start: unused, clear: unused },
    async: { setSink() {} },
    ...network
  });
  return () => {
    handle.dispose();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
}

it.each(['中📊', ''])(
  'receives a buffered native HTTP response synchronously on read (%j)',
  async (text) => {
    let sink!: (events: readonly TrustedAsyncEvent[]) => void;
    const bytes = Buffer.from(text).toString('latin1');
    let offset = 0;
    const dispose = installTestRealm({
      async: {
        setSink: (callback) => {
          sink = callback;
        }
      },
      http: {
        open() {
          queueMicrotask(() =>
            sink([{ kind: 'http_headers', jobId: 1, status: 200, headers: {} }])
          );
          return { jobId: 1 };
        },
        read(jobId) {
          const b = bytes[offset++];
          sink([b === undefined ? { kind: 'http_end', jobId } : { kind: 'http_chunk', jobId, b }]);
        },
        cancel() {}
      }
    });
    try {
      const response = await fetch('https://fixture.invalid/');
      const stalled = new Promise<null>((resolve) => setImmediate(() => resolve(null)));
      expect(await Promise.race([response.text(), stalled])).toBe(text);
    } finally {
      dispose();
    }
  }
);

it('clones shared views, collection cycles and sparse records, and detaches aborted compositions', () => {
  const dispose = installTestRealm();
  try {
    const buffer = new ArrayBuffer(24);
    const bytes = new Uint8Array(buffer, 4, 8);
    bytes[2] = 37;
    const record = {
      buffer,
      bytes,
      view: new DataView(buffer, 8, 4),
      map: new Map(),
      set: new Set(),
      sparse: new Array(3),
      count: 3n
    };
    record.map.set(record, record.set);
    record.set.add(record);
    record.sparse[2] = record;
    const copy = structuredClone(record);
    expect(copy.buffer).not.toBe(buffer);
    expect(copy.bytes.buffer).toBe(copy.buffer);
    expect(copy.view.buffer).toBe(copy.buffer);
    expect(copy.bytes[2]).toBe(37);
    expect(copy.map.get(copy)).toBe(copy.set);
    expect(copy.set.has(copy)).toBe(true);
    expect(0 in copy.sparse).toBe(false);
    expect(copy.sparse[2]).toBe(copy);
    expect(copy.count).toBe(3n);
    expect(() => structuredClone(() => {})).toThrow();
    const live = new AbortController(),
      stopped = new AbortController();
    let listeners = 0;
    const add = live.signal.addEventListener.bind(live.signal),
      remove = live.signal.removeEventListener.bind(live.signal);
    live.signal.addEventListener = (...args: Parameters<typeof add>) => {
      listeners++;
      add(...args);
    };
    live.signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      listeners--;
      remove(...args);
    };
    stopped.abort('stopped');
    expect(AbortSignal.any([live.signal, stopped.signal]).reason).toBe('stopped');
    expect(listeners).toBe(0);
    expect(() => AbortSignal.any([live.signal, {} as AbortSignal])).toThrow();
    expect(listeners).toBe(0);
  } finally {
    dispose();
  }
});

import type { AsrEvent } from '../types.js';

/**
 * Bounded, non-blocking event queue backing each upstream client's
 * `events()` AsyncIterable. Mirrors the legacy Go `chan Event` with cap 64
 * and the emit-with-default discipline: pushing never blocks the read pump —
 * a slow downstream consumer drops events rather than stalling upstream
 * reads. `end()` terminates the iterator; pushes after end are dropped.
 */
export class AsrEventQueue {
  private readonly buffer: AsrEvent[] = [];
  private readonly waiting: ((result: IteratorResult<AsrEvent>) => void)[] = [];
  private ended = false;

  constructor(private readonly capacity = 64) {}

  /** Never blocks; drops when full or after end (legacy emit semantics). */
  push(event: AsrEvent): void {
    if (this.ended) return;
    const resolve = this.waiting.shift();
    if (resolve) {
      resolve({ value: event, done: false });
      return;
    }
    if (this.buffer.length >= this.capacity) return;
    this.buffer.push(event);
  }

  /** Close the queue; pending and future consumers see the iterator end. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const resolve of this.waiting.splice(0)) {
      resolve({ value: undefined, done: true });
    }
  }

  iterator(): AsyncIterable<AsrEvent> {
    const next = (): Promise<IteratorResult<AsrEvent>> => {
      const buffered = this.buffer.shift();
      if (buffered !== undefined) return Promise.resolve({ value: buffered, done: false });
      if (this.ended) return Promise.resolve({ value: undefined, done: true });
      return new Promise<IteratorResult<AsrEvent>>((resolve) => {
        this.waiting.push(resolve);
      });
    };
    return { [Symbol.asyncIterator]: () => ({ next }) };
  }
}

/** Legacy outbound.ProviderError. */
export class AsrProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly detail: string
  ) {
    super(`asr upstream ${provider}: ${detail}`);
    this.name = 'AsrProviderError';
  }
}

export function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value !== undefined && value.trim() !== '') return value;
  }
  return '';
}

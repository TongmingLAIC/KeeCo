import { expect, it, vi } from 'vitest';
import {
  InteractionClient,
  type ClientTailEvent,
  type ClientTransport
} from '@keeco/interaction-client';

it('replaces a subscription and ignores already-queued events from its predecessor', () => {
  const subscriptions: {
    cursor: string | null;
    emit(event: ClientTailEvent): void;
    release(): void;
  }[] = [];
  const transport: ClientTransport = {
    request: async () => {
      throw new Error('Unexpected request');
    },
    subscribeEvents(_resource, cursor, emit) {
      const release = vi.fn();
      subscriptions.push({ cursor, emit, release });
      return release;
    }
  };
  const client = new InteractionClient(transport, {
    clientKind: 'web',
    presentation: {
      pointer: true,
      keyboard: true,
      touch: false,
      viewport: { width: 800, height: 600 },
      rendersImages: true
    }
  });
  const event = (eventId: string): ClientTailEvent => ({
    eventId,
    type: 'observation',
    at: '2026-10-11T00:00:00Z',
    payload: {}
  });
  const seen: string[] = [];
  const listener = (value: ClientTailEvent) => seen.push(value.eventId);
  const old = client.subscribe('resource', listener);
  subscriptions[0]!.emit(event('first'));
  client.subscribe('resource', listener);
  expect(subscriptions[0]!.release).toHaveBeenCalledOnce();
  expect(subscriptions[1]!.cursor).toBe('first');
  subscriptions[1]!.emit(event('second'));
  subscriptions[0]!.emit(event('late'));
  old();
  client.subscribe('resource', listener);
  expect(subscriptions[2]!.cursor).toBe('second');
  expect(seen).toEqual(['first', 'second']);
  client.dispose();
  expect(subscriptions[2]!.release).toHaveBeenCalledOnce();
});

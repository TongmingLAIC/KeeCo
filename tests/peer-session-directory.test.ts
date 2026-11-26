import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import {
  mergeDirectoryGroups,
  mapDirectoryDevices
} from '../packages/connections/src/session-directory.js';

const deviceId = newEntityId(),
  sessionId = newEntityId();
function group(actions: string[]): PeerSessionDirectoryGroup {
  const pairingId = newEntityId();
  return {
    deviceId,
    pairingId,
    label: 'Computer',
    state: 'available',
    sessionsState: 'ready',
    sessions: [{ id: sessionId, title: 'Conversation', pairingId, grantId: newEntityId(), actions }]
  };
}

it('deduplicates alternate routes without inventing a union of grant permissions', () => {
  const reader = group(['read', 'approval.respond']);
  const writer = group(['read', 'input.submit']);
  const result = mergeDirectoryGroups([reader, writer]);
  expect(result).toHaveLength(1);
  expect(result[0]!.sessions).toEqual(writer.sessions);
  expect(result[0]!.sessions[0]!.actions).not.toContain('approval.respond');
  expect(reader.sessions).toHaveLength(1);
  expect(reader.sessions[0]!.actions).toEqual(['read', 'approval.respond']);
});

it('retains separate Kee grants and their original routes', () => {
  const a = group(['kee.read']),
    b = group(['kee.sync']);
  expect(mergeDirectoryGroups([a, b], true)[0]!.sessions).toEqual([...a.sessions, ...b.sessions]);
});

it('does not turn an unreadable route into an empty or complete directory', () => {
  const ready = group(['read']);
  const failed = {
    ...group(['read']),
    sessions: [],
    state: 'unavailable' as const,
    sessionsState: 'unavailable' as const
  };
  for (const sources of [
    [ready, failed],
    [failed, ready]
  ])
    expect(mergeDirectoryGroups(sources)[0]).toMatchObject({
      state: 'available',
      sessionsState: 'partial',
      sessions: ready.sessions
    });
  expect(
    mergeDirectoryGroups([{ ...ready, sessions: [], sessionsState: 'not-shared' }, failed])[0]
  ).toMatchObject({ state: 'available', sessionsState: 'unavailable', sessions: [] });
});

it('bounds directory requests while allowing later devices to complete before a slow one', async () => {
  const resolvers = new Map<number, () => void>();
  const completed: number[] = [];
  const run = mapDirectoryDevices([0, 1, 2, 3], async (id) => {
    await new Promise<void>((resolve) => resolvers.set(id, resolve));
    completed.push(id);
    return id;
  });
  expect([...resolvers.keys()]).toEqual([0, 1, 2]);
  resolvers.get(1)!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(completed).toEqual([1]);
  expect(resolvers.has(3)).toBe(true);
  for (const resolve of resolvers.values()) resolve();
  expect(await run).toEqual([0, 1, 2, 3]);
});

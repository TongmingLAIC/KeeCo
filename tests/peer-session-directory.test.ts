import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { validateTrustedSettlement } from '../apps/mobile/src/trusted-abi.js';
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

it('keeps a devices-only directory with overlapping routes valid on the native bridge', () => {
  const lan: PeerSessionDirectoryGroup = {
    deviceId,
    pairingId: newEntityId(),
    label: '工作电脑',
    state: 'checking',
    sessions: []
  };
  const cloud: PeerSessionDirectoryGroup = { ...lan, pairingId: '', label: 'connected.example' };
  const groups = mergeDirectoryGroups([lan, cloud]);
  expect(
    validateTrustedSettlement({
      kind: 'completion',
      callId: 'directory',
      ok: true,
      result: { groups }
    }).ok
  ).toBe(true);
  expect(groups).toStrictEqual([lan]);
});

it('keeps the owner route for creation when the first route only shares individual sessions', () => {
  const shared = group(['read', 'input.submit']);
  const owner = { ...group(['read']), canCreateSession: true };
  const [merged] = mergeDirectoryGroups([shared, owner]);
  expect(merged).toMatchObject({
    pairingId: shared.pairingId,
    canCreateSession: true,
    createPairingId: owner.pairingId,
    sessions: shared.sessions
  });
  expect(mergeDirectoryGroups([shared])[0]?.canCreateSession).toBeUndefined();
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

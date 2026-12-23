import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { validateTrustedSettlement } from '../apps/mobile/src/trusted-abi.js';
import { peerSessionOverviewSchema, type PeerSessionDirectoryGroup } from '@keeco/contracts';
import { PeerSessions } from '@keeco/connections';
import { PeerTrustError } from '@keeco/identity/portable';
import {
  mergeDirectoryGroups,
  mapDirectoryDevices
} from '../packages/connections/src/session-directory.js';

const deviceId = newEntityId(),
  sessionId = newEntityId();
const composer = {
  models: [{ modelId: 'model', modelFeatures: ['chat'] }],
  defaultModelId: 'model',
  projectCreation: true
};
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

it('negotiates scheduled runs with the owner and retains creation on a legacy overview', async () => {
  const pair = {
    id: newEntityId(),
    peerDeviceId: deviceId,
    label: 'Computer',
    state: 'paired',
    acknowledged: true,
    endpoint: 'local'
  };
  const session = {
    id: sessionId,
    title: '日报',
    updatedAt: new Date().toISOString(),
    lifecycle: 'open',
    project: { id: newEntityId(), name: '工作' }
  };
  const run = {
    scheduledTask: true,
    scheduledTaskId: newEntityId(),
    scheduledTaskName: '日报',
    scheduledAt: session.updatedAt
  };
  const ownerId = newEntityId();
  let legacy = false;
  let previous = false;
  const creates: unknown[] = [];
  const client = new PeerSessions(
    {
      trust: {
        session: async () => ({ ownerId }),
        pairs: async () => [pair],
        owned: async () => pair
      },
      async call(
        _pair: unknown,
        path: string,
        input: {
          includeCreate?: boolean;
          includeMetadata?: boolean;
          includeComposer?: boolean;
          cursor?: string;
        }
      ) {
        if (path === '/v1/sessions/owner/create') {
          creates.push(input);
          return { sessionId };
        }
        expect(path).toBe('/v1/sessions/owner/overview');
        if (input.cursor) expect(input.includeComposer).toBeUndefined();
        if (previous && input.includeComposer)
          throw new PeerTrustError('peer_request_invalid', 400);
        if (legacy && input.includeMetadata) throw new PeerTrustError('peer_request_invalid', 400);
        return {
          ...(input.includeComposer ? { composer } : {}),
          ...(input.includeMetadata ? { projects: [session.project] } : {}),
          sessions: [{ ...session, ...(input.includeMetadata ? run : {}), actions: ['read'] }],
          canCreateSession: !!input.includeCreate,
          nextCursor: null
        };
      }
    } as unknown as ConstructorParameters<typeof PeerSessions>[0],
    undefined
  );
  const list = (cursor?: string) =>
    client.local('test', 'sessions-list', { deviceId, cursor }) as Promise<{
      groups: PeerSessionDirectoryGroup[];
    }>;
  expect((await list()).groups[0]).toMatchObject({
    platform: 'desktop',
    canCreateSession: true,
    composer,
    projects: [session.project],
    sessions: [{ ...session, ...run }]
  });
  expect((await list('older')).groups[0]?.composer).toBeUndefined();
  const create = {
    deviceId,
    pairingId: pair.id,
    commandKey: newEntityId(),
    projectId: session.project.id
  };
  await expect(client.local('test', 'sessions-create', create)).resolves.toEqual({ sessionId });
  previous = true;
  const prior = (await list()).groups[0]!;
  expect(prior.composer).toBeUndefined();
  expect(prior.sessions[0]).toMatchObject(run);
  await expect(
    client.local('test', 'sessions-create', { ...create, commandKey: newEntityId() })
  ).rejects.toMatchObject({ code: 'peer_resource_denied' });
  expect(creates).toEqual([{ version: 1, ...create }]);
  legacy = true;
  const old = (await list()).groups[0]!;
  expect(old.projects).toBeUndefined();
  expect(old.canCreateSession).toBe(true);
  expect(old.sessions[0]).toMatchObject(session);
  expect(old.sessions[0]).not.toHaveProperty('scheduledTask');
  expect(peerSessionOverviewSchema.safeParse({ ...session, scheduledTask: true }).success).toBe(
    false
  );
  expect(
    peerSessionOverviewSchema.safeParse({ ...session, ...run, scheduledAt: 'invalid' }).success
  ).toBe(false);
});

it('requires a live owner pairing before reading composer settings or creating in a project', async () => {
  const pairingId = newEntityId();
  const pair = { id: pairingId, useOwnerSessions: false, acknowledged: true };
  const input = {
    version: 1,
    pairingId,
    deviceId,
    projectId: newEntityId(),
    commandKey: newEntityId()
  };
  const creates: unknown[] = [];
  const owner = new PeerSessions(
    {
      trust: { proof: async () => pair }
    } as unknown as ConstructorParameters<typeof PeerSessions>[0],
    {
      account: {
        actions: async () => ['read'],
        list: async (_cursor, _context, _create, _metadata, includeComposer) => ({
          sessions: [],
          nextCursor: null,
          ...(includeComposer ? { composer } : {})
        }),
        async create(_pair, commandKey, projectId) {
          creates.push({ commandKey, projectId });
          return { sessionId };
        }
      },
      validate: async () => {},
      request: async () => {
        throw new Error('unexpected request');
      }
    }
  );
  const remote = (path: string, body: object) =>
    owner.remote(
      deviceId,
      {} as Parameters<PeerSessions['remote']>[1],
      '/v1/sessions/owner/' + path,
      body,
      null
    );
  const overview = { version: 1, pairingId, includeComposer: true };
  expect(await remote('overview', overview)).toBeNull();
  await expect(remote('create', input)).rejects.toMatchObject({ code: 'peer_not_authorized' });
  pair.useOwnerSessions = true;
  expect(await remote('overview', overview)).toMatchObject({ composer });
  expect(await remote('directory', overview)).not.toHaveProperty('composer');
  expect(await remote('overview', { ...overview, cursor: 'older' })).not.toHaveProperty('composer');
  await expect(remote('create', { ...input, projectId: '' })).rejects.toMatchObject({
    code: 'peer_request_invalid'
  });
  expect(await remote('create', input)).toEqual({ sessionId });
  expect(creates).toEqual([{ commandKey: input.commandKey, projectId: input.projectId }]);
});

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
    platform: 'desktop',
    pairingId: newEntityId(),
    label: '工作电脑',
    state: 'checking',
    sessions: []
  };
  const cloud: PeerSessionDirectoryGroup = {
    ...lan,
    platform: 'web',
    pairingId: '',
    label: 'connected.example'
  };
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
  const owner = { ...group(['read']), canCreateSession: true, composer };
  const [merged] = mergeDirectoryGroups([shared, owner]);
  expect(merged).toMatchObject({
    pairingId: shared.pairingId,
    canCreateSession: true,
    createPairingId: owner.pairingId,
    composer,
    sessions: shared.sessions
  });
  expect(mergeDirectoryGroups([shared])[0]?.canCreateSession).toBeUndefined();
  const other = { ...group(['read']), composer: { models: [{ modelId: 'other' }] } };
  expect(mergeDirectoryGroups([owner, other])[0]?.composer).toEqual(composer);
  expect(mergeDirectoryGroups([other, owner])[0]?.composer).toEqual(composer);
  expect(
    mergeDirectoryGroups([other, { ...owner, composer: undefined }])[0]?.composer
  ).toBeUndefined();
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

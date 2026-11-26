import { documentDigest } from '@keeco/document';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFailed } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import type { PeerConnectionsStatus, PeerGrantView } from '@keeco/contracts';
import { startPersonalLocal, type PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
let root: string;
const all: { close(): Promise<void> }[] = [];
async function host(label: string) {
  const directory = join(root, label);
  await mkdir(join(directory, 'project', 'shared'), { recursive: true });
  const key = randomBytes(32);
  let runtime: PersonalLocalRuntime;
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_peer_tasks_' + label
    },
    personal: { dataRoot: join(directory, 'data') },
    artifacts: { directory: join(directory, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    hostKey: {
      id: label,
      state: async () => 'available' as const,
      current: async () => ({ keyId: label, key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => join(directory, 'project')
    },
    peerNetwork: {
      addresses: () => [
        {
          interfaceName: 'isolated-loopback',
          address: '127.0.0.1',
          family: 'IPv4' as const,
          cidr: '127.0.0.1/8',
          internal: false,
          discoveryAvailable: true
        }
      ]
    },
    peerAdvertisement: { start: async () => ({ close: async () => {} }) }
  };
  runtime = await startPersonalLocal(config, options);
  const boot = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-peer-tasks'
  });
  const token = boot.token,
    accountId = boot.owner.ownerId;
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_peer_tasks_${label}=${token}`
  };
  const post = (url: string, payload: object = {}) =>
    runtime.app.inject({ method: 'POST', url, payload, headers });
  const command = async <T>(action: string, payload: object = {}): Promise<T> => {
    const r = await post('/api/v1/connectors/devices/lan/' + action, payload);
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  };
  await command('configure', {
    label,
    interfaceName: 'isolated-loopback',
    address: '127.0.0.1',
    port: 0,
    enabled: true
  });
  const chosen = await post('/api/v1/projects/local-folder/choose');
  expect(chosen.statusCode, chosen.body).toBe(200);
  const created = await post('/api/v1/projects/local-folder/create', {
    name: label,
    selectionToken: chosen.json().selection.token,
    commandKey: 'project'
  });
  expect(created.statusCode, created.body).toBe(200);
  const h = {
    directory,
    accountId,
    headers,
    token,
    projectId: created.json().project.id as string,
    command,
    post,
    get runtime() {
      return runtime;
    },
    get service() {
      return runtime.runtime.context.peerConnections.service;
    },
    status: () => command<PeerConnectionsStatus>('status'),
    async restart() {
      await runtime.close();
      runtime = await startPersonalLocal(config, options);
    },
    async close() {
      await runtime.close();
    }
  };
  all.push(h);
  return h;
}

afterAll(async () => {
  for (const item of all.reverse()) await item.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('syncs selected original session projections through TLS, resumes acknowledgements and refuses revoked access', async () => {
  let phase = 'starting reader';
  onTestFailed(() => {
    console.error(`Peer sync failed during: ${phase}`);
  });
  root = await mkdtemp(join(tmpdir(), 'keeco-peer-sync-'));
  const a = await host('reader');
  phase = 'starting owner';
  const b = await host('owner');
  phase = 'pairing and initial sync';
  const invitation = await b.command<{ code: string }>('invite');
  const { pairingId } = await a.command<{ pairingId: string }>('join', { code: invitation.code });
  await b.command('decide', { pairingId, approve: true });
  await a.command('sync', { pairingId });
  const pair = await a.service.trust.owned(a.token, pairingId);
  const owner = await b.runtime.owners.current();
  if (!owner) throw new Error('Isolated local owner unavailable');
  const store = b.runtime.runtime.context.personalLocalSessions.store;
  const create = (title: string) =>
    store.createSession({
      sessionId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: b.projectId,
      ownerType: 'human',
      ownerId: owner.userId,
      title,
      now: new Date()
    });
  const selected = await create('selected'),
    hidden = await create('not-selected');
  const grant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.sync',
    sync: {
      resourceKind: 'session',
      resourceIds: [selected.id],
      allowImport: false,
      retentionSeconds: 3600
    },
    purpose: 'isolated sync',
    ttlSeconds: 3600
  });
  const input = { pairingId, grantId: grant.id };
  const execute = (action: 'grants' | 'pull' | 'read') =>
    a.runtime.runtime.context.peerSync.service.execute(a.accountId, action, input, async () => {});
  const call = a.service.call.bind(a.service);
  let dropped = false;
  a.service.call = async (...args: Parameters<typeof call>) => {
    const result = await call(...args);
    if (args[1] === '/v1/sync/ack' && !dropped) {
      dropped = true;
      throw new Error('isolated lost ack');
    }
    return result;
  };
  await expect(execute('pull')).rejects.toThrow('isolated lost ack');
  phase = 'restarting reader after lost acknowledgement';
  await a.restart();
  phase = 'resuming and checking projection authority';
  await execute('pull');
  const first = (await execute('read')) as {
    items: { id: string; title: string }[];
    availability: string;
  };
  expect(first.availability).toBe('metadata');
  expect(first.items.map((i) => i.id)).toEqual([selected.id]);
  expect(first.items.some((i) => i.id === hidden.id)).toBe(false);
  expect(a.accountId).not.toBe(b.accountId);
  expect(
    (
      await a.runtime.runtime.context.sqliteDatabase.query('SELECT id FROM sessions WHERE id=?', [
        selected.id
      ])
    ).rows
  ).toEqual([]);
  await store.renameSession(
    { tenantId: selected.tenantId },
    selected.id,
    'changed',
    selected.revision,
    new Date()
  );
  await execute('pull');
  expect(((await execute('read')) as typeof first).items[0]?.title).toBe('changed');
  await b.command('revoke-grant', { pairingId, grantId: grant.id });
  await expect(execute('read')).rejects.toThrow('peer_grant_unavailable');
  const sourceActor = { tenantId: owner.tenantId, userId: owner.userId };
  const documentId = newEntityId();
  const content = Buffer.from('bounded document content\n'.repeat(14000));
  await b.runtime.runtime.context.document.store.commitBatch(sourceActor, documentId, {
    expectedVersion: 0,
    revision: {
      id: documentId,
      version: 1,
      content,
      digest: documentDigest(content),
      format: 'text',
      sourceName: 'selected.txt'
    },
    proposals: [],
    receipt: { key: 'isolated-create', digest: documentDigest(content), response: { documentId } }
  });
  const docGrant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.sync',
    sync: {
      resourceKind: 'document',
      resourceIds: [documentId],
      includeContent: true,
      allowImport: true,
      retentionSeconds: 3600
    },
    purpose: 'isolated document',
    ttlSeconds: 3600
  });
  const docInput = { pairingId, grantId: docGrant.id };
  const docExecute = (action: 'pull' | 'content' | 'import') =>
    a.runtime.runtime.context.peerSync.service.execute(
      a.accountId,
      action,
      action === 'pull' ? docInput : { ...docInput, resourceId: documentId },
      async () => {}
    );
  await docExecute('pull');
  const originalCall = a.service.call.bind(a.service);
  let chunks = 0;
  a.service.call = async (...args: Parameters<typeof originalCall>) => {
    if (args[1] === '/v1/sync/content/chunk' && ++chunks === 2)
      throw new Error('isolated content disconnect');
    return originalCall(...args);
  };
  await expect(docExecute('content')).rejects.toThrow('isolated content disconnect');
  phase = 'restarting reader after lost acknowledgement';
  await a.restart();
  phase = 'resuming and checking projection authority';
  const received = (await docExecute('content')) as {
    availability: string;
    material: { attachmentId: string };
  };
  expect(received.availability).toBe('content');
  const imported = (await docExecute('import')) as { resourceId: string };
  expect(imported.resourceId).not.toBe(documentId);
  expect(await docExecute('import')).toEqual(
    expect.objectContaining({ resourceId: imported.resourceId })
  );
  const readerOwner = await a.runtime.owners.current();
  if (!readerOwner) throw new Error('Isolated reader owner unavailable');
  const copied = await a.runtime.runtime.context.document.store.readDocument(
    { tenantId: readerOwner.tenantId, userId: readerOwner.userId },
    imported.resourceId,
    0
  );
  expect(Buffer.from(copied.content).equals(content)).toBe(true);
  await b.command('revoke-grant', { pairingId, grantId: docGrant.id });
  await expect(docExecute('content')).rejects.toThrow('peer_grant_unavailable');
  expect(
    (
      await a.runtime.runtime.context.document.store.readDocument(
        { tenantId: readerOwner.tenantId, userId: readerOwner.userId },
        imported.resourceId,
        0
      )
    ).digest
  ).toBe(documentDigest(content));
  await b.restart();
  const savedMemory = await b.post('/api/v1/memory/document', {
    commandId: 'isolated-memory',
    expectedRevision: 0,
    scope: { kind: 'personal', id: b.accountId },
    memory: { text: 'private selected memory body' },
    enabled: true,
    private: true
  });
  expect(savedMemory.statusCode, savedMemory.body).toBe(200);
  const memoryId = savedMemory.json().id as string;
  const memoryGrant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.sync',
    sync: {
      resourceKind: 'memory',
      resourceIds: [memoryId],
      allowImport: false,
      retentionSeconds: 3600
    },
    purpose: 'isolated memory metadata',
    ttlSeconds: 3600
  });
  const memoryInput = { pairingId, grantId: memoryGrant.id };
  const memoryExecute = (action: 'pull' | 'read' | 'content') =>
    a.runtime.runtime.context.peerSync.service.execute(
      a.accountId,
      action,
      action === 'content' ? { ...memoryInput, resourceId: memoryId } : memoryInput,
      async () => {}
    );
  await memoryExecute('pull');
  expect(JSON.stringify(await memoryExecute('read'))).toContain(memoryId);
  expect(JSON.stringify(await memoryExecute('read'))).not.toContain('private selected memory body');
  await expect(memoryExecute('content')).rejects.toThrow('peer_content_not_authorized');
  const memoryContentGrant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.sync',
    sync: {
      resourceKind: 'memory',
      resourceIds: [memoryId],
      includeContent: true,
      allowImport: true,
      retentionSeconds: 3600
    },
    purpose: 'isolated memory content',
    ttlSeconds: 3600
  });
  const memoryContentInput = { pairingId, grantId: memoryContentGrant.id };
  const memoryContent = (action: 'pull' | 'content' | 'import') =>
    a.runtime.runtime.context.peerSync.service.execute(
      a.accountId,
      action,
      action === 'pull' ? memoryContentInput : { ...memoryContentInput, resourceId: memoryId },
      async () => {}
    );
  await memoryContent('pull');
  const memoryCopy = (await memoryContent('import')) as { resourceId: string; enabled: boolean };
  expect(memoryCopy.resourceId).not.toBe(memoryId);
  expect(memoryCopy.enabled).toBe(false);
  expect(await memoryContent('import')).toEqual(memoryCopy);
  const readMemory = () =>
    a.runtime.app.inject({
      method: 'GET',
      url: `/api/v1/memory/document?kind=personal&id=${a.accountId}`,
      headers: a.headers
    });
  const copiedMemory = await readMemory();
  expect(copiedMemory.statusCode, copiedMemory.body).toBe(200);
  expect(copiedMemory.json()).toMatchObject({
    memory: { text: 'private selected memory body' },
    enabled: false,
    private: true,
    revision: 1
  });
  await b.command('revoke-grant', { pairingId, grantId: memoryContentGrant.id });
  await expect(memoryContent('content')).rejects.toThrow('peer_grant_unavailable');
  expect((await readMemory()).json().memory.text).toBe('private selected memory body');
  const forgotten = await b.post('/api/v1/memory/records/forget', {
    commandId: 'isolated-forget',
    id: memoryId,
    scope: { kind: 'personal', id: b.accountId },
    expectedRevision: 1
  });
  expect(forgotten.statusCode, forgotten.body).toBe(200);
  await memoryExecute('pull');
  expect(((await memoryExecute('read')) as { items: unknown[] }).items).toEqual([]);
  expect(
    (await b.runtime.runtime.context.sqliteDatabase.query('SELECT count(*) AS n FROM agent_runs'))
      .rows[0]?.n ?? 0
  ).toBe(0);
  phase = 'complete';
  // Two fresh hosts plus a real restart each load the shipped plugin graph.
}, 180_000);

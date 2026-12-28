import { invokeNativePeerTool } from './helpers/native-peer-tool.js';
import { documentDigest } from '@keeco/document';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { PeerGrantView } from '@keeco/contracts';
import { createIsolatedPeerHost } from './helpers/peer-host.js';
let root: string;
const all: { close(): Promise<void> }[] = [];
async function host(label: string) {
  const h = await createIsolatedPeerHost(root, label);
  all.push(h);
  return h;
}

afterAll(async () => {
  for (const item of all.reverse()) await item.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('migrates document authority over real pinned TLS, resumes a lost seal response and retains independent local owners', async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-peer-handoff-native-'));
  const a = await host('target'),
    b = await host('source');
  const invitation = await b.command<{ code: string }>('invite');
  const { pairingId } = await a.command<{ pairingId: string }>('join', { code: invitation.code });
  await b.command('decide', { pairingId, approve: true });
  await a.command('sync', { pairingId });
  const pair = await a.service.trust.owned(a.token, pairingId);
  const source = b.owner,
    target = a.owner,
    documentId = newEntityId(),
    content = Buffer.from('document migration history\n'.repeat(14000));
  await b.runtime.runtime.context.document.store.commitBatch(source, documentId, {
    expectedVersion: 0,
    revision: {
      id: documentId,
      version: 1,
      content,
      digest: documentDigest(content),
      format: 'text',
      sourceName: 'handoff.txt'
    },
    proposals: [],
    receipt: { key: 'create-document', digest: documentDigest(content), response: { documentId } }
  });
  let grant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.handoff',
    handoff: { resourceKind: 'document', resourceIds: [documentId] },
    purpose: 'isolated document migration',
    ttlSeconds: 3600
  });
  const input = { pairingId, grantId: grant.id, resourceId: documentId };
  const execute = (action: 'receive' | 'status' | 'abort') =>
    a.runtime.runtime.context.peerHandoff.service.execute(
      a.owner.ownerId,
      action,
      input,
      async () => {}
    );
  const call = a.service.call.bind(a.service);
  let lost = false;
  a.service.call = async (...args: Parameters<typeof call>) => {
    const result = await call(...args);
    if (args[1] === '/v1/handoff/seal' && !lost) {
      lost = true;
      throw new Error('isolated lost seal response');
    }
    return result;
  };
  await expect(execute('receive')).rejects.toThrow('isolated lost seal response');
  expect(lost).toBe(true);
  expect(((await execute('status')) as { record: { phase: string } }).record.phase).toBe(
    'target-prepared'
  );
  await expect(
    a.runtime.runtime.context.document.store.readDocument(target, documentId, 0)
  ).rejects.toThrow('此处的资源授权未生效。');
  await b.command('revoke-grant', { pairingId, grantId: grant.id });
  await expect(execute('receive')).rejects.toThrow('peer_grant_unavailable');
  grant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.handoff',
    handoff: { resourceKind: 'document', resourceIds: [documentId] },
    purpose: 'isolated document migration recovery',
    ttlSeconds: 3600
  });
  input.grantId = grant.id;
  await a.restart();
  await b.restart();
  const completed = (await invokeNativePeerTool(a, 'device.handoff.receive', input)) as {
    transferId: string;
    phase: string;
    epoch: number;
  };
  expect(completed.phase).toBe('completed');
  expect(completed.epoch).toBe(1);
  expect(await execute('receive')).toEqual(completed);
  const received = await a.runtime.runtime.context.document.store.readDocument(
    target,
    documentId,
    0
  );
  expect(Buffer.from(received.content).equals(content)).toBe(true);
  expect(
    await a.runtime.runtime.context.document.store.readReceipt(
      target,
      documentId,
      'create-document'
    )
  ).toMatchObject({ response: { documentId } });
  await expect(
    b.runtime.runtime.context.document.store.commitBatch(source, documentId, {
      expectedVersion: 1,
      revision: null,
      proposals: [],
      receipt: { key: 'stale-write', digest: documentDigest(content), response: {} }
    })
  ).rejects.toThrow('资源授权已冻结或封存。');
  await b.command('revoke-grant', { pairingId, grantId: grant.id });
  await expect(execute('receive')).rejects.toThrow('peer_grant_unavailable');
  const updated = Buffer.from('target continues version history');
  await a.runtime.runtime.context.document.store.commitBatch(target, documentId, {
    expectedVersion: 1,
    revision: {
      id: documentId,
      version: 2,
      content: updated,
      digest: documentDigest(updated),
      format: 'text',
      sourceName: 'handoff.txt'
    },
    proposals: [],
    receipt: { key: 'target-write', digest: documentDigest(updated), response: { version: 2 } }
  });
  expect(
    (await a.runtime.runtime.context.document.store.readDocument(target, documentId, 0)).version
  ).toBe(2);
  expect(a.owner.ownerId).not.toBe(b.owner.ownerId);
  expect(
    (await a.runtime.runtime.context.sqliteDatabase.query('SELECT count(*) AS n FROM agent_runs'))
      .rows[0]?.n ?? 0
  ).toBe(1);
  expect(
    (await b.runtime.runtime.context.sqliteDatabase.query('SELECT count(*) AS n FROM agent_runs'))
      .rows[0]?.n ?? 0
  ).toBe(0);

  const upload = await b.runtime.app.inject({
    method: 'POST',
    url: '/api/v1/artifacts',
    headers: {
      ...b.headers,
      'content-type': 'application/octet-stream',
      'x-artifact-name': 'original-id.txt',
      'x-artifact-media-type': 'text/plain'
    },
    payload: Buffer.from('original artifact identity')
  });
  expect(upload.statusCode, upload.body).toBe(201);
  const artifactId = upload.json().artifactId as string;
  const memory = await b.post('/api/v1/memory/records', {
    commandId: 'handoff-memory',
    scope: { kind: 'personal', id: b.owner.ownerId },
    title: 'Private memory',
    body: 'Authorized memory history',
    private: true,
    enabled: false
  });
  expect(memory.statusCode, memory.body).toBe(200);
  const memoryId = memory.json().id as string;
  const sessionId = newEntityId();
  await b.runtime.runtime.context.personalLocalSessions.store.createSession({
    sessionId,
    tenantId: source.tenantId,
    workspaceId: newEntityId(),
    ownerType: 'human',
    ownerId: source.userId,
    title: 'Original session identity',
    now: new Date()
  });
  for (const [kind, id] of [
    ['artifact', artifactId],
    ['memory', memoryId],
    ['session', sessionId]
  ] as const) {
    const resourceGrant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'resource.handoff',
      handoff: { resourceKind: kind, resourceIds: [id] },
      purpose: 'isolated original identity migration',
      ttlSeconds: 3600
    });
    const result = await invokeNativePeerTool(a, 'device.handoff.receive', {
      pairingId,
      grantId: resourceGrant.id,
      resourceId: id
    });
    expect(result).toMatchObject({ resourceId: id, phase: 'completed' });
  }
  const receivedArtifact = await a.runtime.app.inject({
    method: 'GET',
    url: `/api/v1/artifacts/${artifactId}/content`,
    headers: a.headers
  });
  expect(receivedArtifact.statusCode, receivedArtifact.body).toBe(200);
  expect(receivedArtifact.body).toBe('original artifact identity');
  const receivedMemory = await a.runtime.app.inject({
    method: 'GET',
    url: `/api/v1/memory/records?kind=personal&id=${a.owner.ownerId}`,
    headers: a.headers
  });
  expect(receivedMemory.statusCode, receivedMemory.body).toBe(200);
  expect(receivedMemory.json().records[0]).toMatchObject({
    id: memoryId,
    scope: { kind: 'personal', id: a.owner.ownerId },
    body: 'Authorized memory history'
  });
  expect(
    await a.runtime.runtime.context.personalLocalSessions.store.getSession(target, sessionId)
  ).toMatchObject({ id: sessionId, ownerId: target.userId, mainRunId: null });
  const collisionId = newEntityId();
  for (const [host, actor] of [
    [a, target],
    [b, source]
  ] as const)
    await host.runtime.runtime.context.personalLocalSessions.store.createSession({
      sessionId: collisionId,
      tenantId: actor.tenantId,
      workspaceId: newEntityId(),
      ownerType: 'human',
      ownerId: actor.userId,
      title: 'Collision fixture',
      now: new Date()
    });
  const collisionGrant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'resource.handoff',
    handoff: { resourceKind: 'session', resourceIds: [collisionId] },
    purpose: 'isolated conflict recovery',
    ttlSeconds: 3600
  });
  const collision = { pairingId, grantId: collisionGrant.id, resourceId: collisionId };
  const handoff = a.runtime.runtime.context.peerHandoff.service;
  await expect(
    handoff.execute(a.owner.ownerId, 'receive', collision, async () => {})
  ).rejects.toThrow('identity_conflict');
  expect(await handoff.execute(a.owner.ownerId, 'status', collision, async () => {})).toMatchObject(
    {
      record: { resourceId: collisionId, phase: 'snapshot-ready' }
    }
  );
  expect(await handoff.execute(a.owner.ownerId, 'abort', collision, async () => {})).toMatchObject({
    record: { phase: 'aborted' }
  });
  await b.runtime.runtime.context.sqliteDatabase.query('UPDATE sessions SET title=? WHERE id=?', [
    'Source writable again',
    collisionId
  ]);
  await b.restart();
  const forbiddenMemory = await b.post('/api/v1/memory/records', {
    commandId: 'forbidden-after-restart',
    scope: { kind: 'personal', id: b.owner.ownerId },
    title: 'No',
    body: 'No',
    private: true,
    enabled: false
  });
  expect(forbiddenMemory.statusCode).toBeGreaterThanOrEqual(400);
  await expect(
    b.runtime.runtime.context.sqliteDatabase.query('UPDATE sessions SET title=? WHERE id=?', [
      'No',
      sessionId
    ])
  ).rejects.toThrow('frozen_or_sealed');
}, 300_000);

import { createServer } from 'node:http';
import { configSchema } from '@keeco/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { PeerTrustError } from '@keeco/identity/portable';
import {
  PeerSessionResponseSchema,
  readPeerSessionFragments,
  readPeerSessionResource,
  sessionProjectFileReference,
  type PeerGrantView,
  type PeerSessionDirectoryGroup
} from '@keeco/contracts';
import { nodePeerPlatform, PeerConnectionsCore, PeerSessions } from '@keeco/connections';
import { projectExternalActivity } from '@keeco/plugins/external-agents';
import { insertLedgerRun } from './helpers/session-ledger-run.js';
import { checkPeerSessionFile } from './helpers/peer-session-file.js';
import { createIsolatedPeerHost } from './helpers/peer-host.js';

type IsolatedPeerHost = Awaited<ReturnType<typeof createIsolatedPeerHost>>;

/**
 * The owner's session loop revokes a bare ledger row (no session authority)
 * on its next pass; hold it while the directory reads such a fixture.
 */
async function withSessionLoopHeld<T>(host: IsolatedPeerHost, read: () => Promise<T>) {
  const loop = host.sessionLoopForTesting;
  if (!loop) throw new Error('Missing personal-local session loop');
  await loop.pause();
  try {
    return await read();
  } finally {
    // Both calls are synchronous; resume reopens kicks before start rearms interval ticks.
    loop.resume();
    loop.start();
  }
}

async function withIsolatedModel(
  host: IsolatedPeerHost,
  run: (calls: () => number) => Promise<void>
) {
  let modelCalls = 0;
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: 'Remote history' }, finish_reason: 'stop' }
          ]
        })
      );
      return;
    }
    modelCalls++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Remote answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    );
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  try {
    const provider = await host.post('/api/v1/model-providers?scope=own', {
      providerKey: 'remote-session-fixture',
      name: 'Isolated model',
      baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
      apiKey: 'isolated'
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const catalog = await host.post('/api/v1/models?scope=own', {
      providerId: provider.json().data.id,
      modelId: 'remote-session-fixture',
      name: 'Isolated model',
      upstreamModelId: 'fixture',
      protocol: 'openai.chat'
    });
    expect(catalog.statusCode, catalog.body).toBe(201);
    expect(
      (await host.post('/api/self/v1/models/default', { defaultModelId: catalog.json().data.id }))
        .statusCode
    ).toBe(200);
    await run(() => modelCalls);
  } finally {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  }
}

it('allows a client-only paired device to use the desktop owner identity after one confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-owner-peer-'));
  const hosts: Awaited<ReturnType<typeof createIsolatedPeerHost>>[] = [];
  let client: PeerConnectionsCore | undefined;
  try {
    const reader = await createIsolatedPeerHost(root, 'reader');
    hosts.push(reader);
    const owner = await createIsolatedPeerHost(root, 'owner');
    hosts.push(owner);
    await reader.service.close();
    const listen = vi.fn(nodePeerPlatform.listen);
    let basicDirectory = false;
    const limits: number[] = [];
    let legacySessionHellos = 0;
    client = new PeerConnectionsCore(
      {
        ...nodePeerPlatform,
        listen,
        async request(input) {
          if (basicDirectory && input.path === '/v1/sessions/owner/overview')
            throw new PeerTrustError('peer_operation_unavailable', 404);
          if (
            basicDirectory &&
            input.path === '/v1/sessions/request' &&
            (input.body as { query?: { conversation?: string } }).query?.conversation === '1'
          )
            throw new PeerTrustError('peer_request_invalid', 400);
          if (input.path === '/v1/sessions/request' && input.responseLimit)
            limits.push(input.responseLimit);
          const response = await nodePeerPlatform.request(input);
          if (input.path === '/v1/hello' && basicDirectory) {
            if (
              (input.body as { capabilities?: string[] }).capabilities?.includes('session.access')
            )
              legacySessionHellos++;
            const hello = response as { limits: { sessionResponseBytes?: number } };
            delete hello.limits.sessionResponseBytes;
          }
          return response;
        }
      },
      reader.service.trust,
      reader.runtime.runtime.context.hostNetwork,
      undefined,
      undefined,
      { clientOnly: true }
    );
    client.attachSessions(new PeerSessions(client, undefined));
    await client.restore();
    const local = client;
    const command = (action: string, input: unknown = {}) =>
      local.command(reader.token, action, input);
    const invitation = await owner.command<{ code: string }>('invite');
    await command('prepare', { code: invitation.code });
    expect(await command('status')).toMatchObject({ clientOnly: true, listener: 'off' });
    await expect(command('invite')).rejects.toMatchObject({ code: 'peer_listener_required' });
    const { pairingId } = (await command('join', { code: invitation.code })) as {
      pairingId: string;
    };
    await owner.command('decide', { pairingId, approve: true, useOwnerSessions: true });
    await command('sync', { pairingId });
    expect(listen).not.toHaveBeenCalled();
    expect((await owner.status()).pairs).toEqual([
      expect.objectContaining({ id: pairingId, endpoint: null, useOwnerSessions: true })
    ]);
    const pair = await local.trust.owned(reader.token, pairingId);
    const actor = await owner.runtime.owners.current();
    if (!actor) throw new Error('Missing desktop owner');
    const store = owner.runtime.runtime.context.personalLocalSessions.store;
    const create = (title: string, ownerId: string) =>
      store.createSession({
        sessionId: newEntityId(),
        tenantId: actor.tenantId,
        workspaceId: configSchema.parse({}).runtime.workspaceId,
        ownerType: 'human',
        ownerId,
        title,
        now: new Date()
      });
    const session = await create('Desktop history', actor.userId);
    const viewer = await create('Shared with me', newEntityId());
    const privateSession = await create('Other user history', newEntityId());
    await store.addMembership({
      sessionId: viewer.id,
      tenantId: actor.tenantId,
      principalType: 'human',
      principalId: actor.userId,
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    const db = owner.runtime.runtime.context.sqliteDatabase;
    const assigned = await owner.post(`/api/v1/sessions/${session.id}/project`, {
      projectId: owner.projectId,
      expectedRevision: session.revision
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    const runId = newEntityId();
    await withSessionLoopHeld(owner, async () => {
      await insertLedgerRun(db, viewer.id, runId);
      await db.query(
        "UPDATE agent_runs SET session_id=?,run_role='root',status='pending' WHERE id=?",
        [viewer.id, runId]
      );
      const directory = (await command('sessions-list')) as {
        groups: PeerSessionDirectoryGroup[];
      };
      expect(directory.groups[0]?.sessions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: session.id,
            grantId: pairingId,
            project: { id: owner.projectId, name: 'owner' },
            actions: expect.arrayContaining(['input.submit'])
          }),
          expect.objectContaining({
            id: viewer.id,
            grantId: pairingId,
            actions: ['read'],
            liveRun: { status: 'queued' }
          })
        ])
      );
      expect(directory.groups[0]?.sessions).toHaveLength(2);
      expect(directory.groups[0]?.canCreateSession).toBe(true);
    });
    const refresh = async (id: string) =>
      (
        (await command('sessions-list')) as { groups: PeerSessionDirectoryGroup[] }
      ).groups[0]?.sessions.find((s) => s.id === id);
    await db.query("UPDATE agent_runs SET status='running' WHERE id=?", [runId]);
    expect((await refresh(viewer.id))?.liveRun).toEqual({ status: 'running' });
    await db.query("UPDATE agent_runs SET status='succeeded' WHERE id=?", [runId]);
    expect((await refresh(viewer.id))?.liveRun).toBeUndefined();
    const eventId = newEntityId();
    await store.appendEvents(actor, session.id, [
      {
        eventId,
        itemId: newEntityId(),
        type: 'question.asked',
        source: { kind: 'session', id: session.id, eventId },
        actor: { type: 'human', id: actor.userId },
        payload: { question: 'Continue?', blocking: 'run', stopEpoch: session.stopEpoch },
        occurredAt: new Date()
      }
    ]);
    expect((await refresh(session.id))?.liveRun).toEqual({ status: 'waiting' });
    const legacy = (await local.call(pair, '/v1/sessions/owner/directory', {
      version: 1,
      pairingId
    })) as { sessions: PeerSessionDirectoryGroup['sessions'] };
    expect(legacy).not.toHaveProperty('canCreateSession');
    expect(legacy.sessions.find((s) => s.id === session.id)).not.toHaveProperty('project');
    expect(legacy.sessions.find((s) => s.id === session.id)).not.toHaveProperty('liveRun');
    await expect(command('resource-grants', { pairingId })).resolves.toEqual({
      grants: [],
      ownerSessions: true
    });
    expect(await owner.command('sessions-list')).toEqual({ groups: [] });
    expect((await owner.status()).pairs[0]?.grants).toEqual([]);
    const request = (path: string, sessionId = session.id, body?: object) =>
      command('sessions-request', {
        version: 1,
        pairingId,
        grantId: pairingId,
        targetDeviceId: pair.peerDeviceId,
        sessionId,
        path,
        method: body ? 'POST' : 'GET',
        query: {},
        ...(body ? { body } : {})
      });
    basicDirectory = true;
    const previousDirectory = (await command('sessions-list')) as {
      groups: PeerSessionDirectoryGroup[];
    };
    expect(previousDirectory.groups[0]?.canCreateSession).toBeUndefined();
    expect(previousDirectory.groups[0]?.sessions).toContainEqual(
      expect.objectContaining({ id: session.id })
    );
    const opened = await Promise.all(
      Array.from({ length: 4 }, () => request(`/api/v1/sessions/${session.id}`))
    );
    for (const response of opened)
      expect(response).toMatchObject({ status: 200, body: { role: 'owner' } });
    expect(legacySessionHellos).toBe(1);
    expect(limits.at(-1)).toBe(65536);
    await expect(
      request(`/api/v1/sessions/${privateSession.id}`, privateSession.id)
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      request('/api/v1/session-drafts', viewer.id, { sessionId: viewer.id })
    ).rejects.toMatchObject({ statusCode: 403 });
    const draft = (await request('/api/v1/session-drafts', session.id, {
      sessionId: session.id
    })) as {
      status: number;
      body: { submissionToken: string };
    };
    expect(draft.status).toBe(201);
    const input = {
      submissionToken: draft.body.submissionToken,
      sessionId: session.id,
      kind: 'context',
      text: 'Context from my phone'
    };
    expect(await request('/api/v1/session-inputs', session.id, input)).toMatchObject({
      status: 200,
      body: { status: 'accepted', sessionId: session.id }
    });
    const row = (
      await db.query('SELECT actor_id, authority_ceiling FROM session_inputs WHERE session_id=?', [
        session.id
      ])
    ).rows[0]!;
    expect(row.actor_id).toBe(actor.userId);
    const evidence = JSON.parse(String(row.authority_ceiling)).peerAccess;
    expect(await owner.service.authorization.permitsSession(evidence)).toBe(true);
    const localDraft = await owner.post('/api/v1/session-drafts', {});
    expect(localDraft.statusCode, localDraft.body).toBe(201);
    const locallySent = await owner.post('/api/v1/session-inputs', {
      ...input,
      submissionToken: localDraft.json().submissionToken,
      text: 'Desktop comment'
    });
    expect(locallySent.json()).toMatchObject({ status: 'accepted' });
    const expectedSources = [
      expect.objectContaining({
        payload: expect.objectContaining({
          text: input.text,
          senderDevice: { id: evidence.deviceId, label: 'reader' }
        })
      }),
      expect.objectContaining({
        payload: expect.objectContaining({
          text: 'Desktop comment',
          senderDevice: { id: actor.deviceId, label: actor.deviceName }
        })
      })
    ];
    const readItems = () =>
      command('sessions-request', {
        version: 1,
        pairingId,
        grantId: pairingId,
        targetDeviceId: pair.peerDeviceId,
        sessionId: session.id,
        path: `/api/v1/sessions/${session.id}/items`,
        method: 'GET',
        query: { conversation: '1' }
      });
    expect(await readItems()).toMatchObject({
      body: { items: expect.arrayContaining(expectedSources) }
    });
    const messages = await db.query(
      "SELECT payload FROM session_events WHERE session_id=? AND type='input.accepted' ORDER BY seq",
      [session.id]
    );
    expect(messages.rows.map((row) => JSON.parse(String(row.payload)).senderDevice?.id)).toEqual([
      evidence.deviceId,
      actor.deviceId
    ]);
    await db.query(
      "UPDATE session_events SET payload=json_remove(payload,'$.senderDevice') WHERE session_id=? AND type='input.accepted'",
      [session.id]
    );
    await db.query(
      "UPDATE session_items SET payload=json_remove(payload,'$.senderDevice') WHERE session_id=? AND kind='user_message'",
      [session.id]
    );
    expect(await readItems()).toMatchObject({
      body: { items: expect.arrayContaining(expectedSources) }
    });
    const longText = Array.from({ length: 6000 }, (_, n) => `第${n}段，核对历史记录。\n`).join('');
    expect(Buffer.byteLength(longText)).toBeGreaterThan(192 * 1024);
    const archived = await create('Long desktop history', actor.userId);
    const longMessageId = newEntityId();
    await projectExternalActivity(store, actor, {
      id: longMessageId,
      sessionId: archived.id,
      provider: 'codex',
      externalCallId: null,
      revision: 1,
      createdAt: new Date().toISOString(),
      value: {
        threadId: 'thread',
        turnId: 'turn',
        itemRef: 'long-answer',
        kind: 'message',
        status: 'succeeded',
        phase: 'final_answer',
        text: longText
      }
    });
    const fragmentStart = limits.length;
    const restored = await readPeerSessionFragments(async (readFragment) => {
      const part = PeerSessionResponseSchema.parse(
        await command('sessions-request', {
          version: 1,
          pairingId,
          grantId: pairingId,
          targetDeviceId: pair.peerDeviceId,
          sessionId: archived.id,
          path: `/api/v1/sessions/${archived.id}/items`,
          method: 'GET',
          query: { before: String(Number.MAX_SAFE_INTEGER), limit: '1' },
          readFragment
        })
      );
      expect(part.status, part.status === 206 ? undefined : JSON.stringify(part.body)).toBe(206);
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(65536);
      return part;
    });
    const fragmentLimits = limits.slice(fragmentStart);
    expect(fragmentLimits.length).toBeGreaterThanOrEqual(7);
    expect(new Set(fragmentLimits)).toEqual(new Set([65536]));
    expect(restored.status).toBe(200);
    const restoredItems = (
      restored.body as { items: { itemId: string; payload: { text?: string } }[] }
    ).items;
    expect(restoredItems.map((item) => item.itemId)).toEqual([longMessageId]);
    expect(restoredItems[0]?.payload.text === longText).toBe(true);
    await owner.command('revoke', { pairingId });
    expect((await owner.status()).pairs[0]).toMatchObject({
      state: 'revoked',
      revocationPending: false
    });
    expect(await owner.service.authorization.permitsSession(evidence)).toBe(false);
    await expect(request(`/api/v1/sessions/${session.id}`)).rejects.toMatchObject({
      statusCode: 403
    });
  } finally {
    await client?.close();
    for (const host of hosts.reverse()) await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

it('reads authorized remote sessions through TLS, scopes original drafts, denies cross-session/config escalation and revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-session-'));
  const hosts: Awaited<ReturnType<typeof createIsolatedPeerHost>>[] = [];
  try {
    const a = await createIsolatedPeerHost(root, 'phone');
    hosts.push(a);
    const b = await createIsolatedPeerHost(root, 'computer');
    hosts.push(b);
    expect(a.accountId).not.toBe(b.accountId);
    const invitation = await b.command<{ code: string }>('invite');
    const { pairingId } = await a.command<{ pairingId: string }>('join', { code: invitation.code });
    await b.command('decide', { pairingId, approve: true });
    await a.command('sync', { pairingId });
    const pair = await a.service.trust.owned(a.token, pairingId);
    const directory = (input = {}) =>
      a.command<{ groups: PeerSessionDirectoryGroup[] }>('sessions-list', input);
    const metadata = await directory({ devicesOnly: true });
    expect(metadata.groups).toEqual([
      expect.objectContaining({ deviceId: pair.peerDeviceId, state: 'checking', sessions: [] })
    ]);
    expect((await directory({ deviceId: pair.peerDeviceId })).groups).toEqual([
      expect.objectContaining({ state: 'available', sessionsState: 'not-shared', sessions: [] })
    ]);
    expect((await directory({ deviceId: newEntityId() })).groups).toEqual([]);
    const localOwner = await b.runtime.owners.current();
    if (!localOwner) throw new Error('Missing trusted device owner');
    const owner = { tenantId: localOwner.tenantId, userId: localOwner.userId };
    const id = newEntityId(),
      other = newEntityId();
    for (const sessionId of [id, other])
      await b.runtime.runtime.context.personalLocalSessions.store.createSession({
        sessionId,
        tenantId: owner.tenantId,
        workspaceId: configSchema.parse({}).runtime.workspaceId,
        ownerType: 'human',
        ownerId: owner.userId,
        title: sessionId === id ? 'Remote history' : 'Private history',
        now: new Date()
      });
    let grant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'session.access',
      session: { sessionIds: [id], actions: ['read'] },
      purpose: 'remote session',
      ttlSeconds: 3600
    });
    const deniedCreate = await a.post('/api/v1/connectors/devices/lan/sessions-create', {
      deviceId: pair.peerDeviceId,
      pairingId,
      commandKey: 'shared-only'
    });
    expect(deniedCreate.statusCode, deniedCreate.body).toBe(403);
    const request = (path: string, method = 'GET', body?: unknown, sessionId = id) =>
      a.post('/api/v1/connectors/devices/lan/sessions-request', {
        version: 1,
        pairingId,
        grantId: grant.id,
        targetDeviceId: pair.peerDeviceId,
        sessionId,
        path,
        method,
        query: {},
        ...(body === undefined ? {} : { body })
      });
    expect(
      (
        await a.post('/api/v1/connectors/devices/lan/sessions-request', {
          version: 1,
          pairingId,
          grantId: grant.id,
          targetDeviceId: newEntityId(),
          sessionId: id,
          path: `/api/v1/sessions/${id}`,
          method: 'GET',
          query: {}
        })
      ).statusCode
    ).toBe(403);
    const peerRead = (path: string, query: Record<string, string>) =>
      a.command<{ status: number; body: unknown }>('sessions-request', {
        version: 1,
        pairingId,
        grantId: grant.id,
        targetDeviceId: pair.peerDeviceId,
        sessionId: id,
        path,
        method: 'GET',
        query
      });
    await checkPeerSessionFile(b.runtime.app, b.headers, id, peerRead);
    const office = await b.runtime.app.inject({
      method: 'POST',
      url: '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/create',
      headers: { ...b.headers, 'idempotency-key': newEntityId() },
      payload: { input: { format: 'docx', title: 'Peer document' } }
    });
    expect(office.statusCode, office.body).toBe(200);
    const reference = { resourceId: 'document:' + office.json().documentId, versionRef: 'v1' };
    const docLink = await b.post('/api/v1/sessions/' + id + '/resource-links', {
      ...reference,
      relation: 'artifact_delivery',
      audience: 'members',
      sourceRef: 'office-file'
    });
    expect(docLink.statusCode, docLink.body).toBe(201);
    const doc = await readPeerSessionResource(async (offset) => {
      const response = await peerRead('/api/v1/sessions/' + id + '/resource-content', {
        ...reference,
        offset: String(offset)
      });
      expect(response.status, JSON.stringify(response.body).slice(0, 300)).toBe(200);
      return response.body;
    });
    expect(doc.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    expect(Buffer.from(doc.bytes.subarray(0, 2)).toString()).toBe('PK');
    const shared = await b.runtime.runtime.context.personalLocalSessions.store.getSession(
      owner,
      id
    );
    const assigned = await b.post(`/api/v1/sessions/${id}/project`, {
      projectId: b.projectId,
      expectedRevision: shared!.revision
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    const savedText = '# 电脑会话产物\n' + '可读的项目文件。'.repeat(2400);
    const saved = await b.post(`/api/v1/projects/${b.projectId}/files/write`, {
      path: '概要设计.md',
      expectedVersion: 0,
      content: savedText
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const savedFile = saved.json().file;
    const callItem = 'call:' + newEntityId();
    await b.runtime.runtime.context.personalLocalSessions.store.foldItemEvent(owner, id, {
      itemId: callItem,
      parentItemId: null,
      kind: 'call',
      audience: 'members',
      throughSeq: 1,
      payload: {
        tool: 'project.files.write',
        status: 'succeeded',
        inputSeq: 1,
        answeringInputSeq: 1,
        detail: JSON.stringify({
          kind: 'tool',
          output: JSON.stringify({ isError: false, value: { file: savedFile } })
        })
      },
      now: new Date()
    });
    const ref = sessionProjectFileReference(callItem, savedFile.version, savedFile.digest);
    const privateCall = 'call:' + newEntityId();
    await b.runtime.runtime.context.personalLocalSessions.store.foldItemEvent(owner, id, {
      itemId: privateCall,
      parentItemId: null,
      kind: 'call',
      audience: 'owner',
      throughSeq: 2,
      payload: {
        tool: 'project.files.edit',
        status: 'succeeded',
        sourceInputSeq: 1,
        answeringInputSeq: 1,
        receipt: { kind: 'tool', output: { file: { ...savedFile, path: 'owner-only.md' } } }
      },
      now: new Date()
    });
    const listed = await peerRead(`/api/v1/sessions/${id}/resource-links`, {
      relation: 'artifact_delivery',
      activeOnly: 'true'
    });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      links: expect.arrayContaining([
        expect.objectContaining({
          ...ref,
          linkId: callItem,
          sourceRef: callItem,
          projectFilePath: '概要设计.md',
          sourceInputSeq: 1,
          answeringInputSeq: 1
        })
      ])
    });
    expect(JSON.stringify(listed.body)).not.toContain('owner-only.md');
    const localLinks = await b.runtime.app.inject({
      method: 'GET',
      headers: b.headers,
      url: `/api/v1/sessions/${id}/resource-links?relation=artifact_delivery&activeOnly=true`
    });
    expect(localLinks.statusCode, localLinks.body).toBe(200);
    expect(localLinks.json().links).toEqual(
      expect.arrayContaining([expect.objectContaining({ ...ref, sourceRef: callItem })])
    );
    const localContent = await b.runtime.app.inject({
      method: 'GET',
      headers: b.headers,
      url: `/api/v1/sessions/${id}/resource-content?` + new URLSearchParams(ref)
    });
    expect(localContent.statusCode, localContent.body.slice(0, 120)).toBe(200);
    expect(localContent.body).toBe(savedText);
    const readSaved = (query: Record<string, string>) =>
      peerRead(`/api/v1/sessions/${id}/resource-content`, query);
    const projectContent = await readPeerSessionResource(async (offset) => {
      const result = await readSaved({ ...ref, offset: String(offset) });
      expect(result.status, JSON.stringify(result.body).slice(0, 120)).toBe(200);
      return result.body;
    });
    expect(new TextDecoder().decode(projectContent.bytes)).toBe(savedText);
    expect(
      (await readSaved({ ...ref, versionRef: 'v1:' + '0'.repeat(64), offset: '0' })).status
    ).toBe(404);
    expect(
      (await readSaved({ ...ref, resourceId: 'project-file-call:' + newEntityId(), offset: '0' }))
        .status
    ).toBe(404);
    const liveId = newEntityId();
    const db = b.runtime.runtime.context.sqliteDatabase;
    const list = await withSessionLoopHeld(b, async () => {
      await insertLedgerRun(db, id, liveId);
      await db.query(
        "UPDATE agent_runs SET session_id=?,run_role='root',status='pending' WHERE id=?",
        [id, liveId]
      );
      const initial = await request(`/api/v1/sessions/${id}`);
      expect(initial.statusCode, initial.body).toBe(200);
      expect(initial.json().status, initial.body).toBe(200);
      expect(initial.json().body.session.remoteAccess.viewerDeviceId).toBe(pair.localDeviceId);
      const list = await a.command<{
        groups: { deviceId: string; sessions: { id: string; title: string }[] }[];
      }>('sessions-list');
      expect(list.groups).toHaveLength(1);
      expect((await directory({ deviceId: pair.peerDeviceId })).groups[0]).toMatchObject({
        state: 'available',
        sessionsState: 'ready',
        sessions: [
          { id, pairingId, grantId: grant.id, actions: ['read'], liveRun: { status: 'queued' } }
        ]
      });
      return list;
    });
    expect(list.groups[0]?.sessions[0]).not.toHaveProperty('project');
    await db.query("UPDATE agent_runs SET status='succeeded' WHERE id=?", [liveId]);
    expect(list.groups[0]?.sessions).toEqual([
      expect.objectContaining({ id, title: 'Remote history' })
    ]);
    expect((await request(`/api/v1/sessions/${other}`, 'GET', undefined, other)).statusCode).toBe(
      403
    );
    expect((await request('/api/v1/session-drafts', 'POST', {})).statusCode).toBe(403);
    expect(
      (
        await request(`/api/v1/genui/sessions/${id}/questions/test/answers`, 'POST', {
          answer: 'yes'
        })
      ).statusCode
    ).toBe(403);
    expect((await request('/api/v1/auth/me')).statusCode).toBe(403);
    await b.command('revoke-grant', { pairingId, grantId: grant.id });
    grant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'session.access',
      session: { sessionIds: [id, other], actions: ['read', 'input.submit'] },
      purpose: 'remote session',
      ttlSeconds: 3600
    });
    const draftResponse = await request('/api/v1/session-drafts', 'POST', { sessionId: id });
    expect(draftResponse.statusCode, draftResponse.body).toBe(200);
    expect(draftResponse.json().status).toBe(201);
    const draft = draftResponse.json().body;
    const status = await request('/api/v1/session-submissions/' + draft.submissionToken);
    expect(status.json()).toMatchObject({ status: 200, body: { status: 'pending' } });
    expect(
      (
        await request(
          '/api/v1/session-submissions/' + draft.submissionToken,
          'GET',
          undefined,
          other
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request('/api/v1/session-inputs', 'POST', {
          submissionToken: draft.submissionToken,
          sessionId: id,
          kind: 'advance',
          text: 'Hello',
          modelId: newEntityId()
        })
      ).statusCode
    ).toBe(400);
    await withIsolatedModel(b, async (modelCalls) => {
      const body = {
        submissionToken: draft.submissionToken,
        sessionId: id,
        kind: 'advance',
        text: 'Answer remotely',
        attachmentVersionIds: []
      };
      const sent = await request('/api/v1/session-inputs', 'POST', body);
      let acceptedInputId: string;
      if (sent.statusCode === 504 && sent.json().error?.code === 'peer_result_unknown') {
        // The caller's deadline can expire while the original remote write is still pending.
        // Observe that same draft until it settles before checking idempotent replay.
        acceptedInputId = await vi.waitFor(
          async () => {
            const receipt = await request('/api/v1/session-submissions/' + draft.submissionToken);
            expect(receipt.statusCode, receipt.body).toBe(200);
            expect(receipt.json()).toMatchObject({
              status: 200,
              body: { status: 'accepted', sessionId: id, inputId: expect.any(String) }
            });
            return receipt.json().body.inputId as string;
          },
          { timeout: 30000, interval: 500 }
        );
      } else {
        expect(sent.statusCode, sent.body).toBe(200);
        expect(sent.json().status, sent.body).toBe(202);
        acceptedInputId = sent.json().body.inputId;
      }
      const duplicate = await request('/api/v1/session-inputs', 'POST', body);
      expect(duplicate.statusCode, duplicate.body).toBe(200);
      expect(duplicate.json().body.inputId).toBe(acceptedInputId);
      await expect
        .poll(
          async () => {
            const result = await request(`/api/v1/sessions/${id}/items`);
            return JSON.stringify(result.json());
          },
          { timeout: 20000, interval: 1000 }
        )
        .toContain('Remote answer')
        .catch(async (error) => {
          throw new Error(
            String(error) +
              JSON.stringify(
                (
                  await b.runtime.runtime.context.sqliteDatabase.query(
                    'SELECT status,failure FROM agent_runs'
                  )
                ).rows
              )
          );
        });
      expect(modelCalls()).toBe(1);
      const questionId = newEntityId();
      const questions = b.runtime.runtime.context.personalLocalSessions.delegations;
      await questions.createQuestion(owner, id, {
        questionId,
        question: 'Continue?',
        options: ['yes', 'no'],
        blocking: 'run',
        askedByRun: null,
        sourceInputSeq: 1,
        waitingDelegationIds: [],
        now: new Date()
      });
      const answerPath = `/api/v1/genui/sessions/${id}/questions/${questionId}/answers`;
      const answered = await request(answerPath, 'POST', { answer: 'yes', followUp: false });
      expect(answered.json(), answered.body).toMatchObject({
        status: 200,
        body: { outcome: 'answered', questionId }
      });
      expect(
        (await request(answerPath, 'POST', { answer: 'yes', followUp: false })).json()
      ).toMatchObject({ status: 200, body: { outcome: 'replay' } });
      expect((await questions.getQuestion(owner, id, questionId))?.answeredById).toBe(owner.userId);
      const sourceCount = (
        await a.runtime.runtime.context.sqliteDatabase.query(
          'SELECT count(*) AS count FROM session_inputs'
        )
      ).rows[0];
      expect(Number(sourceCount?.count)).toBe(0);
      const status = await request('/api/v1/session-submissions/' + draft.submissionToken);
      expect(status.json()).toMatchObject({
        status: 200,
        body: { status: 'accepted', sessionId: id }
      });
      const events = await request(`/api/v1/sessions/${id}/events`);
      expect(events.json().status).toBe(200);
      await b.restart();
      expect(
        (await request('/api/v1/session-submissions/' + draft.submissionToken)).json()
      ).toMatchObject({ status: 200, body: { status: 'accepted', sessionId: id } });
      expect(
        (
          await b.post(`/api/v1/sessions/${other}/controls`, {
            controlToken: 'pause-isolated-peer-queue',
            action: 'stop'
          })
        ).statusCode
      ).toBe(202);
      const queuedDraft = (await request('/api/v1/session-drafts', 'POST', {}, other)).json().body;
      const queued = await request(
        '/api/v1/session-inputs',
        'POST',
        {
          submissionToken: queuedDraft.submissionToken,
          sessionId: other,
          kind: 'queue',
          text: 'Must not execute after revocation',
          attachmentVersionIds: []
        },
        other
      );
      expect(queued.json().status, queued.body).toBe(200);
      await b.command('revoke-grant', { pairingId, grantId: grant.id });
      expect(
        (
          await b.post(`/api/v1/sessions/${other}/controls`, {
            controlToken: 'resume-isolated-peer-queue',
            action: 'continue'
          })
        ).statusCode
      ).toBe(202);
      await expect
        .poll(
          async () => {
            const input = (
              await b.runtime.runtime.context.sqliteDatabase.query(
                'SELECT status,target_run_id FROM session_inputs WHERE id=?',
                [queued.json().body.inputId]
              )
            ).rows[0];
            if (input?.status === 'rejected' || input?.status === 'withdrawn') return true;
            if (input) {
              const run = (
                await b.runtime.runtime.context.sqliteDatabase.query(
                  'SELECT status FROM agent_runs WHERE session_id=? ORDER BY created_at DESC LIMIT 1',
                  [other]
                )
              ).rows[0];
              return run?.status === 'failed' || run?.status === 'canceled';
            }
            return false;
          },
          { timeout: 20000, interval: 500 }
        )
        .toBe(true);
      expect(modelCalls()).toBe(1);
    });
    expect((await request(`/api/v1/sessions/${id}`)).statusCode).toBe(403);
    expect(
      await b.service.authorization.permitsSession({
        pairingId,
        grantId: grant.id,
        revision: grant.revision,
        deviceId: pair.localDeviceId,
        sessionId: id
      })
    ).toBe(false);
  } finally {
    for (const host of hosts.reverse()) await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);

it('creates once on a connected owner device and reads back the first submitted message and reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-create-'));
  const hosts: IsolatedPeerHost[] = [];
  try {
    const phone = await createIsolatedPeerHost(root, 'phone');
    hosts.push(phone);
    const desktop = await createIsolatedPeerHost(root, 'desktop');
    hosts.push(desktop);
    const invitation = await desktop.command<{ code: string }>('invite');
    const { pairingId } = await phone.command<{ pairingId: string }>('join', {
      code: invitation.code
    });
    await desktop.command('decide', { pairingId, approve: true, useOwnerSessions: true });
    await phone.command('sync', { pairingId });
    const pair = await phone.service.trust.owned(phone.token, pairingId);
    const input = {
      deviceId: pair.peerDeviceId,
      pairingId,
      commandKey: 'first-remote-conversation'
    };
    const create = () => phone.command<{ sessionId: string }>('sessions-create', input);
    const list = () =>
      phone.command<{ groups: PeerSessionDirectoryGroup[] }>('sessions-list', {
        deviceId: pair.peerDeviceId
      });
    expect((await list()).groups[0]).toMatchObject({ sessions: [], canCreateSession: true });
    const wrongTarget = await phone.post('/api/v1/connectors/devices/lan/sessions-create', {
      ...input,
      deviceId: newEntityId()
    });
    expect(wrongTarget.statusCode, wrongTarget.body).toBe(403);
    const [{ sessionId }, duplicate] = await Promise.all([create(), create()]);
    expect(duplicate).toEqual({ sessionId });
    expect(await create()).toEqual({ sessionId });
    expect((await list()).groups[0]?.sessions.map((session) => session.id)).toEqual([sessionId]);
    const request = (path: string, body?: object) =>
      phone.command<{ status: number; body: Record<string, unknown> }>('sessions-request', {
        version: 1,
        pairingId,
        grantId: pairingId,
        sessionId,
        targetDeviceId: pair.peerDeviceId,
        method: body ? 'POST' : 'GET',
        path,
        query: {},
        ...(body ? { body } : {})
      });
    await withIsolatedModel(desktop, async (calls) => {
      const draft = await request('/api/v1/session-drafts', { sessionId });
      expect(draft.status).toBe(201);
      const first = {
        sessionId,
        submissionToken: draft.body.submissionToken,
        kind: 'advance',
        text: 'First message to desktop'
      };
      const receipt = await request('/api/v1/session-inputs', first);
      expect(receipt).toMatchObject({ status: 202, body: { status: 'accepted', sessionId } });
      expect((await request('/api/v1/session-inputs', first)).body.inputId).toBe(
        receipt.body.inputId
      );
      await expect
        .poll(async () => (await request('/api/v1/sessions/' + sessionId + '/items')).body.items, {
          timeout: 25000,
          interval: 1000
        })
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              payload: expect.objectContaining({
                text: first.text,
                senderDevice: { id: pair.localDeviceId, label: 'phone' }
              })
            }),
            expect.objectContaining({ payload: expect.objectContaining({ text: 'Remote answer' }) })
          ])
        );
      expect(calls()).toBe(1);
    });
    const senderSessions =
      await phone.runtime.runtime.context.sqliteDatabase.query('SELECT id FROM sessions');
    expect(senderSessions.rows).toHaveLength(0);
    await desktop.command('revoke', { pairingId });
    const denied = await phone.post('/api/v1/connectors/devices/lan/sessions-create', input);
    expect(denied.statusCode, denied.body).toBe(403);
  } finally {
    for (const host of hosts.reverse()) await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

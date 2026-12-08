import { createServer } from 'node:http';
import { configSchema } from '@keeco/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { PeerGrantView, PeerSessionDirectoryGroup } from '@keeco/contracts';
import { nodePeerPlatform, PeerConnectionsCore, PeerSessions } from '@keeco/connections';
import { createIsolatedPeerHost } from './helpers/peer-host.js';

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
    client = new PeerConnectionsCore(
      { ...nodePeerPlatform, listen },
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
    const directory = (await command('sessions-list')) as { groups: PeerSessionDirectoryGroup[] };
    expect(directory.groups[0]?.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: session.id,
          grantId: pairingId,
          actions: expect.arrayContaining(['input.submit'])
        }),
        expect.objectContaining({ id: viewer.id, grantId: pairingId, actions: ['read'] })
      ])
    );
    expect(directory.groups[0]?.sessions).toHaveLength(2);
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
    expect(await request(`/api/v1/sessions/${session.id}`)).toMatchObject({
      status: 200,
      body: { role: 'owner' }
    });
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
    const db = owner.runtime.runtime.context.sqliteDatabase;
    const row = (
      await db.query('SELECT actor_id, authority_ceiling FROM session_inputs WHERE session_id=?', [
        session.id
      ])
    ).rows[0]!;
    expect(row.actor_id).toBe(actor.userId);
    const evidence = JSON.parse(String(row.authority_ceiling)).peerAccess;
    expect(await owner.service.authorization.permitsSession(evidence)).toBe(true);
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
    const initial = await request(`/api/v1/sessions/${id}`);
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json().status, initial.body).toBe(200);
    const list = await a.command<{
      groups: { deviceId: string; sessions: { id: string; title: string }[] }[];
    }>('sessions-list');
    expect(list.groups).toHaveLength(1);
    expect((await directory({ deviceId: pair.peerDeviceId })).groups[0]).toMatchObject({
      state: 'available',
      sessionsState: 'ready',
      sessions: [{ id, pairingId, grantId: grant.id, actions: ['read'] }]
    });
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
      const provider = await b.post('/api/v1/model-providers?scope=own', {
        providerKey: 'remote-session-fixture',
        name: 'Isolated model',
        baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
        apiKey: 'isolated'
      });
      expect(provider.statusCode, provider.body).toBe(201);
      const catalog = await b.post('/api/v1/models?scope=own', {
        providerId: provider.json().data.id,
        modelId: 'remote-session-fixture',
        name: 'Isolated model',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      });
      expect(catalog.statusCode, catalog.body).toBe(201);
      expect(
        (await b.post('/api/self/v1/models/default', { defaultModelId: catalog.json().data.id }))
          .statusCode
      ).toBe(200);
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
      expect(modelCalls).toBe(1);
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
      expect(modelCalls).toBe(1);
    } finally {
      model.closeAllConnections();
      await new Promise<void>((resolve) => model.close(() => resolve()));
    }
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

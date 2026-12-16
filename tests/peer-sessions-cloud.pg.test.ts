import { createModelProviderFetch } from '@keeco/model-gateway';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { newSessionToken } from '@keeco/identity';
import { PgSessionDelegationStore } from '@keeco/session';
import { checkPeerSessionFile } from './helpers/peer-session-file.js';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { createServer } from 'node:http';
import { revalidateSessionRun } from '../packages/agent-runtime/src/store/pg.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

logPgFailures();

it('uses one cloud node and separate account/session grants, original drafts and revocation fences', async () => {
  const world = await cloudCredentialWorld({
    maxConnections: 8,
    modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
  });
  let modelCalls = 0;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      response.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: 'Remote session' }, finish_reason: 'stop' }
          ]
        })
      );
      return;
    }
    modelCalls++;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Cloud remote answer' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    );
  });
  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const instanceId = (await world.app.inject('/api/v1/connection-instance')).json().instanceId;
    const accounts = [];
    for (const name of ['one', 'two']) {
      const registration = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: `peer-${name}@example.test`, password: 'Isolated-peer-password-123' }
      });
      expect(registration.statusCode, registration.body).toBe(201);
      const headers = {
        cookie: world.cookieOf(registration),
        host: 'localhost',
        origin: 'http://localhost'
      };
      const issued = await world.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers
      });
      expect(issued.statusCode, issued.body).toBe(200);
      const code = JSON.parse(
        Buffer.from(
          issued.json().authorizationCode.slice('keeco-connect:'.length),
          'base64url'
        ).toString()
      ).code;
      const key = newSessionToken();
      const paired = await world.app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/pairing/consume',
        payload: { code, deviceKey: key, metadata: { ip: null, userAgent: 'Isolated peer' } }
      });
      expect(paired.statusCode, paired.body).toBe(200);
      const accountId = registration.json().accountId;
      const member = (
        await world.pool.query(
          'SELECT u.id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
          [accountId]
        )
      ).rows[0];
      const session = await new PgSessionDelegationStore(world.pool).createSession({
        sessionId: newEntityId(),
        tenantId: member.tenant_id,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: member.id,
        title: `Session ${name}`,
        now: new Date()
      });
      accounts.push({ member, accountId, headers, deviceId: paired.json().deviceId, key, session });
    }
    expect((await world.pool.query('SELECT id FROM identity_system_instances')).rows).toEqual([
      { id: instanceId }
    ]);
    const a = accounts[0]!,
      b = accounts[1]!;
    const provider = await world.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers: a.headers,
      payload: {
        providerKey: 'peer-cloud',
        name: 'Isolated model',
        baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
        apiKey: 'isolated'
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const catalog = await world.app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers: a.headers,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'peer-cloud',
        name: 'Isolated model',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      }
    });
    expect(catalog.statusCode, catalog.body).toBe(201);
    const preferred = await world.app.inject({
      method: 'POST',
      url: '/api/self/v1/models/default',
      headers: a.headers,
      payload: { defaultModelId: catalog.json().data.id }
    });
    expect(preferred.statusCode, preferred.body).toBe(200);
    const directory = (
      key: string,
      targetDeviceId = instanceId,
      account = false,
      context = false,
      create = false
    ) =>
      world.app.inject({
        method: 'POST',
        url:
          '/api/v1/device-resources/sessions?' +
          new URLSearchParams({
            ...(account ? { scope: 'account' } : {}),
            ...(context ? { context: 'true' } : {})
          }),
        headers: {
          authorization: `Bearer ${key}`,
          ...(create ? { 'x-keeco-peer-session-create': '1' } : {})
        },
        payload: { targetDeviceId }
      });
    const connected = await directory(a.key, instanceId, true);
    expect(connected.statusCode, connected.body).toBe(200);
    expect(connected.json()).not.toHaveProperty('canCreateSession');
    expect((await directory(a.key, instanceId, true, false, true)).json().canCreateSession).toBe(
      true
    );
    const accountPairingId: string = connected.json().accountPairingId;
    const accountAuthority = { pairingId: accountPairingId, grantId: accountPairingId };
    expect(connected.json().sessions).toEqual([
      expect.objectContaining({
        id: a.session.id,
        ...accountAuthority,
        actions: expect.arrayContaining(['read', 'input.submit'])
      })
    ]);
    expect((await directory(a.key)).json().sessions).toEqual([
      expect.objectContaining({ id: a.session.id, ...accountAuthority })
    ]);
    const approve = (actor: typeof a, ids: string[], deviceId = actor.deviceId) =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access/session-grant',
        headers: actor.headers,
        payload: {
          deviceId,
          session: { sessionIds: ids, actions: ['read', 'input.submit'] },
          purpose: 'conversation',
          ttlSeconds: 3600
        }
      });
    expect((await approve(a, [b.session.id])).statusCode).toBe(403);
    expect((await approve(a, [a.session.id], b.deviceId)).statusCode).toBe(403);
    const approved = await approve(a, [a.session.id]);
    expect(approved.statusCode, approved.body).toBe(200);
    const grant = approved.json();
    expect(grant.resourceId).toBe(instanceId);
    expect((await directory(a.key)).json().sessions.map((s: { id: string }) => s.id)).toEqual([
      a.session.id
    ]);
    expect((await directory(b.key)).json().sessions).toEqual([
      expect.objectContaining({ id: b.session.id })
    ]);
    expect((await directory(a.key, newEntityId())).statusCode).toBe(403);
    const request = (
      path: string,
      method: 'GET' | 'POST' = 'GET',
      body?: unknown,
      key = a.key,
      sessionId = a.session.id,
      authority = { pairingId: grant.pairingId, grantId: grant.id }
    ) =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/session-request',
        headers: { authorization: `Bearer ${key}` },
        payload: {
          version: 1,
          targetDeviceId: instanceId,
          ...authority,
          sessionId,
          path,
          method,
          query: {},
          ...(body === undefined ? {} : { body })
        }
      });
    expect(
      (await request(`/api/v1/sessions/${a.session.id}`, 'GET', undefined, b.key)).statusCode
    ).toBe(403);
    expect(
      (await request(`/api/v1/sessions/${b.session.id}`, 'GET', undefined, a.key, b.session.id))
        .statusCode
    ).toBe(403);
    await checkPeerSessionFile(world.app, a.headers, a.session.id, async (path, query) => {
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/session-request',
        headers: { authorization: 'Bearer ' + a.key },
        payload: {
          version: 1,
          targetDeviceId: instanceId,
          pairingId: grant.pairingId,
          grantId: grant.id,
          sessionId: a.session.id,
          path,
          method: 'GET',
          query
        }
      });
      expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
      return response.json();
    });
    const detail = await request(`/api/v1/sessions/${a.session.id}`);
    expect(detail.json().body.session.remoteAccess.viewerDeviceId).toBe(a.deviceId);
    const draft = await request('/api/v1/session-drafts', 'POST', {});
    expect(draft.statusCode, draft.body).toBe(200);
    expect(draft.json().status, draft.body).toBe(201);
    const token = draft.json().body.submissionToken;
    const input = {
      submissionToken: token,
      sessionId: a.session.id,
      kind: 'advance',
      text: 'Remote message'
    };
    expect(
      (await request('/api/v1/session-inputs', 'POST', { ...input, modelId: 'override' }))
        .statusCode
    ).toBe(400);
    const submitted = await request('/api/v1/session-inputs', 'POST', input);
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json().status, submitted.body).toBeLessThan(300);
    const stored = (
      await world.pool.query('SELECT authority_ceiling FROM session_inputs WHERE session_id=$1', [
        a.session.id
      ])
    ).rows;
    expect(stored).toHaveLength(1);
    const sentEvent = await world.pool.query(
      "SELECT payload FROM session_events WHERE session_id=$1 AND type='input.accepted'",
      [a.session.id]
    );
    expect(sentEvent.rows[0]?.payload.senderDevice).toEqual({
      id: a.deviceId,
      label: 'Isolated peer'
    });
    const binding = stored[0].authority_ceiling.peerAccess;
    expect(binding).toMatchObject({
      accountId: a.accountId,
      instanceId,
      grantId: grant.id,
      sessionId: a.session.id
    });
    expect(
      (await world.pool.query('SELECT keeco_peer_session_allowed($1) AS allowed', [binding]))
        .rows[0].allowed
    ).toBe(true);
    const repeated = await request('/api/v1/session-inputs', 'POST', input);
    expect(repeated.json().body).toEqual(submitted.json().body);
    await expect
      .poll(async () => (await request(`/api/v1/sessions/${a.session.id}/items`)).body, {
        timeout: 20000
      })
      .toContain('Cloud remote answer');
    expect(modelCalls).toBe(1);
    const run = (
      await world.pool.query('SELECT id FROM agent_runs WHERE session_id=$1', [a.session.id])
    ).rows[0];
    expect(await revalidateSessionRun(world.pool, run.id)).toEqual({ ok: true });
    const questions = new PgSessionDelegationStore(world.pool);
    const questionId = newEntityId();
    await questions.createQuestion({ tenantId: a.member.tenant_id }, a.session.id, {
      questionId,
      question: 'Continue?',
      options: ['yes', 'no'],
      blocking: 'run',
      askedByRun: run.id,
      sourceInputSeq: 1,
      waitingDelegationIds: [],
      now: new Date()
    });
    const eventId = newEntityId();
    await questions.appendEvents({ tenantId: a.member.tenant_id }, a.session.id, [
      {
        eventId,
        itemId: `question:${questionId}`,
        type: 'question.asked',
        source: { kind: 'session', id: a.session.id, eventId },
        actor: { type: 'human', id: a.member.id },
        payload: {
          questionId,
          question: 'Continue?',
          blocking: 'run',
          sourceInputSeq: 1,
          stopEpoch: a.session.stopEpoch
        },
        occurredAt: new Date()
      }
    ]);
    const overview = await directory(a.key, instanceId, true, true);
    expect(overview.statusCode, overview.body).toBe(200);
    expect(overview.json().sessions).toMatchObject([
      { id: a.session.id, liveRun: { status: 'waiting' } }
    ]);
    const scopedOverview = await directory(a.key, instanceId, false, true);
    expect(scopedOverview.json().sessions).toMatchObject([
      { id: a.session.id, liveRun: { status: 'waiting' } }
    ]);
    expect(scopedOverview.json().sessions[0]).not.toHaveProperty('project');
    expect((await directory(a.key, instanceId, true)).json().sessions[0]).not.toHaveProperty(
      'liveRun'
    );
    const answerPath = `/api/v1/genui/sessions/${a.session.id}/questions/${questionId}/answers`;
    expect(
      (await request(answerPath, 'POST', { answer: 'yes', followUp: false }, b.key)).statusCode
    ).toBe(403);
    const answered = await request(answerPath, 'POST', { answer: 'yes', followUp: false });
    expect(answered.json(), answered.body).toMatchObject({
      status: 200,
      body: { outcome: 'answered', questionId, followUpInputId: null }
    });
    expect(
      (await request(answerPath, 'POST', { answer: 'yes', followUp: false })).json()
    ).toMatchObject({ status: 200, body: { outcome: 'replay' } });
    expect(
      (await questions.getQuestion({ tenantId: a.member.tenant_id }, a.session.id, questionId))
        ?.answeredById
    ).toBe(a.member.id);
    const revoke = await world.app.inject({
      method: 'POST',
      url: '/api/v1/account/device-access/revoke-session-grant',
      headers: a.headers,
      payload: { grantId: grant.id }
    });
    expect(revoke.statusCode, revoke.body).toBe(200);
    expect((await request(`/api/v1/sessions/${a.session.id}`)).statusCode).toBe(403);
    expect((await request(answerPath, 'POST', { answer: 'yes', followUp: false })).statusCode).toBe(
      403
    );
    expect(
      (await world.pool.query('SELECT keeco_peer_session_allowed($1) AS allowed', [binding]))
        .rows[0].allowed
    ).toBe(false);
    expect((await directory(a.key)).json().sessions).toEqual([
      expect.objectContaining({ id: a.session.id, ...accountAuthority })
    ]);
    expect(await revalidateSessionRun(world.pool, run.id)).toMatchObject({
      ok: false,
      reason: 'peer_session_authorization_revoked'
    });
    const accountRequest = (path: string, body?: object, sessionId = a.session.id, key = a.key) =>
      request(path, body ? 'POST' : 'GET', body, key, sessionId, accountAuthority);
    const detailPath = `/api/v1/sessions/${a.session.id}`;
    expect((await accountRequest(detailPath)).json()).toMatchObject({
      status: 200,
      body: { role: 'owner' }
    });
    expect((await accountRequest(detailPath, undefined, a.session.id, b.key)).statusCode).toBe(403);
    expect(
      (await accountRequest(`/api/v1/sessions/${b.session.id}`, undefined, b.session.id)).statusCode
    ).toBe(403);
    const viewerSession = await questions.createSession({
      sessionId: newEntityId(),
      tenantId: a.member.tenant_id,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: newEntityId(),
      title: 'Read access only',
      now: new Date()
    });
    await questions.addMembership({
      sessionId: viewerSession.id,
      tenantId: a.member.tenant_id,
      principalType: 'human',
      principalId: a.member.id,
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    expect((await directory(a.key, instanceId, true)).json().sessions).toContainEqual(
      expect.objectContaining({ id: viewerSession.id, actions: ['read'] })
    );
    expect(
      (
        await accountRequest(
          '/api/v1/session-drafts',
          { sessionId: viewerSession.id },
          viewerSession.id
        )
      ).statusCode
    ).toBe(403);
    const ownDraft = await accountRequest('/api/v1/session-drafts', { sessionId: a.session.id });
    expect(ownDraft.json().status, ownDraft.body).toBe(201);
    const ownInput = await accountRequest('/api/v1/session-inputs', {
      submissionToken: ownDraft.json().body.submissionToken,
      sessionId: a.session.id,
      kind: 'context',
      text: 'Context from my connected device'
    });
    expect(ownInput.json(), ownInput.body).toMatchObject({
      status: 200,
      body: { status: 'accepted', sessionId: a.session.id }
    });
    const accountInput = (
      await world.pool.query(
        "SELECT actor_id, authority_ceiling->'peerAccess' AS binding FROM session_inputs WHERE session_id=$1 AND kind='context'",
        [a.session.id]
      )
    ).rows[0]!;
    expect(accountInput).toMatchObject({
      actor_id: a.member.id,
      binding: { ...accountAuthority, authorization: 'account-device', accountId: a.accountId }
    });
    const stillAllowed = async () =>
      (
        await world.pool.query('SELECT keeco_peer_session_allowed($1) AS allowed', [
          accountInput.binding
        ])
      ).rows[0].allowed;
    expect(await stillAllowed()).toBe(true);
    const createRequest = {
      accountId: a.accountId,
      sourceDeviceId: a.deviceId,
      deviceId: instanceId,
      pairingId: accountPairingId,
      commandKey: newEntityId()
    };
    const create = (payload: Record<string, unknown> = createRequest, key = a.key) =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/sessions-create',
        headers: { authorization: `Bearer ${key}` },
        payload
      });
    expect((await create({ ...createRequest, pairingId: grant.id })).statusCode).toBe(403);
    expect((await create({ ...createRequest, deviceId: newEntityId() })).statusCode).toBe(403);
    expect((await create({ ...createRequest, sourceDeviceId: b.deviceId })).statusCode).toBe(403);
    expect((await create({ ...createRequest, accountId: b.accountId })).statusCode).toBe(403);
    expect((await create(createRequest, b.key)).statusCode).toBe(403);
    expect((await create({ ...createRequest, grantId: grant.id })).statusCode).toBe(400);
    const [created, replay] = await Promise.all([create(), create()]);
    expect(created.statusCode, created.body).toBe(200);
    expect(replay.json()).toEqual(created.json());
    const newId = created.json().sessionId;
    expect(
      (await accountRequest(`/api/v1/sessions/${newId}`, undefined, newId)).json()
    ).toMatchObject({
      status: 200,
      body: { role: 'owner', session: { id: newId } }
    });
    const firstDraft = await accountRequest('/api/v1/session-drafts', { sessionId: newId }, newId);
    expect(firstDraft.json(), firstDraft.body).toMatchObject({ status: 201 });
    const firstInput = await accountRequest(
      '/api/v1/session-inputs',
      {
        submissionToken: firstDraft.json().body.submissionToken,
        sessionId: newId,
        kind: 'advance',
        text: 'First input on the selected cloud device'
      },
      newId
    );
    expect(firstInput.json().status, firstInput.body).toBeLessThan(300);
    await expect
      .poll(
        async () =>
          (await accountRequest(`/api/v1/sessions/${newId}/items`, undefined, newId)).body,
        { timeout: 20000 }
      )
      .toContain('Cloud remote answer');
    const revokeDevice = await world.app.inject({
      method: 'POST',
      url: `/api/v1/account/device-access/${a.deviceId}/revoke`,
      headers: a.headers
    });
    expect(revokeDevice.statusCode, revokeDevice.body).toBe(200);
    expect(await stillAllowed()).toBe(false);
    expect((await create()).statusCode).toBe(401);
    expect((await accountRequest(detailPath)).statusCode).toBe(401);
  } finally {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await world.close();
  }
}, 120000);

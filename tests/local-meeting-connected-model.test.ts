import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { meetingModelReply } from '../scripts/acceptance/meeting-model.mjs';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAccountConnections, openSqliteDeviceTrustStore } from '@keeco/identity';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';

it('routes meeting analysis through the selected enterprise connection and recovers without losing transcript', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-connected-'));
  const key = randomBytes(32);
  const accountId = newEntityId(),
    tenantId = newEntityId(),
    modelId = newEntityId();
  let fail = true;
  const conversations: Record<string, unknown>[] = [];
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_meeting'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, {
      meetingOrganizeBatchMs: 0,
      admissionRuns: true,
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      },
      outboundEnrollment: {
        fetchImpl: async (url, init) => {
          expect(new URL(String(url)).origin).toBe('https://meeting.example');
          if (String(url).endsWith('/catalog'))
            return Response.json({
              accountId,
              models: [
                {
                  id: modelId,
                  modelId: 'deepseek-flash',
                  name: 'DeepSeek-Flash',
                  providerName: 'isolated',
                  source: { id: tenantId, name: '隔离企业', kind: 'organization' }
                }
              ]
            });
          expect(String(url)).toMatch(/\/conversation$/);
          const body = JSON.parse(String(init?.body));
          conversations.push(body);
          if (fail)
            return Response.json(
              { error: { code: 'provider_authentication_failed' } },
              { status: 502 }
            );
          const reply = meetingModelReply(
            {
              messages: body.transcript,
              tools: body.tools?.map((tool: { id: string }) => ({
                function: { name: tool.id }
              }))
            },
            { notes: '下午三点开会' }
          );
          return Response.json({
            response: {
              content: reply.content ?? null,
              toolCalls:
                reply.tool_calls?.map(
                  (call: { id: string; function: { name: string; arguments: string } }) => ({
                    id: call.id,
                    ...call.function
                  })
                ) ?? [],
              usage: { promptTokens: 50, completionTokens: 40, totalTokens: 90 }
            }
          });
        }
      }
    });
    const login = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-meeting'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_meeting=${login.token}`
    };
    await setLocalPluginAvailability(host, headers, login.owner.ownerId, 'meeting', [
      'meeting.read',
      'meeting.organize'
    ]);
    const db = host.runtime.context.sqliteDatabase;
    const sealer = new SecretsAccessOutboundSealer(host.secrets!);
    const links = openSqliteAccountConnections(db, sealer);
    const connection = await links.begin({
      ownerId: login.owner.ownerId,
      accountId,
      deviceId: newEntityId(),
      baseUrl: 'https://meeting.example',
      targetScope: `cloud:${tenantId}`
    });
    await links.suspend(connection, 'isolated-device-key');
    await links.activate(connection);
    const trust = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
    await trust.recordOutboundCredential({
      targetScope: connection.targetScope,
      deviceKey: 'isolated-device-key',
      generation: 1,
      baseUrl: connection.baseUrl,
      targetTenantId: tenantId
    });
    const identifier =
      'connected/' +
      [connection.id, connection.deviceId!, tenantId, modelId].map(encodeURIComponent).join('/');
    const creation = { commandKey: 'isolated-meeting-empty-session', title: '隔离会议' };
    const create = (payload = creation, requestHeaders = headers) =>
      host!.app.inject({
        method: 'POST',
        url: '/api/v1/sessions',
        headers: requestHeaders,
        payload
      });
    expect(
      (await create(creation, { host: '127.0.0.1', origin: 'http://127.0.0.1', cookie: '' }))
        .statusCode
    ).toBe(401);
    const created = await create();
    expect(created.statusCode, created.body).toBe(201);
    const sessionId = created.json().sessionId;
    expect((await create()).json().sessionId).toBe(sessionId);
    expect((await create({ ...creation, title: '不同标题' })).statusCode).toBe(409);
    const inaccessible = await host.app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      headers,
      payload: {
        ...creation,
        commandKey: 'isolated-inaccessible-project',
        projectId: newEntityId()
      }
    });
    expect(inaccessible.statusCode).toBe(403);
    expect(
      (await db.query('SELECT id FROM session_inputs WHERE session_id=?', [sessionId])).rows
    ).toHaveLength(0);
    expect(conversations).toHaveLength(0);
    const url = `/api/v1/sessions/${sessionId}/meeting`;
    const post = async (payload: object) => {
      const result = await host!.app.inject({ method: 'POST', url, headers, payload });
      expect(result.statusCode, result.body).toBe(200);
      return result.json().meeting;
    };
    const read = async () => (await host!.app.inject({ url, headers })).json().meeting;
    await post({ action: 'start' });
    await post({ action: 'append', position: 1, elapsedMs: 1000, text: '下午三点开会' });
    await post({ action: 'analyze', modelId: identifier });
    await expect.poll(async () => (await read()).analysis, { timeout: 10000 }).toBe('failed');
    expect((await read()).sources).toHaveLength(1);
    expect((await read()).error).toContain('授权不可用');
    expect((await links.list(login.owner.ownerId))[0]?.state).toBe('connected');
    const failedAppend = await post({
      action: 'append',
      position: 2,
      elapsedMs: 2000,
      text: '请提前准备材料'
    });
    expect(failedAppend).toMatchObject({ status: 'recording', analysis: 'failed' });
    fail = false;
    await post({ action: 'analyze', modelId: identifier, refresh: true });
    await expect.poll(async () => (await read()).processedThrough, { timeout: 10000 }).toBe(2);
    const activeMeeting = await read();
    expect(activeMeeting).toMatchObject({
      status: 'recording',
      analysis: 'running',
      finalized: false
    });
    await post({ action: 'analyze', modelId: identifier, refresh: true });
    expect((await read()).task.submissionToken).toBe(activeMeeting.task.submissionToken);
    await post({ action: 'append', position: 3, elapsedMs: 3000, text: '会议地点待确认' });
    await expect.poll(async () => (await read()).processedThrough, { timeout: 10000 }).toBe(3);
    await post({ action: 'state', status: 'ended', durationMs: 3000 });
    await expect
      .poll(async () => (await read()).finalized && (await read()).analysis === 'idle', {
        timeout: 10000
      })
      .toBe(true);
    expect(await read()).toMatchObject({
      analysis: 'idle',
      error: '',
      sources: [{ text: '下午三点开会' }, { text: '请提前准备材料' }, { text: '会议地点待确认' }],
      digest: { notes: [{ text: '下午三点开会', sources: [1] }] }
    });
    expect(conversations.length).toBeGreaterThan(2);
    expect(conversations[0]).toMatchObject({ tenantId, resourceId: modelId });
    const { tools, transcript } = conversations[0]!;
    const offered = callableTools({
      tools: (tools as Array<{ id: string }>).map(({ id }) => ({ function: { name: id } })),
      messages: transcript
    }).map((tool) => tool.function.name.replaceAll('.', '_'));
    expect(offered).toEqual(
      expect.arrayContaining([
        'meeting_transcript_read',
        'meeting_transcript_wait',
        'meeting_notes_update'
      ])
    );
    const beforeRevocation = conversations.length;
    await links.finish(connection);
    await post({ action: 'start' });
    await post({ action: 'append', position: 4, elapsedMs: 4000, text: '后续事项待确认' });
    const revoked = await host.app.inject({
      method: 'POST',
      url,
      headers,
      payload: { action: 'analyze', modelId: identifier }
    });
    expect(revoked.statusCode).toBeGreaterThanOrEqual(400);
    expect(conversations).toHaveLength(beforeRevocation);
    expect((await read()).sources).toHaveLength(4);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
  // Include host startup in the shared full-host serial budget; the individual
  // analysis transitions above keep their own 10 second assertion deadlines.
});

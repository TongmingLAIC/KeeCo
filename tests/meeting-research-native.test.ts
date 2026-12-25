import { meetingResearchTools } from '@keeco/plugins/meeting';
import { hostPluginBinding } from './helpers/host-plugin.js';
import { expect, it } from 'vitest';
import { callableToolNames } from '../scripts/acceptance/native-tool-result.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { MEETING_RESEARCH_BUDGET } from '@keeco/contracts';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { meetingToolResultJson } from '../scripts/acceptance/meeting-model.mjs';

// Deterministic transport verifies authorization, native budgets and persistence only.
// It does not validate model reasoning, recording or transcription.
it('automatically researches a finalized meeting in a bounded native read-only run and fences revoked work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-meeting-research-'));
  const results: string[] = [];
  let step = 0;
  let callSequence = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = JSON.parse(raw);
      for (const message of body.messages ?? [])
        if (message.role === 'tool') results.push(String(message.content));
      const find = (name: string) =>
        callableToolNames(body).find((tool) => tool === name.replaceAll('.', '_'));
      const names = ['tools.load', 'meeting.transcript.read'];
      let name = step === 0 ? find(names[0]!) : step < 3 ? find(names[1]!) : undefined;
      let args: object =
        step === 0
          ? { names }
          : step === 1
            ? { section: 'questions', revision: 1 }
            : { through: 1 };
      const isResearch = JSON.stringify(body.messages).includes('用户已启用这场会议的会后跟进');
      if (!isResearch) {
        const observations = (body.messages ?? [])
          .filter((item: { role: string }) => item.role === 'tool')
          .map((item: { content: string }) => {
            try {
              const value = JSON.parse(meetingToolResultJson(item.content));
              return value.value ?? value;
            } catch {
              return {};
            }
          });
        const last = observations.at(-1);
        if (!find('meeting.transcript.wait') || !find('meeting.notes.update')) {
          name = find('tools.load');
          args = { names: ['meeting.transcript.wait', 'meeting.notes.update'] };
        } else if (last?.section === 'transcript' && last.items?.length) {
          name = find('meeting.notes.update');
          args = {
            expectedRevision: last.revision,
            through: last.readThrough,
            final: last.status === 'ended',
            digest: {
              notes: [],
              overview: [],
              decisions: [],
              actions: [],
              questions: [{ text: '流失原因待查证', sources: [1] }]
            }
          };
        } else if (last?.final) {
          name = undefined;
        } else {
          name = find('meeting.transcript.wait');
          args = { after: 0 };
        }
        step = -1; // The following research run starts its own bounded read sequence.
      }
      step++;
      const toolCall = {
        id: 'call-' + ++callSequence,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) }
      };
      const message = name
        ? { role: 'assistant', content: null, tool_calls: [toolCall] }
        : {
            role: 'assistant',
            content: isResearch
              ? '会后跟进：原文 1 只提出两个假设，未提供流失数据。应按流失阶段核对反馈，不能据此决定降价。'
              : '会议记录已更新。'
          };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'response',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [
              {
                index: 0,
                delta: name
                  ? { role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }
                  : message,
                finish_reason: null
              }
            ]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'response',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
          })}\n\ndata: [DONE]\n\n`
        );
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'response',
            object: 'chat.completion',
            model: body.model,
            choices: [{ index: 0, message, finish_reason: name ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
          })
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('address');
  const key = randomBytes(32);
  let host: PersonalLocalRuntime | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        logging: { level: 'silent' },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'meeting_research'
        },
        personal: { dataRoot: join(directory, 'data') },
        artifacts: { directory: join(directory, 'attachments') }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(directory, 'home'),
        hostKey: {
          id: 'test-only',
          state: async () => 'available',
          current: async () => ({ keyId: 'test-only', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const login = await host.owners.bootstrap({ ip: null, userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `meeting_research=${login.token}`
    };
    const send = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const catalog = host.runtime.context.personalLocalModelCatalog.catalog;
    const providerId = newEntityId();
    await catalog.createProvider({
      id: providerId,
      tenantId: login.owner.tenantId,
      providerKey: 'isolated-meeting-research',
      name: 'Protocol fixture',
      baseUrl: `http://127.0.0.1:${address.port}`,
      credentialRef: new ProviderCredentialResolver(await host.secrets!.box()).seal('fixture-only'),
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros: null,
      status: 'active',
      ownerUserId: null
    });
    const modelIds = [newEntityId(), newEntityId()];
    for (const [index, id] of modelIds.entries()) {
      await catalog.createModel({
        id,
        tenantId: login.owner.tenantId,
        providerId,
        ownerUserId: null,
        modelId: `fixture-${index}`,
        legacyModelIds: [],
        upstreamModelId: `fixture-${index}`,
        upstreamModelName: null,
        baseModelName: null,
        name: `Model ${index}`,
        modelVendor: null,
        modelTypes: ['chat'],
        modelFeatures: [],
        protocolCapabilities: null,
        webSearchEnabled: false,
        contextLength: 128000,
        maxOutputTokens: 16000,
        modelSource: null,
        pricing: null,
        status: 'enabled'
      });
      await catalog.createManualRoute({
        tenantId: login.owner.tenantId,
        modelCatalogId: id,
        providerId,
        upstreamModelId: `fixture-${index}`,
        priority: 100,
        weight: 100,
        complianceTags: [],
        protocolCapabilities: null,
        protocol: 'openai.chat',
        status: 'enabled'
      });
    }
    const ready = await hostPluginBinding(host, 'meeting');
    expect(ready, 'the original host must prepare the meeting application').toBeTruthy();
    const permissions = `/api/v1/plugins/installations/${ready!.installationId}/permissions`;
    const snapshot = await host.app.inject({ url: permissions, headers });
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect(
      snapshot
        .json()
        .capabilities.map((row: { id: string }) => row.id)
        .sort()
    ).toEqual(['meeting.capture', 'meeting.organize', 'meeting.read', 'meeting.research']);
    const sessionId = newEntityId();
    await host.runtime.context.personalLocalSessions.store.createSession({
      sessionId,
      tenantId: login.owner.tenantId,
      workspaceId: configSchema.parse({}).runtime.workspaceId,
      ownerType: 'human',
      ownerId: login.owner.userId,
      title: '隔离会议研究',
      now: new Date()
    });
    const path = `/api/v1/sessions/${sessionId}/meeting`;
    for (const payload of [
      { action: 'start' },
      {
        action: 'append',
        position: 1,
        elapsedMs: 1000,
        text: '用户流失可能因为价格，也可能因为上手复杂，还没有数据。'
      },
      { action: 'research', enabled: true, modelId: modelIds[0] },
      { action: 'state', status: 'ended', durationMs: 1000 },
      { action: 'analyze', modelId: modelIds[0] }
    ]) {
      const response = await send(path, payload);
      expect(response.statusCode, response.body).toBe(200);
    }
    const actor = {
      ownerId: login.owner.ownerId,
      tenantId: login.owner.tenantId,
      userId: login.owner.userId
    };
    const digest = {
      notes: [],
      overview: [],
      decisions: [],
      actions: [],
      questions: [{ text: '流失原因待查证', sources: [1] }]
    };
    await expect
      .poll(
        async () => {
          const result = await host!.app.inject({ url: path, headers });
          return result.json().meeting?.research?.task?.inputId;
        },
        { timeout: 30000, interval: 100 }
      )
      .toBeTruthy();
    const persisted = (await host.runtime.context.meeting.get(actor, sessionId)).meeting!;
    expect(persisted.research?.error).toBeUndefined();
    expect(persisted.research?.task?.inputId).toBeTruthy();
    const db = host.runtime.context.sqliteDatabase;
    let runId = '';
    await expect
      .poll(
        async () => {
          const row = (
            await db.query('SELECT id,status FROM agent_runs WHERE idempotency_key=?', [
              'session-input:' + persisted.research!.task!.inputId
            ])
          ).rows[0];
          runId = String(row?.['id'] ?? '');
          return row?.['status'];
        },
        { timeout: 30000, interval: 100 }
      )
      .toBe('succeeded');
    const run = (await host.runs!.store.getRun(runId))!;
    expect(run.output).toContain('会后跟进');
    const timeline = await host.app.inject({ url: `/api/v1/sessions/${sessionId}/items`, headers });
    expect(timeline.statusCode, timeline.body).toBe(200);
    expect(timeline.body).toContain('会后跟进');
    expect(run.input.sessionContext?.executionOptions?.taskMode).toBe('ask');
    expect(run.binding?.budget).toMatchObject(MEETING_RESEARCH_BUDGET);
    expect(
      run.binding?.tools.every((tool) =>
        (meetingResearchTools as readonly string[]).includes(tool.capability)
      )
    ).toBe(true);
    expect(results.some((result) => result.includes('用户流失可能因为价格'))).toBe(true);
    expect(results.some((result) => result.includes('流失原因待查证'))).toBe(true);
    expect((await host.runtime.context.meeting.get(actor, sessionId)).meeting?.digest).toEqual(
      digest
    );
    expect((await send(path, { action: 'research', enabled: true })).statusCode).toBe(200);
    expect(
      (
        await db.query(
          "SELECT id FROM session_inputs WHERE session_id=? AND actor_id='meeting-research'",
          [sessionId]
        )
      ).rows
    ).toHaveLength(1);
    const overview = await host.app.inject({ url: '/api/v1/meeting-research', headers });
    expect(overview.statusCode, overview.body).toBe(200);
    expect(overview.json().items).toEqual([
      expect.objectContaining({ sessionId, status: 'completed', question: '流失原因待查证' })
    ]);
    expect((await host.app.inject({ url: path, headers })).body).not.toContain('_researchDelivery');
    expect(await host.runs!.store.revalidateSessionRun!(runId)).toEqual({ ok: true });
    expect((await send(path, { action: 'research', enabled: false })).statusCode).toBe(200);
    expect(await host.runs!.store.revalidateSessionRun!(runId)).toMatchObject({
      ok: false,
      reason: 'meeting_research_source_changed'
    });
    expect((await db.query('SELECT id FROM identity_accounts')).rows).toHaveLength(0);
  } finally {
    await host?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 60000);

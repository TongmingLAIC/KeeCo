import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

function isolatedHostOptions() {
  const key = randomBytes(32);
  return {
    admissionRuns: true,
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
}

it('assembles shared questions, branching, GenUI and resource routes on an isolated SQLite host and reopens durable surfaces', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-capabilities-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  const config = configSchema.parse({
    personal: {
      dataRoot: root,
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_session_capabilities'
    },
    logging: { level: 'silent' }
  });
  const options = isolatedHostOptions();
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const result = await host!.app.inject({
        method,
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(result.statusCode, result.body).toBe(status);
      return result.json();
    };
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'sessions', [
      'sessions.create',
      'sessions.send',
      'sessions.read'
    ]);
    const me = await call('GET', '/api/v1/me');
    const memoryScope = (await call('GET', '/api/v1/memory/scopes')).scopes.find(
      (s: { kind: string }) => s.kind === 'personal'
    );
    expect(memoryScope.id).toBe(me.ownerId);
    await call('POST', '/api/v1/memory/document', {
      scope: { kind: 'personal', id: memoryScope.id },
      commandId: 'isolated-memory-save',
      memory: { text: '仅自己的长期偏好' },
      enabled: true,
      private: true
    });
    const skill = await call(
      'POST',
      '/api/v1/skill',
      { name: '隔离技能', instruction: '按原始数据计算，不编造。' },
      201
    );
    expect(
      (await call('GET', '/api/v1/skill')).data.find((s: { id: string }) => s.id === skill.id)
        .latestPublicationDigest
    ).toMatch(/^sha256:/);
    const sessionId = newEntityId();
    await host.runtime.context.personalLocalSessions.store.createSession({
      sessionId,
      tenantId: me.scope.tenantId,
      workspaceId: config.runtime.workspaceId,
      ownerType: 'human',
      ownerId: me.scope.userId,
      title: '隔离会话',
      now: new Date()
    });
    const capabilities = (
      await call('GET', '/api/v1/account/permission-activity')
    ).capabilities.map((c: { id: string }) => c.id);
    expect(capabilities).toEqual(
      expect.arrayContaining(['session.question', 'session.resource.read', 'genui.publish'])
    );
    // These aliases use the sessions and files application settings.
    expect(capabilities).not.toContain('session.prompt');
    expect(capabilities).not.toContain('session.attachment.read');
    expect((await call('GET', `/api/v1/sessions/${sessionId}/questions`)).questions).toEqual([]);
    expect(await call('GET', `/api/v1/sessions/${sessionId}/memory`)).toMatchObject({
      text: '',
      revision: 1
    });
    expect(
      await call('POST', `/api/v1/sessions/${sessionId}/memory`, {
        text: '会话自己的任务笔记',
        expectedRevision: 1
      })
    ).toMatchObject({ revision: 2 });
    await call(
      'POST',
      `/api/v1/sessions/${sessionId}/memory`,
      { text: '过期覆盖', expectedRevision: 1 },
      409
    );
    expect((await call('GET', '/api/v1/genui/protocols')).items.length).toBeGreaterThan(0);
    const published = await call(
      'POST',
      `/api/v1/sessions/${sessionId}/surfaces`,
      {
        rendererKey: 'default',
        components: [{ component: 'text', text: 'SQLite 持久界面' }],
        actions: []
      },
      201
    );
    const surfaceId = published.surface.surfaceId;
    expect(surfaceId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await call('GET', `/api/v1/surfaces/${surfaceId}`)).surface).toEqual(published.surface);
    const otherSession = newEntityId();
    await host.runtime.context.personalLocalSessions.store.createSession({
      sessionId: otherSession,
      tenantId: me.scope.tenantId,
      workspaceId: config.runtime.workspaceId,
      ownerType: 'human',
      ownerId: newEntityId(),
      title: '不属于当前用户',
      now: new Date()
    });
    await call('GET', `/api/v1/sessions/${otherSession}/questions`, undefined, 404);
    await call('GET', `/api/v1/sessions/${otherSession}/memory`, undefined, 404);
    await call(
      'POST',
      `/api/v1/sessions/${otherSession}/memory`,
      { text: '不能修改', expectedRevision: 1 },
      409
    );
    await call(
      'POST',
      `/api/v1/sessions/${otherSession}/surfaces`,
      { rendererKey: 'default', components: [{ component: 'text', text: 'denied' }] },
      403
    );
    await host.close();
    host = await startPersonalLocal(config, options);
    expect(
      (await call('GET', `/api/v1/memory/document?kind=personal&id=${memoryScope.id}`)).memory.text
    ).toBe('仅自己的长期偏好');
    expect((await call('GET', `/api/v1/skill/detail?id=${skill.id}`)).latestRevisionId).toBe(
      skill.latestRevisionId
    );
    expect((await call('GET', `/api/v1/surfaces/${surfaceId}`)).surface).toEqual(published.surface);
    const items = await call('GET', `/api/v1/sessions/${sessionId}/items`);
    expect(JSON.stringify(items)).toContain(surfaceId);
    const missing = await host.app.inject({
      url: `/api/v1/surfaces/${surfaceId}`,
      headers: { host: headers.host, origin: headers.origin }
    });
    expect(missing.statusCode).toBe(401);
  } finally {
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 60_000);

it('executes model-generated questions and GenUI through the real SQLite Harness and resumes answered input after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-harness-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let operation = 'session.question';
  const seen: unknown[] = [];
  const wire = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: '隔离会话测试' }, finish_reason: 'stop' }
          ]
        })
      );
      return;
    }
    const messages = JSON.stringify(body.messages);
    const answered = messages.includes('回应：确认继续');
    const hasResult = (body.messages ?? []).some(
      (m: { role: string; content?: unknown }) =>
        m.role === 'tool' &&
        new RegExp(
          `"${operation === 'session.question' ? 'questionId' : 'surfaceId'}"\\s*:\\s*"[0-9a-f-]{36}"`
        ).test(typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
    );
    const tool = callableTools(body).find(
      (t: { function: { name: string; description?: string } }) =>
        t.function.name === operation.replaceAll('.', '_')
    );
    const discover = callableTools(body).find(
      (t: { function: { name: string } }) => t.function.name === 'tools_load'
    );
    const continued = (body.messages ?? []).some(
      (m: { role: string; tool_call_id?: string }) =>
        m.role === 'tool' && m.tool_call_id === 'fixture-after-answer'
    );
    const listFiles = callableTools(body).find(
      (t: { function: { name: string } }) => t.function.name === 'files_list'
    );
    const functionCall =
      answered && operation === 'session.question' && !continued
        ? listFiles
          ? { name: listFiles.function.name, arguments: '{}' }
          : { name: discover!.function.name, arguments: JSON.stringify({ names: ['files.list'] }) }
        : tool && !hasResult && !answered
          ? {
              name: tool.function.name,
              arguments: JSON.stringify(
                operation === 'session.question'
                  ? { question: '是否确认继续？', options: ['确认继续', '暂不继续'] }
                  : {
                      rendererKey: 'default',
                      components: [{ component: 'text', text: '真实 Harness 界面' }],
                      actions: []
                    }
              )
            }
          : operation !== 'none' && !tool && discover && !hasResult && !answered
            ? { name: discover.function.name, arguments: JSON.stringify({ names: [operation] }) }
            : null;
    const delta = functionCall
      ? {
          tool_calls: [
            {
              index: 0,
              id:
                answered && listFiles && !continued
                  ? 'fixture-after-answer'
                  : `fixture-${hasResult ? 'end' : tool ? 'operation' : 'discovery'}`,
              type: 'function',
              function: functionCall
            }
          ]
        }
      : { content: '已按确认继续完成' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: functionCall ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } })}\n\ndata: [DONE]\n\n`
    );
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  const config = configSchema.parse({
    personal: {
      dataRoot: root,
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_question_harness'
    },
    logging: { level: 'silent' }
  });
  const options = isolatedHostOptions();
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-question-harness'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const result = await host!.app.inject({
        method,
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(result.statusCode, result.body).toBe(status);
      return result.json();
    };
    const provider = await call(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'isolated',
        name: '隔离模型',
        baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
        apiKey: 'fixture-only'
      },
      201
    );
    const model = await call(
      'POST',
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: 'fixture',
        name: '隔离模型',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    const me = await call('GET', '/api/v1/me');
    await call('POST', '/api/v1/memory/document', {
      scope: { kind: 'personal', id: me.ownerId },
      commandId: 'model-memory',
      memory: { text: 'MEMORY-OWNER-ONLY-7F2' },
      enabled: true,
      private: true
    });
    const skill = await call(
      'POST',
      '/api/v1/skill',
      { name: '真实技能', instruction: 'SEALED-SKILL-REVISION-ONE-9B4' },
      201
    );
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'sessions', [
      'sessions.create',
      'sessions.send',
      'sessions.read'
    ]);
    const submit = async (text: string, extra: object = {}) => {
      const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
      return call(
        'POST',
        '/api/v1/session-inputs',
        { submissionToken: draft.submissionToken, kind: 'advance', text, ...extra },
        202
      );
    };
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'files', [
      'files.list',
      'files.read'
    ]);
    const questionSession = (await submit('请提问并等待确认')).sessionId;
    await expect
      .poll(
        async () =>
          (await call('GET', `/api/v1/sessions/${questionSession}/questions`)).questions.length,
        { timeout: 20_000 }
      )
      .toBe(1);
    const question = (await call('GET', `/api/v1/sessions/${questionSession}/questions`))
      .questions[0];
    expect(question.question).toBe('是否确认继续？');
    expect(JSON.stringify(seen)).toContain('MEMORY-OWNER-ONLY-7F2');
    // The question commits before its source run settles. Closing mid-settlement
    // cancels the original task and correctly removes continuation authority.
    await expect
      .poll(
        async () => {
          const session = await call('GET', `/api/v1/sessions/${questionSession}`);
          return (await host!.runs!.store.getRun(session.session.mainRunId))?.status;
        },
        { timeout: 20_000 }
      )
      .toBe('succeeded');
    await host.close();
    host = await startPersonalLocal(config, options);
    const answerReceipt = await call(
      'POST',
      `/api/v1/sessions/${questionSession}/questions/${question.questionId}/answers`,
      { answer: '确认继续' }
    );
    expect(answerReceipt.followUpInputId).toBeTruthy();
    const readFileReceipt = async () => {
      const row = (
        await host!.runtime.context.sqliteDatabase.query(
          `SELECT c.run_id,c.receipt FROM agent_call_correlations c JOIN agent_runs r ON r.id=c.run_id
         WHERE r.session_id=? AND c.provider_or_tool='files.list'`,
          [questionSession]
        )
      ).rows[0];
      return row?.receipt
        ? { runId: String(row.run_id), ...JSON.parse(String(row.receipt)) }
        : null;
    };
    await expect.poll(readFileReceipt, { timeout: 20_000 }).toBeTruthy();
    const fileReceipt = await readFileReceipt();
    expect(fileReceipt, JSON.stringify(fileReceipt)).toMatchObject({ outcome: 'succeeded' });
    await expect
      .poll(async () => (await host!.runs!.store.getRun(fileReceipt.runId))?.status, {
        timeout: 20_000
      })
      .toBe('succeeded');
    operation = 'session.surface.publish';
    const surfaceSession = (await submit('生成一个结构化界面')).sessionId;
    await expect
      .poll(
        async () => JSON.stringify(await call('GET', `/api/v1/sessions/${surfaceSession}/items`)),
        { timeout: 10_000 }
      )
      .toContain('真实 Harness 界面');
    operation = 'none';
    const skillSession = (
      await submit('执行选定技能', {
        skills: [{ skillId: skill.id, revisionId: skill.latestRevisionId }]
      })
    ).sessionId;
    await expect
      .poll(
        async () => {
          const session = await call('GET', `/api/v1/sessions/${skillSession}`);
          return (await host!.runs!.store.getRun(session.session.mainRunId))?.status;
        },
        { timeout: 10_000 }
      )
      .toBe('succeeded');
    expect(JSON.stringify(seen)).toContain('SEALED-SKILL-REVISION-ONE-9B4');
    expect(seen.length).toBeGreaterThan(2);
  } finally {
    try {
      await host?.close();
    } finally {
      wire.closeAllConnections();
      await new Promise<void>((done) => wire.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  }
}, 60_000);

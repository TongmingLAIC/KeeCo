import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { meetingToolResultJson } from '../scripts/acceptance/meeting-model.mjs';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { meetingSkillDefinitions } from '../packages/plugins/src/modules/meeting/index.js';

it('refuses direct meeting skill pins and lets the model read the skill and full transcript', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-skill-run-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let failure: unknown;
  let step = 0;
  let skillRead: unknown;
  const pages: Array<{
    items: Array<{ position: number; text: string }>;
    next: object | null;
    through: number;
  }> = [];
  const wire = createServer(async (request, response) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(Buffer.from(part));
      const body = JSON.parse(Buffer.concat(parts).toString());
      let call: { name: string; arguments: string } | undefined;
      if (body.tools?.length) {
        const names = callableTools(body).map(
          (tool: { function: { name: string } }) => tool.function.name
        );
        if (step === 0)
          call = {
            name: 'tools_load',
            arguments: JSON.stringify({ names: ['skill.read', 'meeting.transcript.read'] })
          };
        else if (step === 1)
          call = { name: 'skill_read', arguments: JSON.stringify({ name: 'meeting-actions' }) };
        else {
          const last = body.messages
            .filter((message: { role: string }) => message.role === 'tool')
            .at(-1);
          const page = JSON.parse(meetingToolResultJson(last.content));
          if (step === 2) {
            skillRead = page;
            call = { name: 'meeting_transcript_read', arguments: '{}' };
          } else {
            expect(page.section).toBe('transcript');
            expect(page.through).toBe(85);
            pages.push(page);
            if (page.next)
              call = { name: 'meeting_transcript_read', arguments: JSON.stringify(page.next) };
          }
        }
        if (call) expect(names).toContain(call.name);
        step++;
      }
      const content = '已核对转写 1–85。小林承诺调查配置故障，期限待确认。[转写 1]';
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = call
          ? {
              role: 'assistant',
              tool_calls: [
                { index: 0, id: `meeting-call-${step}`, type: 'function', function: call }
              ]
            }
          : { role: 'assistant', content };
        response.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`
        );
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }]
          })
        );
      }
    } catch (error) {
      failure = error;
      response.writeHead(500);
      response.end('isolated protocol assertion failed');
    }
  });
  await new Promise<void>((resolve) => wire.listen(0, '127.0.0.1', resolve));
  const key = randomBytes(32);
  const config = configSchema.parse({
    personal: {
      dataRoot: join(root, 'data'),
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
      cookieName: 'isolated_meeting_skill'
    },
    logging: { level: 'silent' }
  });
  try {
    host = await startPersonalLocal(config, {
      meetingOrganizeBatchMs: 0,
      admissionRuns: true,
      hostKey: {
        id: 'isolated-meeting-skill',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-meeting-skill', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-meeting'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const response = await host!.app.inject({
        method,
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    };
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'meeting', [
      'meeting.read'
    ]);
    const skills = (await call('GET', '/api/v1/skill')).data;
    const skill = skills.find(
      (item: { key: string }) => item.key === 'builtin.meeting.meeting-actions'
    );
    expect(skill.latestPublicationDigest).toMatch(/^sha256:/);
    const provider = (
      await call(
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'fixture',
          name: '隔离会议模型',
          baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
          apiKey: 'fixture-only'
        },
        201
      )
    ).data;
    const model = (
      await call(
        'POST',
        '/api/v1/models?scope=own',
        {
          providerId: provider.id,
          modelId: 'fixture',
          name: '隔离会议模型',
          upstreamModelId: 'fixture',
          protocol: 'openai.chat'
        },
        201
      )
    ).data;
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.id });
    const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const session = await call(
      'POST',
      '/api/v1/session-inputs',
      { submissionToken: draft.submissionToken, kind: 'context', text: '准备会议原文' },
      200
    );
    const endpoint = `/api/v1/sessions/${session.sessionId}/meeting`;
    await call('POST', endpoint, { action: 'start' });
    for (let position = 1; position <= 85; position++)
      await call('POST', endpoint, {
        action: 'append',
        position,
        elapsedMs: position * 1000,
        text:
          position === 1 ? '小林承诺调查配置故障，期限待确认。' : `会议原始信息第 ${position} 段。`
      });
    await call('POST', endpoint, { action: 'state', status: 'ended', durationMs: 85000 });
    const requestDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const request = {
      submissionToken: requestDraft.submissionToken,
      sessionId: session.sessionId,
      kind: 'advance',
      text: '核对全部会议原文，整理真实承诺；不要创建任务。',
      executionOptions: { taskMode: 'ask' }
    };
    const rejected = await call(
      'POST',
      '/api/v1/session-inputs',
      {
        ...request,
        skills: [{ skillId: skill.id, revisionId: skill.latestRevisionId }]
      },
      422
    );
    expect(rejected.error).toMatchObject({
      code: 'model_admission_refused',
      message: 'skill_selection_unauthorized'
    });
    expect(step).toBe(0);
    const accepted = await call('POST', '/api/v1/session-inputs', request, 202);
    await expect
      .poll(
        async () => {
          if (failure) throw failure;
          const detail = await call('GET', `/api/v1/sessions/${accepted.sessionId}`);
          return (await host!.runs!.store.getRun(detail.session.mainRunId))?.status;
        },
        { timeout: 25000 }
      )
      .toBe('succeeded');
    expect(failure).toBeUndefined();
    expect(pages.map((page) => page.items.length)).toEqual([40, 40, 5]);
    expect(pages.flatMap((page) => page.items.map((item) => item.position))).toEqual(
      Array.from({ length: 85 }, (_, i) => i + 1)
    );
    expect(pages[0]!.items[0]!.text).toContain('小林承诺');
    const instruction = meetingSkillDefinitions.find((item) => item.key === skill.key)!.instruction;
    expect(skillRead).toMatchObject({
      name: 'meeting-actions',
      instructions: [{ revisionId: skill.latestRevisionId, text: instruction }]
    });
    expect((await call('GET', endpoint)).meeting.sources).toHaveLength(85);
  } finally {
    await host?.close();
    wire.closeAllConnections();
    await new Promise<void>((resolve) => wire.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

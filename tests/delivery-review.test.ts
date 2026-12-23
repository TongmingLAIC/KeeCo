import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';

// A check that cannot run lets the Run end, so only the real ledger shows that it does run.
it.each(['agent.finish', 'plain reply'] as const)(
  'returns a wrong document once before the Run ends with %s',
  async (ending) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-delivery-review-')));
    const folder = join(root, 'project');
    await mkdir(folder);
    await writeFile(join(folder, '台账.md'), '客户：鹿原新材\n');
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    const approvals = expectedToolApprovals(['workspace.files.write', 'workspace.files.edit']);
    const reviews: string[] = [];
    let step = 0;
    let failure: unknown;
    const wire = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: '材料' }, finish_reason: 'stop' }]
            })
          );
          return;
        }
        const conversation = JSON.stringify(body.messages);
        const result = String(
          body.messages.findLast((message: { role: string }) => message.role === 'tool')?.content
        );
        let call: { name: string; arguments: string } | undefined;
        let content = '材料已完成。';
        if (conversation.includes('is about to hand over')) {
          reviews.push(conversation);
          content = JSON.stringify({ choice: 'revise', reason: '材料.md：客户应为鹿原新材' });
        } else {
          const finish =
            ending === 'agent.finish'
              ? {
                  name: 'agent_finish',
                  arguments: JSON.stringify({ status: 'completed', summary: '材料已完成。' })
                }
              : undefined;
          if (step === 0)
            call = {
              name: 'tools_load',
              arguments: JSON.stringify({
                names: [
                  'workspace.files.read',
                  'workspace.files.write',
                  'workspace.files.edit',
                  'agent.finish'
                ]
              })
            };
          else if (step === 1)
            call = { name: 'workspace_files_read', arguments: JSON.stringify({ path: '台账.md' }) };
          else if (step === 2)
            call = {
              name: 'workspace_files_write',
              arguments: JSON.stringify({
                path: '材料.md',
                content: '客户：沂原新材\n',
                expectedVersion: 0
              })
            };
          else if (step === 3) call = finish;
          else if (step === 4) {
            expect(conversation).toContain('客户应为鹿原新材');
            call = { name: 'workspace_files_read', arguments: JSON.stringify({ path: '材料.md' }) };
          } else if (step === 5) {
            call = {
              name: 'workspace_files_edit',
              arguments: JSON.stringify({
                path: '材料.md',
                oldString: '沂原',
                newString: '鹿原',
                expectedVersion: Number(/"version":(\d+)/.exec(result)?.[1])
              })
            };
          } else if (step === 6) {
            expect(result).not.toContain('Error');
            call = finish;
          } else throw new Error('unexpected model request');
          approvals.observe(call);
          step++;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = call
          ? {
              role: 'assistant',
              tool_calls: [{ index: 0, id: `delivery-${step}`, type: 'function', function: call }]
            }
          : { role: 'assistant', content };
        for (const choice of [
          { index: 0, delta, finish_reason: null },
          { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }
        ])
          res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
        res.end('data: [DONE]\n\n');
      } catch (error) {
        failure = error;
        res.writeHead(500);
        res.end('fixture assertion failed');
      }
    });
    try {
      await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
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
          cookieName: 'isolated_delivery_review'
        },
        logging: { level: 'silent' }
      });
      const key = randomBytes(32);
      host = await startPersonalLocal(config, {
        admissionRuns: true,
        hostKey: {
          chooseProjectDirectory: async () => folder,
          id: 'isolated-delivery-review',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-delivery-review', key }),
          historical: async () => null,
          close: async () => {}
        }
      });
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'delivery-review' });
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
      const provider = await call(
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'fixture',
          name: 'Delivery fixture',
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
          name: 'Delivery fixture',
          upstreamModelId: 'fixture',
          protocol: 'openai.chat'
        },
        201
      );
      await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
      const { selection } = await call('POST', '/api/v1/projects/local-folder/choose', {});
      const { project } = await call('POST', '/api/v1/projects/local-folder/create', {
        commandKey: 'delivery-folder',
        name: '经营分析会',
        selectionToken: selection.token
      });
      const { sessionId } = await call(
        'POST',
        '/api/v1/sessions',
        { commandKey: 'delivery-session', title: '材料', projectId: project.id },
        201
      );
      const draft = await call('POST', '/api/v1/session-drafts', { sessionId }, 201);
      await call(
        'POST',
        '/api/v1/session-inputs',
        {
          sessionId,
          submissionToken: draft.submissionToken,
          kind: 'advance',
          text: '根据台账准备会议材料。',
          executionOptions: { taskMode: 'execute' }
        },
        202
      );
      for (const deadline = Date.now() + 60_000; ;) {
        if (failure) throw failure;
        const { session } = await call('GET', `/api/v1/sessions/${sessionId}`);
        await approvals.answer(call, session.mainRunId);
        const run = await host.runs!.store.getRun(session.mainRunId);
        if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
          expect(run.status, JSON.stringify(run.failure)).toBe('succeeded');
          break;
        }
        if (Date.now() > deadline) throw new Error(`Run stalled at step ${step}, ${run?.status}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(step).toBe(7);
      expect(reviews).toHaveLength(1);
      for (const part of ['根据台账准备会议材料', '客户：鹿原新材', '客户：沂原新材'])
        expect(reviews[0]).toContain(part);
      expect(await readFile(join(folder, '材料.md'), 'utf8')).toBe('客户：鹿原新材\n');
    } finally {
      await host?.close();
      wire.closeAllConnections();
      await new Promise<void>((done) => wire.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { hasShellSandbox } from '@keeco/execution-plane';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';

// The provider is a deterministic protocol fixture; session admission, permissions,
// native dispatch and the sandbox all use the actual isolated local host.
it.skipIf(!hasShellSandbox()).each(['session-workspace', 'project'] as const)(
  'runs a command in its %s and enforces the folders granted to it',
  async (kind) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-shell-session-')));
    const granted = join(root, 'granted');
    const main = join(root, 'main');
    const source = kind === 'project' ? join(root, 'reference') : granted;
    for (const path of new Set([main, source, granted])) await mkdir(path);
    await writeFile(join(source, 'in.txt'), 'shared');
    let selected = granted;
    let context = '';
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    const approvals = expectedToolApprovals(['shell.run']);
    let step = 0;
    let failure: unknown;
    let scope: { kind: string; id: string } | undefined;
    const wire = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (!body.stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: '命令' }, finish_reason: 'stop' }]
            })
          );
          return;
        }
        if (step === 1) context = JSON.stringify(body.messages);
        const last = body.messages
          .filter((message: { role: string }) => message.role === 'tool')
          .at(-1);
        const text = String(last?.content ?? '');
        const call =
          step === 0
            ? { name: 'tools_load', arguments: JSON.stringify({ names: ['shell.run'] }) }
            : step === 1
              ? {
                  name: 'shell_run',
                  arguments: JSON.stringify({
                    script:
                      `printf kept > note.txt && cp "${source}/in.txt" "${granted}/out.txt" && cat note.txt` +
                      (kind === 'project' ? ` && ! touch "${source}/blocked.txt"` : ''),
                    waitMs: 10_000
                  })
                }
              : undefined;
        if (step === 2) {
          const result = JSON.parse(text.slice(0, text.lastIndexOf('}') + 1));
          expect(result, text).toMatchObject({
            status: 'completed',
            exitCode: 0,
            stdout: { text: 'kept' },
            scope: { kind }
          });
          scope = result.scope;
        }
        approvals.observe(call);
        step++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = call
          ? {
              role: 'assistant',
              tool_calls: [{ index: 0, id: `shell-call-${step}`, type: 'function', function: call }]
            }
          : { role: 'assistant', content: '已完成。' };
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
          cookieName: 'isolated_shell_session'
        },
        logging: { level: 'silent' }
      });
      const key = randomBytes(32);
      host = await startPersonalLocal(config, {
        admissionRuns: true,
        hostKey: {
          chooseProjectDirectory: async () => selected,
          id: 'isolated-shell-session',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-shell-session', key }),
          historical: async () => null,
          close: async () => {}
        }
      });
      const boot = await host.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated-shell-session'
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
      const provider = await call(
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'fixture',
          name: 'Shell fixture',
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
          name: 'Shell fixture',
          upstreamModelId: 'fixture',
          protocol: 'openai.chat'
        },
        201
      );
      await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
      let projectId: string | undefined;
      if (kind === 'project') {
        const choose = async (path: string) => {
          selected = path;
          const { selection } = await call(
            'POST',
            '/api/v1/projects/local-folder/choose',
            path === main ? {} : { purpose: 'auxiliary' }
          );
          return selection.token;
        };
        const { project } = await call('POST', '/api/v1/projects/local-folder/create', {
          commandKey: 'folders-for-command',
          name: 'Project with references',
          selectionToken: await choose(main),
          auxiliaryFolders: [
            { selectionToken: await choose(source), access: 'read' },
            { selectionToken: await choose(granted), access: 'write' }
          ]
        });
        projectId = project.id;
      }
      const { sessionId } = await call(
        'POST',
        '/api/v1/sessions',
        { commandKey: 'granted-folder-session', title: 'Granted folder', projectId },
        201
      );
      if (kind === 'session-workspace') {
        const { selection } = await call('POST', '/api/v1/session-folders/choose', {});
        expect(
          await call('POST', `/api/v1/sessions/${sessionId}/granted-folders`, {
            selectionToken: selection.token,
            access: 'write'
          })
        ).toMatchObject({ folders: [{ path: granted, access: 'write' }] });
      }
      const draft = await call('POST', '/api/v1/session-drafts', { sessionId }, 201);
      const accepted = await call(
        'POST',
        '/api/v1/session-inputs',
        {
          sessionId,
          submissionToken: draft.submissionToken,
          kind: 'advance',
          text: '运行脚本写入 note.txt。',
          executionOptions: { taskMode: 'execute' }
        },
        202
      );
      let progress = Date.now();
      let seen = step;
      for (;;) {
        if (failure) throw failure;
        const session = await call('GET', `/api/v1/sessions/${accepted.sessionId}`);
        const runId = session.session.mainRunId;
        await approvals.answer(call, runId);
        const run = await host.runs!.store.getRun(runId);
        if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
          expect(run.status).toBe('succeeded');
          break;
        }
        if (step !== seen) {
          seen = step;
          progress = Date.now();
        }
        if (Date.now() - progress > 20_000)
          throw new Error(`Shell run stalled at step ${step}, status ${run?.status}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(step).toBe(3);
      const workspaces = join(root, 'data', 'session-workspaces');
      if (kind === 'session-workspace') expect(await readdir(workspaces)).toEqual([scope!.id]);
      const cwd = kind === 'project' ? main : join(workspaces, scope!.id);
      expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('kept');
      expect(await readFile(join(granted, 'out.txt'), 'utf8')).toBe('shared');
      expect(context).toContain(granted);
      const { folders } = await call('GET', `/api/v1/sessions/${sessionId}/granted-folders`);
      if (kind === 'project') {
        expect(context).toContain(source);
        expect(await readdir(source)).toEqual(['in.txt']);
        expect(folders).toEqual([]);
      } else {
        await call('POST', `/api/v1/sessions/${sessionId}/granted-folders/${folders[0].id}/delete`);
      }
      expect(await call('GET', `/api/v1/sessions/${sessionId}/granted-folders`)).toEqual({
        folders: []
      });
    } finally {
      await host?.close();
      wire.closeAllConnections();
      await new Promise<void>((done) => wire.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);

it('ends commands holding a granted folder once it is revoked or narrowed', async () => {
  const { localSessionScopes } = await import('../apps/api/src/local-session-scope.js');
  let current: { path: string; access: 'read' | 'write' }[] = [{ path: '/data', access: 'write' }];
  const resolve = localSessionScopes({
    localFolders: { sessionDirectories: async () => current } as never,
    workspaces: {
      access: async () => ({ id: 'w', revision: 1, path: '/w', validate: async () => {} })
    } as never,
    target: async () => ({ projectId: 'p', lifecycle: 'active' }),
    codingRoot: async () => null,
    sourceFiles: async () => ({})
  });
  const scope = await resolve({ tenantId: 't', userId: 'u' }, 's');
  expect(scope.directories).toEqual([{ path: '/data', access: 'write' }]);
  current = [...current, { path: '/more', access: 'read' }];
  await scope.validate();
  current = [{ path: '/data', access: 'read' }];
  await expect(scope.validate()).rejects.toThrow('session_scope_changed');
  current = [];
  await expect(scope.validate()).rejects.toThrow('session_scope_changed');
});

it('checks inherited project grants independently of explicit session grants', async () => {
  const { localSessionScopes } = await import('../apps/api/src/local-session-scope.js');
  const actor = { tenantId: 'tenant', userId: 'owner' };
  const path = '/resources';
  let project: { id: string; path: string; access: 'read' | 'write' }[] = [
    { id: 'original', path, access: 'write' }
  ];
  const resolve = localSessionScopes({
    localFolders: {
      sessionFolder: async () => null,
      sessionDirectories: async () => [{ path, access: 'read' }],
      projectDirectories: async () => project,
      access: async () => ({ path: '/main', revision: 1, validate: async () => {} })
    } as never,
    workspaces: {} as never,
    codingRoot: async () => 'project',
    target: async () => ({ projectId: 'project', lifecycle: 'active' }),
    sourceFiles: async () => ({})
  });
  const first = await resolve(actor, 'session');
  expect(first.directories).toEqual([{ path, access: 'write' }]);
  await first.validate();
  project = [{ id: 'original', path, access: 'read' }];
  await expect(first.validate()).rejects.toThrow('session_scope_changed');
  const second = await resolve(actor, 'session');
  expect(second.directories).toEqual([{ path, access: 'read' }]);
  project = [{ id: 'replacement', path, access: 'read' }];
  await expect(second.validate()).rejects.toThrow('session_scope_changed');
  project = [];
  expect((await resolve(actor, 'session')).directories).toEqual([{ path, access: 'read' }]);
});

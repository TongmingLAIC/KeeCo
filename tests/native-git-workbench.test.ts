import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';
import { withoutToolReceipt } from './helpers/native-peer-tool.js';

const execute = promisify(execFile);
const capabilities = [
  'git.review',
  'git.index_update',
  'git.commit_staged',
  'git.branch_change',
  'git.conflict_resolve',
  'git.operation'
];
const fileCapabilities = ['workspace.files.read', 'workspace.files.edit'];
type WireCall = { name: string; arguments: string };
type ObservedResult = {
  revision: string;
  executionId: string;
  author: { name: string; email: string };
  kind: string | null;
  conflicts: string[];
  state: string;
  review: { kind: string | null; conflicts: string[] };
  hasMarkers: boolean;
  current: { text: string };
  incoming: { text: string };
  text: string;
  file: { version: number };
};
type WireStep = (result: ObservedResult) => WireCall | void | Promise<WireCall | void>;
const toolCall = (name: string, args: object): WireCall => ({
  name,
  arguments: JSON.stringify(args)
});

// The provider is a deterministic protocol fixture; filesystem, Git, permissions,
// session admission and native dispatch all use the actual isolated local host.
it('routes native Git tools through session ownership, task modes and revision checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-git-'));
  const repository = join(root, 'repository');
  await mkdir(repository);
  let selectedDirectory = repository;
  const git = async (...args: string[]) =>
    (
      await execute('git', args, {
        cwd: repository,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
      })
    ).stdout.trim();
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let mode: 'ask' | 'plan' | 'execute' = 'ask';
  let step = 0;
  const approvals = expectedToolApprovals([
    ...capabilities.filter((id) => id !== 'git.review'),
    'workspace.files.edit',
    'project.process.run',
    'shell.run'
  ]);
  let failure: unknown;
  let committed = '';
  let flow: WireStep[] | undefined;
  let flowTools = [...capabilities, ...fileCapabilities];
  const wire = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { message: { role: 'assistant', content: 'Git 核验' }, finish_reason: 'stop' }
            ]
          })
        );
        return;
      }
      const names = callableTools(body).map(
        (tool: { function: { name: string } }) => tool.function.name
      );
      for (const tool of body.tools ?? []) expect(tool.function.parameters.type).toBe('object');
      const last = body.messages
        .filter((message: { role: string }) => message.role === 'tool')
        .at(-1);
      const result = last
        ? (() => {
            try {
              return JSON.parse(withoutToolReceipt(last.content));
            } catch {
              return String(last.content);
            }
          })()
        : undefined;
      let call: { name: string; arguments: string } | undefined;
      const invoke = (name: string, args: object) => {
        call = { name, arguments: JSON.stringify(args) };
      };
      if (step === 0)
        invoke('tools_load', {
          names: flow ? flowTools : capabilities
        });
      else if (flow) {
        expect(step).toBeLessThanOrEqual(flow.length);
        call = (await flow[step - 1]!(result)) || undefined;
      } else if (mode !== 'execute') {
        for (const capability of capabilities.slice(1))
          expect(names).not.toContain(capability.replaceAll('.', '_'));
        if (step === 1) {
          expect(JSON.stringify(result)).toContain(
            'Only tools currently available for this run can be discovered'
          );
          invoke('tools_load', { names: ['git.review'] });
        } else if (step === 2) invoke('git_review', { view: 'index' });
        else if (step === 3) expect(result.stagePaths).toContain('task.ts');
        else throw new Error('Unexpected read-only continuation');
      } else {
        if (step === 1) invoke('git_review', { view: 'index' });
        else if (step === 2) {
          expect(result.stagePaths).toContain('task.ts');
          // A user edit after observation must invalidate the proposed write.
          await writeFile(join(repository, 'task.ts'), 'export const answer = 43;\n');
          invoke('git_index_update', {
            action: 'stage',
            paths: ['task.ts'],
            expectedRevision: result.revision
          });
        } else if (step === 3) {
          expect(await git('diff', '--cached', '--name-only')).toBe('');
          expect(JSON.stringify(result)).toMatch(/changed|stale|变化|变更/);
          invoke('git_review', { view: 'index' });
        } else if (step === 4)
          invoke('git_index_update', {
            action: 'stage',
            paths: ['task.ts'],
            expectedRevision: result.revision
          });
        else if (step === 5) {
          expect(await git('diff', '--cached', '--name-only')).toBe('task.ts');
          invoke('git_review', { view: 'commit' });
        } else if (step === 6) {
          expect(result.paths).toEqual(['task.ts']);
          invoke('git_commit_staged', {
            expectedRevision: result.revision,
            message: 'Update answer',
            author: result.author
          });
        } else if (step === 7) {
          committed = result.commit;
          expect(committed).toBe(await git('rev-parse', 'HEAD'));
          expect(await git('show', 'HEAD:task.ts')).toBe('export const answer = 43;');
          expect(await git('show', 'HEAD:unrelated.txt')).toBe('original');
          invoke('git_review', { view: 'branches' });
        } else if (step === 8)
          invoke('git_branch_change', {
            action: 'create',
            name: 'codex/verified',
            expectedRevision: result.revision
          });
        else if (step === 9) {
          expect(result.branch, JSON.stringify(result)).toBe('codex/verified');
          invoke('git_review', { view: 'operation' });
        } else if (step === 10) expect(result.kind).toBeNull();
        else throw new Error('Unexpected write continuation');
      }
      if (call) expect(names).toContain(call.name);
      approvals.observe(call);
      step++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [{ index: 0, id: `git-call-${step}`, type: 'function', function: call }]
          }
        : { role: 'assistant', content: '已完成 Git 状态核验。' };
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
    await git('init', '-b', 'main');
    await git('config', 'user.name', 'Isolated Git');
    await git('config', 'user.email', 'git@example.invalid');
    await writeFile(join(repository, 'task.ts'), 'export const answer = 41;\n');
    await writeFile(join(repository, 'unrelated.txt'), 'original\n');
    await git('add', 'task.ts', 'unrelated.txt');
    await git(
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-m',
      'Initial'
    );
    await writeFile(join(repository, 'task.ts'), 'export const answer = 42;\n');
    await writeFile(join(repository, 'unrelated.txt'), 'keep user edit\n');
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
        cookieName: 'isolated_native_git'
      },
      logging: { level: 'silent' }
    });
    const key = randomBytes(32);
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-native-git',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-native-git', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => selectedDirectory
      }
    });
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-native-git'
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
        name: 'Git fixture',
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
        name: 'Git fixture',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'projects', [
      'projects.git',
      'projects.files.read',
      'projects.files.write',
      'projects.execute'
    ]);
    const chosen = await call('POST', '/api/v1/projects/local-folder/choose', {});
    const { project } = await call('POST', '/api/v1/projects/local-folder/create', {
      name: 'Git fixture',
      description: '',
      commandKey: 'isolated-git-project',
      selectionToken: chosen.selection.token
    });
    const waitForRun = async (sessionId: string, allowFailure = false) => {
      let lastStep = step;
      let lastProgress = Date.now();
      for (;;) {
        if (failure) throw failure;
        const session = await call('GET', `/api/v1/sessions/${sessionId}`);
        const runId = session.session.mainRunId;
        await approvals.answer(call, runId);
        const run = await host!.runs!.store.getRun(runId);
        if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
          expect(allowFailure ? ['succeeded', 'failed'] : ['succeeded']).toContain(run.status);
          return runId;
        }
        if (step !== lastStep) {
          lastProgress = Date.now();
          lastStep = step;
        }
        if (Date.now() - lastProgress > 20_000)
          throw new Error(`Git run stalled at step ${step}, status ${run?.status}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const runFlow = async (
      text: string,
      steps: WireStep[],
      sessionId?: string,
      allowFailure = false
    ) => {
      flow = steps;
      step = 0;
      approvals.reset();
      mode = 'execute';
      const draft = await call(
        'POST',
        '/api/v1/session-drafts',
        sessionId ? { sessionId } : {},
        201
      );
      const accepted = await call(
        'POST',
        '/api/v1/session-inputs',
        {
          submissionToken: draft.submissionToken,
          kind: 'advance',
          text,
          ...(sessionId ? { sessionId } : { projectId: project.id }),
          executionOptions: { taskMode: mode }
        },
        202
      );
      const runId = await waitForRun(accepted.sessionId, allowFailure);
      if (!allowFailure) expect(step).toBe(steps.length + 1);
      flow = undefined;
      return runId;
    };
    for (const next of ['ask', 'plan', 'execute'] as const) {
      mode = next;
      step = 0;
      approvals.reset();
      const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
      const accepted = await call(
        'POST',
        '/api/v1/session-inputs',
        {
          submissionToken: draft.submissionToken,
          kind: 'advance',
          text: '核验 Git；仅执行模式允许暂存 task.ts、提交并创建分支，保留其他修改。',
          projectId: project.id,
          executionOptions: { taskMode: mode }
        },
        202
      );
      await waitForRun(accepted.sessionId);
      expect(step).toBe(next === 'execute' ? 11 : 4);
      if (next !== 'execute') {
        expect(await git('diff', '--cached', '--name-only')).toBe('');
        expect(await git('rev-list', '--count', 'HEAD')).toBe('1');
      }
    }
    expect(committed).toBeTruthy();
    expect(await git('branch', '--show-current')).toBe('codex/verified');
    expect(await readFile(join(repository, 'unrelated.txt'), 'utf8')).toBe('keep user edit\n');
    expect(await git('diff', '--name-only')).toBe('unrelated.txt');
    // Start additional isolated histories, retaining the edit verified above.
    await git('add', 'unrelated.txt');
    await git('commit', '-m', 'Preserve fixture edit');
    await writeFile(join(repository, 'untracked.txt'), 'keep untracked\n');
    const commitTask = async (text: string) => {
      await writeFile(join(repository, 'task.ts'), text);
      await git('add', 'task.ts');
      await git('commit', '-m', 'Fixture history');
    };
    const conflict = async (kind: 'merge' | 'rebase', label: string, rounds = 1) => {
      const current = await git('branch', '--show-current');
      await git('switch', '-c', label);
      for (let round = 0; round < rounds; round++) await commitTask(`feature ${label} ${round}\n`);
      await git('switch', current);
      await commitTask(`current ${label}\n`);
      if (kind === 'rebase') await git('switch', label);
      const before = await git('rev-parse', 'HEAD');
      await expect(git(kind, kind === 'rebase' ? current : label)).rejects.toThrow();
      expect(await git('diff', '--name-only', '--diff-filter=U')).toBe('task.ts');
      return before;
    };
    for (const kind of ['merge', 'rebase'] as const) {
      const rounds = kind === 'rebase' ? 2 : 1;
      await conflict(kind, `resolve-${kind}`, rounds);
      for (let round = 0; round < rounds; round++) {
        let conflictRevision = '';
        const content = `resolved ${kind} ${round}\n`;
        const paused = round < rounds - 1;
        await writeFile(
          join(repository, 'task.test.cjs'),
          `const assert = require('node:assert/strict');
const task = require('node:fs').readFileSync('task.ts', 'utf8');
${
  paused
    ? 'assert.match(task, /^<<<<<<< HEAD\\nresolved rebase 0\\n=======\\nfeature resolve-rebase 1\\n>>>>>>> /);'
    : `assert.equal(task, ${JSON.stringify(content)});`
}`
        );
        await runFlow(
          '读取当前 Git 冲突，将 task.ts 编辑为约定解决内容，标记解决并继续当前操作。运行 task.test.cjs 验证当前文件，保留其他文件。',
          [
            () => toolCall('git_review', { view: 'operation' }),
            (result) => {
              expect(result).toMatchObject({ kind, conflicts: ['task.ts'] });
              return toolCall('git_operation', {
                operation: {
                  action: 'continue',
                  expectedRevision: result.revision,
                  author: result.author
                }
              });
            },
            (result) => {
              expect(JSON.stringify(result)).toMatch(/冲突/);
              return toolCall('git_review', { view: 'conflict', path: 'task.ts' });
            },
            (result) => {
              expect(result.hasMarkers).toBe(true);
              expect(result.current.text).toBeTruthy();
              expect(result.incoming.text).toBeTruthy();
              conflictRevision = result.revision;
              return toolCall('git_conflict_resolve', {
                path: 'task.ts',
                expectedRevision: result.revision
              });
            },
            (result) => {
              expect(JSON.stringify(result)).toMatch(/冲突标记/);
              return toolCall('workspace_files_read', { path: 'task.ts' });
            },
            (result) => {
              expect(result.text).toContain('<<<<<<<');
              return toolCall('workspace_files_edit', {
                path: 'task.ts',
                oldString: result.text,
                newString: content,
                expectedVersion: result.file.version
              });
            },
            async () => {
              expect(await readFile(join(repository, 'task.ts'), 'utf8')).toBe(content);
              return toolCall('git_conflict_resolve', {
                path: 'task.ts',
                expectedRevision: conflictRevision
              });
            },
            (result) => {
              expect(JSON.stringify(result)).toMatch(/变化/);
              return toolCall('git_review', { view: 'conflict', path: 'task.ts' });
            },
            (result) => {
              expect(result.hasMarkers).toBe(false);
              return toolCall('git_conflict_resolve', {
                path: 'task.ts',
                expectedRevision: result.revision
              });
            },
            async () => {
              expect(await git('diff', '--name-only', '--diff-filter=U')).toBe('');
              return toolCall('git_review', { view: 'operation' });
            },
            (result) =>
              toolCall('git_operation', {
                operation: {
                  action: 'continue',
                  expectedRevision: result.revision,
                  author: result.author
                }
              }),
            async (result) => {
              expect(result, JSON.stringify(result)).toMatchObject({
                state: paused ? 'paused' : 'complete',
                review: { kind: paused ? kind : null, conflicts: paused ? ['task.ts'] : [] }
              });
              if (!paused) expect(await git('show', 'HEAD:task.ts')).toBe(content.trim());
              expect(await readFile(join(repository, 'untracked.txt'), 'utf8')).toBe(
                'keep untracked\n'
              );
              return toolCall('tools_load', { names: ['project.process.run'] });
            },
            () => toolCall('project_process_run', { command: ['node', '--test', 'task.test.cjs'] }),
            (result) => {
              expect(result, JSON.stringify(result)).toMatchObject({
                status: 'completed',
                sourceCurrent: true,
                result: { exitCode: 0, timedOut: false, canceled: false }
              });
            }
          ]
        );
      }
      const original = await conflict(kind, `abort-${kind}`);
      await runFlow(
        '中止当前 Git 操作，确认丢弃该操作涉及的 task.ts 冲突及其解决编辑，保留无关文件。',
        [
          () => toolCall('git_review', { view: 'operation' }),
          (result) => {
            expect(result.kind).toBe(kind);
            return toolCall('git_operation', {
              operation: { action: 'abort', expectedRevision: result.revision }
            });
          },
          (result) => {
            expect(JSON.stringify(result)).toMatch(/confirmDiscard/);
            return toolCall('git_review', { view: 'operation' });
          },
          async (result) => {
            await writeFile(join(repository, 'task.ts'), 'edit after observation\n');
            return toolCall('git_operation', {
              operation: {
                action: 'abort',
                expectedRevision: result.revision,
                confirmDiscard: true
              }
            });
          },
          async (result) => {
            expect(JSON.stringify(result)).toMatch(/变化/);
            expect(await readFile(join(repository, 'task.ts'), 'utf8')).toBe(
              'edit after observation\n'
            );
            return toolCall('git_review', { view: 'operation' });
          },
          (result) =>
            toolCall('git_operation', {
              operation: {
                action: 'abort',
                expectedRevision: result.revision,
                confirmDiscard: true
              }
            }),
          async (result) => {
            expect(result, JSON.stringify(result)).toMatchObject({
              state: 'complete',
              review: { kind: null }
            });
            expect(await git('rev-parse', 'HEAD')).toBe(original);
            expect(await git('diff', '--name-only')).toBe('');
            expect(await readFile(join(repository, 'untracked.txt'), 'utf8')).toBe(
              'keep untracked\n'
            );
          }
        ]
      );
    }
    if (process.platform === 'darwin') {
      flowTools = ['shell.run', 'shell.wait', 'workspace.files.read'];
      await runFlow('在当前目录执行脚本写入 shell-result.txt，等待完成，再读取文件。', [
        () =>
          toolCall('shell_run', {
            script: 'sleep 0.8; printf shell-verified > shell-result.txt',
            waitMs: 0
          }),
        (result) => {
          expect(result.executionId, JSON.stringify(result)).toBeTruthy();
          return toolCall('shell_wait', { executionId: result.executionId, waitMs: 5000 });
        },
        (result) => {
          expect(result, JSON.stringify(result)).toMatchObject({
            status: 'completed',
            exitCode: 0
          });
          return toolCall('workspace_files_read', { path: 'shell-result.txt' });
        },
        (result) => {
          expect(JSON.stringify(result)).toContain('shell-verified');
        }
      ]);
    }
    selectedDirectory = join(root, 'selected');
    await mkdir(selectedDirectory);
    await execute('git', ['init', '--quiet', selectedDirectory]);
    await writeFile(join(selectedDirectory, 'selected.txt'), 'selected repository\n');
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'projects', [], false);
    const openSelectedRepository = async (commandKey: string) => {
      const { sessionId } = await call(
        'POST',
        '/api/v1/sessions',
        { commandKey, title: 'Temporary repository' },
        201
      );
      const { selection } = await call('POST', '/api/v1/session-folders/choose', {});
      const { folder } = await call('POST', `/api/v1/sessions/${sessionId}/coding-folder`, {
        selectionToken: selection.token
      });
      return { sessionId, folder };
    };
    const standalone = await openSelectedRepository('selected-git-folder');
    flowTools = ['git.review', 'git.index_update'];
    const standaloneRun = await runFlow(
      '只暂存当前选定仓库中的 selected.txt。',
      [
        () => toolCall('git_review', { view: 'index' }),
        (result) => {
          expect(result).toMatchObject({ stagePaths: ['selected.txt'] });
          return toolCall('git_index_update', {
            action: 'stage',
            paths: ['selected.txt'],
            expectedRevision: result.revision
          });
        },
        async () => {
          const staged = await execute('git', ['diff', '--cached', '--name-only'], {
            cwd: selectedDirectory
          });
          expect(staged.stdout.trim()).toBe('selected.txt');
        }
      ],
      standalone.sessionId
    );
    const installed = await call('GET', '/api/v1/standard-plugins/installations');
    const sessions = installed.find(
      (entry: { revision: { packageKey: string } }) =>
        entry.revision.packageKey === '@keeco/plugins/sessions'
    );
    const { rows } = await host.runtime.context.sqliteDatabase.query(
      'SELECT capability, scope_json FROM capability_call_declarations WHERE run_id=? ORDER BY declaration_seq',
      [standaloneRun]
    );
    expect(rows.map((row) => row.capability)).toEqual(flowTools);
    for (const row of rows) {
      const scope = JSON.parse(String(row.scope_json));
      expect(scope.installationId).toBe(sessions.installation.id);
      expect(scope.workspace).toEqual({ rootId: standalone.folder.id, revision: 1 });
    }
    const previous = join(root, 'previous-repository');
    const replacement = join(root, 'replacement-repository');
    await mkdir(replacement);
    await execute('git', ['init', '--quiet', replacement]);
    await writeFile(join(replacement, 'selected.txt'), 'replacement repository\n');
    await execute('git', ['-C', replacement, 'add', 'selected.txt']);
    await runFlow(
      '核对当前仓库后，取消暂存 selected.txt。',
      [
        () => toolCall('git_review', { view: 'index' }),
        async (review) => {
          expect(review).toMatchObject({ unstagePaths: ['selected.txt'] });
          await rename(selectedDirectory, previous);
          await rename(replacement, selectedDirectory);
          return toolCall('git_index_update', {
            action: 'unstage',
            paths: ['selected.txt'],
            expectedRevision: review.revision
          });
        },
        (result) =>
          expect(JSON.stringify(result)).toMatch(
            /拒绝|替换|不可用|变更|denied|changed|failed|unavailable/i
          )
      ],
      (await openSelectedRepository('replaced-git-folder')).sessionId,
      true
    );
    expect(step).toBeGreaterThanOrEqual(3);
    for (const directory of [previous, selectedDirectory]) {
      const staged = await execute('git', ['-C', directory, 'diff', '--cached', '--name-only']);
      expect(staged.stdout.trim()).toBe('selected.txt');
    }
  } finally {
    await host?.close();
    wire.closeAllConnections();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
  // The full sequence contains separate ask/plan/execute, merge/rebase resolution
  // and abort sessions. Keep the per-step 20s stall guard above while allowing
  // their combined runtime plus host setup and cleanup on shared CI hardware.
}, 360000);

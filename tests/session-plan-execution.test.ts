import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { callableToolNames } from '../scripts/acceptance/native-tool-result.mjs';
import { SessionResources } from '@keeco/session';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';

it('submits a plan from a normal Session and pairs the graph result with the initiating tool, without planning for a direct turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plan-session-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let planning = false;
  let workspace: string | undefined;
  let setProjects: (enabled: boolean) => Promise<void>;
  let revoke = false;
  let collaborating = false;
  let memberDelegation: string | undefined;
  let memberRun: string | undefined;
  let file: string;
  let applications: object | undefined;
  const fileText = 'approved evidence 873';
  const rev = 'sha256:' + createHash('sha256').update(fileText).digest('hex');
  const steps: {
    tools: string[];
    messages: { role: string; content?: unknown; tool_call_id?: string }[];
  }[] = [];
  const wire = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '核对资料' }, finish_reason: 'stop' }]
        })
      );
      return;
    }
    const tools = callableToolNames(body);
    steps.push({ tools, messages: body.messages });
    const planTurn =
      planning &&
      !body.messages.some(
        (m: { role: string; content: unknown }) =>
          m.role === 'user' && JSON.stringify(m.content).includes('6 × 7')
      );
    const done = body.messages.some(
      (m: { tool_call_id?: string }) => m.tool_call_id === 'submit-plan'
    );
    const required = [
      'agent.executePlan',
      ...(workspace
        ? ['workspace.files.glob', 'workspace.files.read', 'agent.result', 'session.delegations']
        : [])
    ];
    const loaded = required.every((name) => tools.includes(name.replaceAll('.', '_')));
    let fn;
    let callId: string | undefined;
    const helper =
      collaborating &&
      body.messages.some(
        (m: { role: string; content: unknown }) =>
          m.role === 'user' && JSON.stringify(m.content).includes('独立核对标记')
      );
    const delegated = body.messages.some(
      (m: { tool_call_id?: string }) => m.tool_call_id === 'delegate-member'
    );
    if (collaborating && !helper && !delegated) {
      const loaded = tools.includes('session_delegate');
      callId = loaded ? 'delegate-member' : 'load-member';
      fn = loaded
        ? {
            name: 'session_delegate',
            arguments: JSON.stringify({ task: '独立核对标记', context: { role: '版本复核员' } })
          }
        : { name: 'tools_load', arguments: JSON.stringify({ names: ['session.delegate'] }) };
    }
    if (planTurn && !done && steps.length < 40) {
      if (!loaded) fn = { name: 'tools_load', arguments: JSON.stringify({ names: required }) };
      else {
        const read = (id: string) => ({
          id,
          op: 'session.resource.read',
          args: { resourceId: { input: 'file' }, versionRef: { input: 'rev' } }
        });
        fn = {
          name: 'agent_executePlan',
          arguments: JSON.stringify(
            applications ?? {
              version: 'session-plan/v1',
              title: '并行核对资料与版本',
              inputs: { file, rev },
              steps: [
                {
                  parallel: {
                    content: [
                      read('A'),
                      {
                        ...read('C'),
                        args: {
                          resourceId: { from: 'A.resourceId' },
                          versionRef: { from: 'A.versionRef' }
                        }
                      }
                    ],
                    version: [read('B')],
                    review: [
                      {
                        id: 'D',
                        op: 'session.member.result',
                        args: { delegationId: { literal: memberDelegation } }
                      }
                    ]
                  },
                  join: {
                    mode: 'all',
                    export: {
                      message: 'content.C.text',
                      version: 'version.B.digest',
                      review: 'review.D.result'
                    }
                  }
                },
                read('E')
              ],
              return: ['message', 'version', 'review', 'E.text']
            }
          )
        };
      }
    }
    if (workspace && done) {
      const received = (id: string) =>
        body.messages.some((m: { tool_call_id?: string }) => m.tool_call_id === id);
      if (revoke && !received('read-revoked-plan')) {
        await setProjects(false);
        callId = 'read-revoked-plan';
      } else if (!revoke && !received('read-plan-again')) {
        callId = 'read-plan-again';
      } else if (!revoke && !received('read-stale-plan')) {
        await writeFile(join(root, 'project', 'index.ts'), 'export const answer = 74;');
        callId = 'read-stale-plan';
      }
      if (callId)
        fn = { name: 'agent_result', arguments: JSON.stringify({ callId: 'submit-plan' }) };
      else if (!revoke && !received('list-delegations')) {
        callId = 'list-delegations';
        fn = { name: 'session_delegations', arguments: '{}' };
      }
    }
    const delta = fn
      ? {
          tool_calls: [
            {
              index: 0,
              id: callId ?? (loaded ? 'submit-plan' : 'load-plan'),
              type: 'function',
              function: fn
            }
          ]
        }
      : { content: planTurn ? '已核对' : helper ? '独立结论 47' : collaborating ? '已委派' : '42' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [data, finish_reason] of [
      [delta, null],
      [{}, fn ? 'tool_calls' : 'stop']
    ])
      res.write(
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: data, finish_reason }] }) + '\n\n'
      );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => wire.listen(0, '127.0.0.1', r));
  // Disable the local pump's five-second safety net. The real graph and
  // delegation must advance on committed-work notifications alone.
  const realInterval = globalThis.setInterval;
  const intervals = vi
    .spyOn(globalThis, 'setInterval')
    .mockImplementation((handler, ms, ...args) =>
      realInterval(handler, ms === 5000 ? 3600000 : ms, ...args)
    );
  try {
    const key = randomBytes(32),
      origin = 'http://127.0.0.1';
    const config = configSchema.parse({
      personal: { dataRoot: join(root, 'data') },
      runtime: { maxConcurrentAttempts: 1 },
      artifacts: { directory: join(root, 'files') },
      logging: { level: 'silent' },
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'plan_test' }
    });
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'plan-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'test', key }),
        historical: async () => null,
        chooseProjectDirectory: async () => join(root, 'project'),
        systemRecordActions: async () => ['events.list', 'reminders.list', 'reminders.create'],
        systemRecords: async (request) => {
          if (request.kind !== 'run') return { status: 'access', access: 'granted' };
          if (request.action === 'events.list') return { status: 'records', records: [] };
          if (request.action !== 'reminders.list') throw new Error('unexpected write');
          const next = request.input['cursor'] === '1';
          return {
            status: 'records',
            records: [
              {
                ref: next ? 'second' : 'first',
                title: next ? '待办 0' : '待办 1',
                notes: '',
                completed: false,
                list: '本机',
                priority: 'none',
                recurring: false
              }
            ],
            ...(next ? {} : { cursor: '1' })
          };
        },
        close: async () => {}
      }
    });
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'plan-test' });
    const headers = { host: '127.0.0.1', origin, cookie: 'plan_test=' + boot.token };
    const api = async (url: string, payload?: object) => {
      const r = await host!.app.inject({
        url,
        method: payload ? 'POST' : 'GET',
        headers,
        ...(payload ? { payload } : {})
      });
      expect(r.statusCode, r.body.slice(0, 800)).toBeLessThan(300);
      return r.json();
    };
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'sessions', [
      'sessions.create',
      'sessions.send',
      'sessions.read',
      'sessions.manage'
    ]);
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'files', ['files.read']);
    const grants = (await api('/api/v1/account/permission-activity')).capabilities.filter(
      (c: { id: string }) => ['session.resource.read', 'session.member.result'].includes(c.id)
    );
    expect(grants).toHaveLength(2);
    const provider = await api('/api/v1/model-providers?scope=own', {
      providerKey: 'plan-test',
      name: 'plan-test',
      baseUrl: 'http://127.0.0.1:' + (wire.address() as { port: number }).port + '/v1',
      apiKey: 'fixture'
    });
    const model = await api('/api/v1/models?scope=own', {
      providerId: provider.data.id,
      modelId: 'plan-test',
      upstreamModelId: 'plan-test',
      name: 'plan-test',
      protocol: 'openai.chat'
    });
    await api('/api/self/v1/models/default', { defaultModelId: model.data.id });
    const db = host.runtime.context.sqliteDatabase;
    const turn = async (attachmentId?: string, existing?: string, approvalMode = 'full_access') => {
      const draft = await api('/api/v1/session-drafts', {});
      const { sessionId } = await api('/api/v1/session-inputs', {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        ...(existing ? { sessionId: existing } : {}),
        ...(workspace ? { projectId: workspace } : {}),
        text: workspace
          ? '读取项目里的 TypeScript 文件'
          : attachmentId
            ? '核对两个分支'
            : collaborating
              ? '委派一项复核工作'
              : '6 × 7',
        ...(attachmentId ? { attachmentVersionIds: [attachmentId] } : {}),
        executionOptions: {
          approvalMode,
          taskMode: attachmentId || collaborating || workspace ? 'execute' : 'ask'
        }
      });
      const deadline = Date.now() + 30000;
      let runs;
      do {
        runs = (
          await db.query(
            'SELECT id,status,output,run_role,failure FROM agent_runs WHERE session_id=? ORDER BY created_at',
            [sessionId]
          )
        ).rows;
        if (
          runs.filter(
            (r) =>
              ['root', 'continuation'].includes(String(r.run_role)) &&
              ['succeeded', 'failed', 'canceled'].includes(String(r.status))
          ).length >= (existing ? 2 : 1)
        )
          break;
        await delay(40);
      } while (Date.now() < deadline);
      return { sessionId, runs: runs! };
    };
    const simple = await turn();
    expect(simple.runs).toHaveLength(1);
    expect(simple.runs[0]?.status).toBe('succeeded');
    expect(steps).toHaveLength(1);
    expect(steps[0]!.tools).not.toContain('agent_executePlan');
    collaborating = true;
    const teamwork = await turn();
    const memberDeadline = Date.now() + 15000;
    do {
      const row = (
        await db.query('SELECT id,child_run_id,state FROM session_delegations WHERE session_id=?', [
          teamwork.sessionId
        ])
      ).rows[0];
      if (row?.state === 'settled') {
        memberDelegation = String(row.id);
        memberRun = String(row.child_run_id);
        break;
      }
      await delay(80);
    } while (Date.now() < memberDeadline);
    expect(memberRun, JSON.stringify(teamwork.runs)).toBeTruthy();
    collaborating = false;
    planning = true;
    const form = new FormData();
    form.append('file', new Blob([fileText], { type: 'text/plain' }), 'material.txt');
    const upload = new Request(origin, { method: 'POST', body: form });
    const added = await host.app.inject({
      method: 'POST',
      url: '/api/v1/agent-attachments',
      headers: { ...headers, 'content-type': upload.headers.get('content-type')! },
      payload: Buffer.from(await upload.arrayBuffer())
    });
    expect(added.statusCode, added.body).toBe(201);
    file = 'artifact:' + (added.json().artifactId ?? added.json().id);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = SessionResources.prototype.read;
    const gate = vi.spyOn(SessionResources.prototype, 'read').mockImplementation(async function (
      this: SessionResources,
      ...args
    ) {
      entered.resolve();
      await resume.promise;
      return read.apply(this, args);
    });
    const pending = turn(added.json().id, teamwork.sessionId);
    let task: Awaited<typeof pending>;
    try {
      await Promise.race([
        entered.promise,
        delay(20000).then(() => {
          throw new Error('graph did not reach gate');
        })
      ]);
      // One native lane: both normal conversations must finish while the graph is still held.
      const chats = await Promise.all([turn(), turn()]);
      for (const chat of chats)
        expect(chat.runs[0]).toMatchObject({ status: 'succeeded', output: '42' });
      const unsettled = (
        await db.query(
          "SELECT status FROM agent_runs WHERE session_id=? AND run_role='continuation'",
          [teamwork.sessionId]
        )
      ).rows;
      expect(unsettled[0]?.status).toBe('running');
    } finally {
      resume.resolve();
      task = await pending;
      gate.mockRestore();
    }
    const last = steps.at(-1);
    const toolResults = last?.messages.filter((m) => m.role === 'tool');
    expect(
      task.runs.map((r) => [r.run_role, r.status]),
      JSON.stringify({ runs: task.runs, results: toolResults, tools: last?.tools }).slice(0, 5500)
    ).toEqual([
      ['root', 'succeeded'],
      ['child', 'succeeded'],
      ['continuation', 'succeeded'],
      ['child', 'succeeded']
    ]);
    expect(JSON.stringify(toolResults?.find((m) => m.tool_call_id === 'submit-plan'))).toContain(
      'approved evidence 873'
    );
    const receipt = JSON.stringify(toolResults?.find((m) => m.tool_call_id === 'submit-plan'));
    expect(receipt).toContain('E_text');
    expect(receipt).not.toContain('invalid output');
    expect(receipt).toContain('独立结论 47');
    expect(receipt).toContain(memberRun!);
    const items = await api('/api/v1/sessions/' + task.sessionId + '/items?conversation=1');
    expect(JSON.stringify(items)).toContain('并行核对资料与版本');
    const group = items.items
      .map(
        (item: { payload: { process?: { kind: string; summary: string; status: string } } }) =>
          item.payload.process
      )
      .find(
        (p: { kind: string; status: string } | undefined) =>
          p?.kind === 'session.plan.execution' && p.status === 'succeeded'
      );
    expect(group?.summary).toContain('版本复核员 · Run ' + memberRun);
    expect(group?.summary).toContain('分支 content');
    const child = task.runs.at(-1)!;
    expect((await host.runs!.store.listCalls(String(child.id))).map((c) => c.status)).toEqual(
      Array(5).fill('succeeded')
    );
    const privateRead = await turn(added.json().id);
    expect(privateRead.runs.find((r) => r.run_role === 'child')?.status).toBe('failed');
    const failed = steps.at(-1)?.messages.find((m) => m.tool_call_id === 'submit-plan');
    expect(failed?.content).toContain('session_member_result_unavailable');
    expect(failed?.content).not.toContain('独立结论 47');

    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'calendar', [
      'os.events.list'
    ]);
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'desktop-reminders', [
      'os.reminders.list'
    ]);
    const applicationPlan = {
      version: 'session-plan/v1',
      title: '对照日程与待办',
      inputs: { from: '2026-01-05T00:00:00+08:00', until: '2026-01-12T00:00:00+08:00' },
      steps: [
        {
          parallel: {
            calendar: [
              {
                id: 'A',
                op: 'os_events_list',
                args: { startAt: { input: 'from' }, endAt: { input: 'until' } }
              }
            ],
            todos: [{ id: 'B', op: 'os.reminders.list', args: {} }]
          },
          join: { mode: 'all', export: { events: 'calendar.A.events', todos: 'todos.B.reminders' } }
        }
      ],
      return: ['events', 'todos']
    };
    applications = applicationPlan;
    const planReply = () =>
      JSON.stringify(steps.at(-1)?.messages.find((m) => m.tool_call_id === 'submit-plan'));
    // Neither level interrupts for a plan of reads, and the second page of todos is followed.
    for (const mode of ['on_demand', 'full_access']) {
      const read = await turn(added.json().id, undefined, mode);
      expect(planReply(), JSON.stringify(read.runs)).toContain('待办 0');
      const child = read.runs.find((r) => r.run_role === 'child');
      expect(child?.status).toBe('succeeded');
      const calls = await host.runs!.store.listCalls(String(child!.id));
      expect(calls.map((call) => call.capabilityId).sort()).toEqual([
        'os.events.list',
        'os.reminders.list',
        'os.reminders.list'
      ]);
    }
    applications = {
      ...applicationPlan,
      steps: [
        {
          id: 'C',
          op: 'os.reminders.create',
          args: { title: { literal: '待办 0' } }
        }
      ],
      return: ['C.ref']
    };
    const refused = await turn(added.json().id);
    expect(planReply()).toContain('session_plan_operation_unsupported:os.reminders.create');
    expect(refused.runs).toHaveLength(1);

    await mkdir(join(root, 'project'));
    await writeFile(
      join(root, 'project', 'index.ts'),
      '// test\n'.repeat(85) + 'export const answer = 73;'
    );
    setProjects = (enabled) =>
      setLocalPluginAvailability(
        host!,
        headers,
        boot.owner.ownerId,
        'projects',
        ['projects.files.read'],
        enabled
      );
    await setProjects(true);
    const chosen = await api('/api/v1/projects/local-folder/choose', {});
    const { project } = await api('/api/v1/projects/local-folder/create', {
      name: '分页读取',
      commandKey: 'read-plan',
      selectionToken: chosen.selection.token
    });
    workspace = project.id;
    applications = {
      version: 'session-plan/v1',
      title: '读取项目',
      inputs: {},
      steps: [
        { id: 'G', op: 'workspace.files.glob', args: { pattern: { literal: '*.ts' } } },
        {
          id: 'R',
          op: 'workspace.files.read',
          each: { from: 'G.paths' },
          args: { path: { item: '$' } }
        }
      ],
      return: ['R.items']
    };
    const work = await turn();
    expect(planReply(), JSON.stringify(work.runs)).toContain('export const answer = 73');
    const readback = (id: string) =>
      JSON.stringify(steps.at(-1)?.messages.find((m) => m.tool_call_id === id));
    expect(readback('read-plan-again')).toContain('export const answer = 73');
    expect(readback('read-stale-plan')).toContain('session_plan_result_access_revoked');
    expect(readback('read-stale-plan')).not.toContain('export const answer');
    expect(readback('list-delegations')).toContain('delegations');
    expect(readback('list-delegations')).not.toContain('export const answer');
    const workspaceChild = work.runs.find((r) => r.run_role === 'child');
    expect(workspaceChild?.status).toBe('succeeded');
    const reads = await host.runs!.store.listCalls(String(workspaceChild!.id));
    expect(reads.map((call) => call.capabilityId).sort()).toEqual([
      'workspace.files.glob',
      'workspace.files.read',
      'workspace.files.read'
    ]);
    revoke = true;
    const revoked = await turn();
    expect(planReply()).toContain('export const answer = 74');
    const rootId = String(revoked.runs.find((r) => r.run_role === 'root')!.id);
    const failure = await host.runs!.store.readNativeToolFailure?.(
      rootId,
      'tool:read-revoked-plan'
    );
    expect(failure?.result.content, JSON.stringify(revoked.runs)).toContain(
      'session_plan_result_access_revoked'
    );
    expect(failure?.result.content).not.toContain('export const answer');
  } finally {
    intervals.mockRestore();
    await host?.close();
    wire.closeAllConnections();
    await new Promise<void>((r) => wire.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
}, 90000);

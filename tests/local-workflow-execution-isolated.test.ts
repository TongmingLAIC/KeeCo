import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  WorkflowAuthoringService,
  WorkflowDebugService,
  WorkflowLifecycleService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { workflowDigest } from '../packages/execution-plane/src/harness/workflow-interactions.js';
import {
  baseNode,
  definition,
  edge,
  start,
  end,
  literal
} from './helpers/graph-driver-fixtures.js';

// Actual personal-local host, cookie authentication, existing pumps and shared run/session stores.
// Empty model catalog: these graphs contain data/approval nodes only, never substitute models.
it('personal-local host runs and resumes workflow approvals through its existing Run and session services', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-host-'));
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
  const port = (socket.address() as import('node:net').AddressInfo).port;
  await new Promise<void>((done, reject) =>
    socket.close((error) => (error ? reject(error) : done()))
  );
  const config = configSchema.parse({
    server: { port },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: `http://127.0.0.1:${port}`,
      cookieName: 'isolated_workflow_host'
    },
    logging: { level: 'silent' }
  });
  const launch = () =>
    startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-workflow',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-workflow', key }),
        historical: async () => null,
        close: async () => {}
      }
    });
  let headers: Record<string, string> = {};
  const request = async (url: string, payload?: Record<string, unknown>, expected = 200) => {
    const response = await host!.app.inject({
      method: payload ? 'POST' : 'GET',
      url,
      headers,
      ...(payload ? { payload } : {})
    });
    expect(response.statusCode, response.body).toBe(expected);
    return response.json();
  };
  const eventually = async <T>(
    read: () => Promise<T>,
    accept: (result: T) => boolean
  ): Promise<T> => {
    const until = Date.now() + 30000;
    let result: T;
    do {
      result = await read();
      if (accept(result)) return result;
      await delay(100);
    } while (Date.now() < until);
    throw new Error('Workflow host did not converge: ' + JSON.stringify(result));
  };
  try {
    host = await launch();
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-workflow-host'
    });
    headers = {
      host: `127.0.0.1:${host.port}`,
      origin: `http://127.0.0.1:${host.port}`,
      cookie: `isolated_workflow_host=${boot.token}`
    };
    const actor = { tenantId: boot.owner.tenantId, userId: boot.owner.userId };
    const platform = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
    const authoring = new WorkflowAuthoringService(platform);
    const debug = new WorkflowDebugService(platform);
    const { workflow } = await authoring.createWorkflow({
      tenantId: actor.tenantId,
      actor: actor.userId,
      name: 'Resume my approval',
      spec: definition(
        [
          start(),
          {
            ...baseNode('approval'),
            kind: 'HumanApproval',
            config: {
              humanApproval: {
                policyRef: 'named',
                approverUserIds: [actor.userId],
                approvalMode: 'all',
                timeoutSeconds: 300
              }
            }
          },
          end(),
          { ...end(), id: 'timeout-end' }
        ],
        [
          edge('start', 'approval'),
          edge('approval', 'end'),
          edge('approval', 'timeout-end', 'timeout')
        ]
      )
    });
    const { snapshot } = await debug.createDebugSnapshot({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      actor: actor.userId
    });
    const { revision } = await debug.compileDebugRuntimeRevision({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      snapshotId: snapshot.id,
      actor: actor.userId
    });
    const url = `/api/v1/workflows/debug-runtime-revisions/executions?workflowId=${workflow.id}&workflowDebugRuntimeRevisionId=${revision.id}`;
    const admitted = await request(
      url,
      { payload: 'approval input', deliveryKey: 'debug-once' },
      201
    );
    const executionId = admitted.executionId as string;
    expect(
      (await request(url, { payload: 'approval input', deliveryKey: 'debug-once' })).executionId
    ).toBe(executionId);
    const observationUrl = `/api/runtime/v1/executions/observation?executionID=${executionId}`;
    const pending = await eventually(
      () => request(observationUrl),
      (r) => r.humanTasks.length === 1
    );
    expect(pending.execution.status).toBe('running');
    const task = pending.humanTasks[0];
    const detail = await request(`/api/runtime/v1/executions/detail?executionID=${executionId}`);
    expect(detail.sessionId).toBeTruthy();
    expect(detail.attention).toEqual({ approvals: 1, questions: 0, actionable: 1 });
    expect(pending.execution.attention).toEqual(detail.attention);
    const list = await request('/api/runtime/v1/executions');
    expect(list.items.find((row: { id: string }) => row.id === executionId).attention).toEqual(
      detail.attention
    );
    const sessionId = detail.sessionId as string;
    const before = await host.runtime.context.personalLocalSessions.store.getSession(
      { tenantId: actor.tenantId },
      sessionId
    );
    expect(before?.title).toBe('Resume my approval');
    expect(before?.mainRunId).toBeTruthy();
    await host.close();
    host = undefined;
    host = await launch();
    headers = {
      ...headers,
      host: `127.0.0.1:${host.port}`,
      origin: `http://127.0.0.1:${host.port}`
    };
    const restored = await request(observationUrl);
    expect(restored.humanTasks[0].id).toBe(task.id);
    expect(restored.execution.attention).toEqual(detail.attention);
    expect(restored.humanTasks[0].deadline).toBe(task.deadline);
    expect(
      (await request(`/api/runtime/v1/executions/detail?executionID=${executionId}`)).sessionId
    ).toBe(sessionId);
    const decision = {
      approved: true,
      expectedVersion: task.version,
      decisionKey: 'owner-approved',
      decisionDigest: workflowDigest({ approved: true })
    };
    const decisionUrl = `/api/runtime/v1/human-tasks/decisions?humanTaskID=${task.id}`;
    await request(decisionUrl, decision);
    const finished = await eventually(
      () => request(observationUrl),
      (r) => r.execution.status === 'succeeded' || r.execution.status === 'failed'
    );
    expect(finished.execution.status, JSON.stringify(finished)).toBe('succeeded');
    expect(finished.execution.attention).toEqual({ approvals: 0, questions: 0, actionable: 0 });
    await request(decisionUrl, decision);
    const result = await request(`/api/runtime/v1/executions/result?executionID=${executionId}`);
    expect(result.outputs).toHaveLength(1);
    expect(await host.runs!.store.listCalls(before!.mainRunId!)).toEqual([]);
    const session = await host.runtime.context.personalLocalSessions.store.getSession(
      { tenantId: actor.tenantId },
      sessionId
    );
    expect(session?.mainRunId).toBe(before?.mainRunId);
    const events = await eventually(
      () =>
        host!.runtime.context.personalLocalSessions.store.listEvents(
          { tenantId: actor.tenantId },
          sessionId,
          { limit: 100 }
        ),
      (r) => r.events.some((e) => e.type === 'run.settled')
    );
    expect(events.events.filter((e) => e.type === 'history.user_message')).toHaveLength(1);
    expect(events.events.filter((e) => e.type === 'run.settled')).toHaveLength(1);
    const visible = await request(`/api/v1/sessions/${sessionId}/items`);
    expect(
      visible.items.some(
        (item: { kind: string; payload: unknown }) =>
          item.kind === 'agent_message' && JSON.stringify(item.payload).includes('done')
      )
    ).toBe(true);

    const freshPlatform = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
    const lifecycle = new WorkflowLifecycleService(freshPlatform);
    const { candidate } = await lifecycle.createCandidate({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      actor: actor.userId
    });
    await lifecycle.recordValidation({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      candidateId: candidate.id,
      actor: actor.userId
    });
    const released = await lifecycle.admitCandidate({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      candidateId: candidate.id,
      actor: actor.userId
    });
    const publication = await lifecycle.publishRelease({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      revisionId: released.revision!.id,
      channel: 'stable',
      environmentId: newEntityId(),
      actor: actor.userId
    });
    const production = await request(
      '/api/runtime/v1/executions',
      { runtimeRevisionId: publication.runtimeRevision.id, payload: 'production input' },
      201
    );
    const productionUrl = `/api/runtime/v1/executions/observation?executionID=${production.id}`;
    await eventually(
      () => request(productionUrl),
      (r) => r.humanTasks.length === 1
    );
    await request(
      `/api/runtime/v1/executions/cancel?executionID=${production.id}`,
      {
        executionID: executionId
      },
      400
    );
    await request(`/api/runtime/v1/executions/cancel?executionID=${production.id}`, {});
    const cancelled = await eventually(
      () => request(productionUrl),
      (r) => r.execution.status === 'cancelled'
    );
    expect(cancelled.humanTasks.every((t: { status: string }) => t.status !== 'pending')).toBe(
      true
    );
    const legacyCancel = await request(
      '/api/runtime/v1/executions',
      {
        runtimeRevisionId: publication.runtimeRevision.id,
        payload: 'legacy cancellation'
      },
      201
    );
    await request('/api/runtime/v1/executions/cancel', { executionID: legacyCancel.id });
    await eventually(
      () => request(`/api/runtime/v1/executions/detail?executionID=${legacyCancel.id}`),
      (r) => r.status === 'cancelled'
    );
    const installations = '/api/self/v1/workflow-installations';
    const installed = await request(
      installations,
      {
        workflowId: workflow.id,
        releaseId: publication.release.id
      },
      201
    );
    const oldRun = await request(
      '/api/runtime/v1/executions',
      {
        installationId: installed.id,
        installationVersion: installed.version,
        payload: 'before update'
      },
      201
    );
    const oldUrl = `/api/runtime/v1/executions/observation?executionID=${oldRun.id}`;
    const oldPending = await eventually(
      () => request(oldUrl),
      (r) => r.humanTasks.length === 1
    );
    const freshAuthoring = new WorkflowAuthoringService(freshPlatform);
    const draft = await freshAuthoring.getDraft(actor.tenantId, workflow.id);
    await freshAuthoring.saveDraft({
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      actor: actor.userId,
      expectedVersion: draft.version,
      spec: definition([start(), end(literal('updated result'))], [edge('start', 'end')])
    });
    const target = { tenantId: actor.tenantId, workflowId: workflow.id, actor: actor.userId };
    const nextCandidate = await lifecycle.createCandidate(target);
    await lifecycle.recordValidation({ ...target, candidateId: nextCandidate.candidate.id });
    const nextAdmission = await lifecycle.admitCandidate({
      ...target,
      candidateId: nextCandidate.candidate.id
    });
    const nextPublication = await lifecycle.publishRelease({
      ...target,
      revisionId: nextAdmission.revision!.id,
      channel: 'stable',
      environmentId: newEntityId()
    });
    const updated = await request(`${installations}/${installed.id}/update`, {
      expectedVersion: installed.version,
      releaseId: nextPublication.release.id
    });
    expect(updated.id).toBe(installed.id);
    const newRun = await request(
      '/api/runtime/v1/executions',
      {
        installationId: updated.id,
        installationVersion: updated.version,
        payload: 'after update'
      },
      201
    );
    expect(newRun.runtimeRevisionId).toBe(nextPublication.runtimeRevision.id);
    expect(oldRun.runtimeRevisionId).toBe(publication.runtimeRevision.id);
    const newResult = await eventually(
      () => request(`/api/runtime/v1/executions/observation?executionID=${newRun.id}`),
      (r) => ['succeeded', 'failed'].includes(r.execution.status)
    );
    expect(newResult.execution.status).toBe('succeeded');
    const oldTask = oldPending.humanTasks[0];
    await request(`/api/runtime/v1/human-tasks/decisions?humanTaskID=${oldTask.id}`, {
      expectedVersion: oldTask.version,
      approved: true,
      decisionKey: 'approve-before-installation-update',
      decisionDigest: workflowDigest({ approved: true })
    });
    const oldResult = await eventually(
      () => request(oldUrl),
      (r) => ['succeeded', 'failed'].includes(r.execution.status)
    );
    expect(oldResult.execution.status).toBe('succeeded');
    expect(oldResult.execution.runtimeRevisionId).toBe(publication.runtimeRevision.id);
    for (const [id, text] of [
      [oldRun.id, 'done'],
      [newRun.id, 'updated result']
    ]) {
      const detail = await request(`/api/runtime/v1/executions/detail?executionID=${id}`);
      await eventually(
        () => request(`/api/v1/sessions/${detail.sessionId}/items`),
        (result) =>
          result.items.some(
            (item: { kind: string; payload: unknown }) =>
              item.kind === 'agent_message' && JSON.stringify(item.payload).includes(text)
          )
      );
    }
    const unauthenticated = await host.app.inject({
      url: '/api/runtime/v1/executions',
      headers: { host: headers.host!, origin: headers.origin! }
    });
    expect(unauthenticated.statusCode).toBe(401);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 180000);

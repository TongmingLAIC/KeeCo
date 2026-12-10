import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAutomationStore,
  createAutomationPlugin,
  createAutomationCreatorPlugin,
  createSessionAutomationTools,
  automationCreatorNativeTools,
  automationUpdateSchema,
  AutomationError,
  type AutomationPluginOptions,
  type AutomationTask
} from '@keeco/automation';
import { registerAutomationRoutes } from '@keeco/automation/server';
import { createSessionApprovalPolicy } from '@keeco/execution-plane';
import { isJsonValue } from '../packages/harness/src/runtime/values.js';

async function fixture(authorize?: AutomationPluginOptions['authorize'], now = () => new Date()) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-management-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const store = await openSqliteAutomationStore(db, { now });
  const ctx = new Context();
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const agentId = newEntityId();
  const runtime = ctx.plugin(
    createAutomationPlugin({
      store,
      ...(authorize ? { authorize } : {}),
      autoPoll: false,
      now,
      execution: {
        prepare: async () => ({}),
        start: async () => ({ executionId: newEntityId() }),
        poll: async () => ({ status: 'running' })
      } as never
    })
  );
  await runtime;
  const tools = createSessionAutomationTools({
    service: () => ctx.get('automation') ?? null,
    workspaceId: actor.tenantId,
    lifecycle: {
      listInstallations: async () => [{ agentId, status: 'installed' }],
      resolveInstalledConfig: async () => ({
        installation: { id: newEntityId() },
        canonicalSpec: { metadata: { name: '执行助手' } }
      })
    } as never,
    resolver: { resolveForSubmission: async () => ({ ok: true, binding: { tools: [] } }) } as never
  });
  const creator = ctx.plugin(createAutomationCreatorPlugin({ port: () => tools }));
  await creator;
  const app = Fastify();
  registerAutomationRoutes(app, {
    currentService: () => ctx.get('automation') ?? null,
    resolveActor: (request) =>
      request.headers['x-actor'] === 'other'
        ? { ...actor, userId: newEntityId() }
        : request.headers['x-actor'] === 'anonymous'
          ? null
          : actor
  });
  const definition = {
    name: '每日汇总',
    prompt: '汇总当前项目',
    agentId,
    schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
    enabled: true,
    permission: 'request_approval'
  };
  return {
    actor,
    app,
    store,
    ctx,
    tools,
    runtime,
    creator,
    definition,
    async close() {
      await app.close();
      await creator.dispose();
      await runtime.dispose();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

describe('unified automation management', () => {
  it('returns lossless JSON through native tools on the first committed write and replay', async () => {
    const f = await fixture();
    try {
      const native = automationCreatorNativeTools(() => f.ctx.automationCreator);
      const run = {
        id: newEntityId(),
        input: {
          principal: { tenantId: f.actor.tenantId, subject: { kind: 'user', id: f.actor.userId } },
          sessionContext: { sessionId: newEntityId() }
        }
      } as never;
      const call = async (operation: string, input: Record<string, unknown>, callId: string) => {
        const tool = native.find((entry) => entry.id === `automation.${operation}`)!;
        const result = await tool.run(input, run, undefined, { callId });
        expect(isJsonValue(result), operation).toBe(true);
        return result;
      };
      const { enabled: _enabled, permission: _permission, ...input } = f.definition;
      const first = await call('create', { task: input }, 'create');
      const replay = await call('create', { task: input }, 'create');
      expect(replay).toEqual(first);
      expect(await f.store.list(f.actor)).toHaveLength(1);
      let task = first.task as AutomationTask;
      await call('guide', {}, 'guide');
      await call('catalog', {}, 'catalog');
      await call('list', {}, 'list');
      await call('get', { taskId: task.id }, 'get');
      const updated = await call(
        'update',
        {
          taskId: task.id,
          expectedDefinitionDigest: task.definitionDigest,
          changes: { name: '已更新' }
        },
        'update'
      );
      task = updated.task as AutomationTask;
      const target = { taskId: task.id, expectedDefinitionDigest: task.definitionDigest };
      await call('pause', target, 'pause');
      await call('resume', target, 'resume');
      await call('runs', { taskId: task.id }, 'runs');
      await call('delete', target, 'delete');
    } finally {
      await f.close();
    }
  });
  it('shares manual and conversation operations, keeps receipts and rejects stale confirmed changes', async () => {
    const f = await fixture();
    try {
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks',
        payload: { ...f.definition, idempotencyKey: 'manual-create' }
      });
      expect(response.statusCode, response.body).toBe(200);
      let task = response.json<AutomationTask>();
      expect(task.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect((await f.tools.get(f.actor, { taskId: task.id })).task).toEqual(task);
      const changes = {
        taskId: task.id,
        expectedDefinitionDigest: task.definitionDigest,
        changes: { prompt: '只汇总过去一天' }
      };
      task = (await f.tools.update(f.actor, changes, 'update-once')).task;
      expect(task.prompt).toBe('只汇总过去一天');
      expect(task.agentId).toBe(f.definition.agentId);
      expect(task.source).toBe('manual');
      expect((await f.tools.update(f.actor, changes, 'update-once')).task).toEqual(task);
      await expect(f.tools.update(f.actor, changes, 'stale-update')).rejects.toMatchObject({
        code: 'automation_definition_conflict'
      });
      const target = { taskId: task.id, expectedDefinitionDigest: task.definitionDigest };
      expect((await f.tools.pause(f.actor, target, 'pause')).task.enabled).toBe(false);
      expect((await f.tools.resume(f.actor, target, 'resume')).task.enabled).toBe(true);
      const staleDelete = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks/delete',
        payload: { id: task.id, expectedDefinitionDigest: 'old' }
      });
      expect(staleDelete.statusCode).toBe(409);
      expect(await f.tools.delete(f.actor, target)).toMatchObject({
        deleted: true,
        historyRetained: true
      });
      expect(await f.tools.delete(f.actor, target)).toMatchObject({ deleted: true });
      expect((await f.tools.list(f.actor)).tasks).toEqual([]);
      expect(await f.tools.runs(f.actor, { taskId: task.id })).toMatchObject({ runs: [] });
    } finally {
      await f.close();
    }
  });

  it('creates through the mounted Creator, prevents authority injection, and scopes every read and mutation', async () => {
    const f = await fixture();
    try {
      const { enabled: _enabled, permission: _permission, ...input } = f.definition;
      const result = await f.ctx.automationCreator.invoke(
        'create',
        f.actor,
        { task: input },
        'run:call'
      );
      const task = result.task as AutomationTask;
      expect(
        (await f.app.inject({ method: 'GET', url: '/api/v1/automation-tasks' })).json().data
      ).toHaveLength(1);
      expect(
        automationUpdateSchema.safeParse({
          taskId: task.id,
          expectedDefinitionDigest: task.definitionDigest,
          changes: { permission: 'full_access' }
        }).success
      ).toBe(false);
      const other = { ...f.actor, userId: newEntityId() };
      for (const operation of ['get', 'update', 'pause', 'resume', 'delete'] as const) {
        await expect(
          f.tools[operation](
            other,
            {
              taskId: task.id,
              ...(operation === 'get' ? {} : { expectedDefinitionDigest: task.definitionDigest }),
              ...(operation === 'update' ? { changes: { name: '入侵' } } : {})
            },
            'other'
          )
        ).rejects.toMatchObject({ status: 404 });
      }
      expect(await f.tools.list(other)).toMatchObject({ tasks: [] });
      expect(await f.tools.runs(other, {})).toMatchObject({ runs: [] });
      expect(
        (
          await f.app.inject({
            method: 'GET',
            url: '/api/v1/automation-tasks',
            headers: { 'x-actor': 'anonymous' }
          })
        ).statusCode
      ).toBe(401);
      await f.runtime.dispose();
      expect(
        (await f.app.inject({ method: 'GET', url: '/api/v1/automation-tasks' })).statusCode
      ).toBe(503);
      await expect(f.tools.list(f.actor)).rejects.toThrow('automation_unavailable');
    } finally {
      await f.close();
    }
  });

  it('checks manual write authorization and rejects expired one-shot schedules before persistence', async () => {
    const f = await fixture(async () => {
      throw new AutomationError('automation_agent_unavailable', 403, '执行智能体不可用');
    });
    try {
      const denied = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks',
        payload: f.definition
      });
      expect(denied.statusCode).toBe(403);
      expect(await f.store.list(f.actor)).toEqual([]);
      const saved = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks',
        payload: { ...f.definition, enabled: false }
      });
      expect(saved.statusCode).toBe(200);
      const task = saved.json<AutomationTask>();
      const enable = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks/enablement',
        payload: { id: task.id, enabled: true, expectedDefinitionDigest: task.definitionDigest }
      });
      expect(enable.statusCode).toBe(403);
      expect((await f.store.get(f.actor, task.id)).enabled).toBe(false);
      const expired = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks',
        payload: {
          ...f.definition,
          schedule: { kind: 'once', runAt: '2000-01-01T00:00:00Z', timezone: 'UTC' }
        }
      });
      expect(expired.statusCode).toBe(409);
      expect(expired.json().error.code).toBe('automation_schedule_exhausted');
    } finally {
      await f.close();
    }
  });

  it('accepts an overdue display-zone edit and keeps the queued one-shot on a retry', async () => {
    let now = new Date('2026-10-01T00:00:00Z');
    const f = await fixture(undefined, () => now);
    try {
      const runAt = '2026-10-01T01:00:00.000Z';
      const schedule = { kind: 'once', runAt, timezone: 'UTC' };
      const created = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks',
        payload: { ...f.definition, schedule }
      });
      expect(created.statusCode).toBe(200);
      const { id, definitionDigest } = created.json<AutomationTask>();
      now = new Date('2026-10-02T00:00:00Z');
      const update = (zone: string, instant: string, key: string) =>
        f.app.inject({
          method: 'POST',
          url: '/api/v1/automation-tasks/update',
          payload: {
            id,
            schedule: { ...schedule, runAt: instant, timezone: zone },
            expectedDefinitionDigest: definitionDigest,
            patchFields: ['schedule'],
            idempotencyKey: key
          }
        });
      const moved = await update('UTC', '2026-10-01T02:00:00Z', 'past');
      expect(moved.json().error.code).toBe('automation_schedule_exhausted');
      const edit = () => update('Asia/Shanghai', '2026-10-01T09:00:00+08:00', 'zone');
      expect((await edit()).json()).toMatchObject({ enabled: true, nextDueAt: runAt });
      expect(await f.store.materializeDue()).toBe(1);
      expect((await edit()).json()).toMatchObject({ enabled: false, nextDueAt: null });
      const enable = await f.app.inject({
        method: 'POST',
        url: '/api/v1/automation-tasks/enablement',
        payload: { id, enabled: true }
      });
      expect(enable.json().error.code).toBe('automation_schedule_exhausted');
      expect(await f.store.materializeDue()).toBe(0);
      expect((await f.store.claim())?.run.scheduledAt).toBe(runAt);
    } finally {
      await f.close();
    }
  });

  it('does not waive concrete mutations as session-owned work', async () => {
    const policy = createSessionApprovalPolicy({ createdInSession: async () => true });
    for (const capabilityId of [
      'automation.create',
      'automation.update',
      'automation.pause',
      'automation.resume',
      'automation.delete'
    ]) {
      expect(
        await policy.waiver({
          runId: newEntityId(),
          tenantId: newEntityId(),
          mode: 'on_demand',
          capabilityId,
          arguments: {}
        })
      ).toBeNull();
    }
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  AutomationAdmissionRefused,
  AutomationDispatcher,
  openSqliteAutomationStore,
  automationRunNotifier,
  type AutomationRunSettled
} from '@keeco/automation';
import { newEntityId } from '@keeco/ids';

/**
 * 2026-11 自动化设计「完成后通知」: a task opting in via notifyOnCompletion
 * reports its settled runs to the composition notify sink — best-effort after
 * the durable outcome, never failing the run it reports on.
 */
it('notifies the owner sink after settled runs and survives a throwing sink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-notify-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-11-13T00:00:00Z');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const store = await openSqliteAutomationStore(db, { now: () => now });
  const settled: AutomationRunSettled[] = [];
  const sink = {
    create: async (input: { sourceKey?: string; title: string }) => {
      settled.push(JSON.parse(JSON.stringify(current)) as AutomationRunSettled);
      if (throwing) throw new Error('notification transport down');
      return input;
    }
  };
  let current: AutomationRunSettled = undefined as unknown as AutomationRunSettled;
  let throwing = false;
  const admitted = new Map<string, string>();
  const refused = new Set<string>();
  const execution = {
    prepare: async () => ({}),
    find: async (work: { run: { id: string } }) => admitted.get(work.run.id) ?? null,
    start: async (work: { run: { id: string }; input: { name: string } }) => {
      if (refused.has(work.input.name))
        throw new AutomationAdmissionRefused('automation_agent_required');
      const id = newEntityId();
      admitted.set(work.run.id, id);
      return id;
    },
    outcome: async (work: { run: { id: string } }) =>
      admitted.has(work.run.id) ? { status: 'succeeded' as const } : null
  };
  const dispatcher = new AutomationDispatcher(store, execution, {
    batchSize: 1,
    retryMs: 1,
    onRunSettled: async (event) => {
      current = event;
      await sink.create({
        sourceKey: 'automation-run:' + event.run.id,
        title: event.status === 'succeeded' ? '自动化任务已完成' : '自动化任务执行失败'
      });
    }
  });
  try {
    const notifyTask = await store.write(actor, {
      name: 'Notify me',
      prompt: 'Report the settled outcome.',
      agentId: newEntityId(),
      notifyOnCompletion: true,
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-11-13T00:01:00Z' }
    });
    // The contract round-trips the notify flag with the definition.
    expect(notifyTask.notifyOnCompletion).toBe(true);
    const quietTask = await store.write(actor, {
      name: 'Stay quiet',
      prompt: 'No notification.',
      agentId: newEntityId(),
      notifyOnCompletion: false,
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-11-13T00:01:00Z' }
    });
    expect(quietTask.notifyOnCompletion).toBe(false);
    await store.write(
      actor,
      { notifyOnCompletion: true, patchFields: ['notifyOnCompletion'] },
      quietTask.id
    );
    expect((await store.get(actor, quietTask.id)).notifyOnCompletion).toBe(true);
    await store.write(
      actor,
      { notifyOnCompletion: false, patchFields: ['notifyOnCompletion'] },
      quietTask.id
    );

    now = new Date('2026-11-13T00:01:00Z');
    await dispatcher.runOnce(); // claim + admit Notify me
    await dispatcher.runOnce(); // outcome → succeeded → notify
    await dispatcher.runOnce(); // claim + admit Stay quiet
    await dispatcher.runOnce(); // outcome → succeeded, flag back off → silent

    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      input: { name: 'Notify me', notifyOnCompletion: true },
      run: {
        taskId: notifyTask.id,
        tenantId: actor.tenantId,
        ownerUserId: actor.userId
      },
      status: 'succeeded'
    });
    expect((await store.listRuns(actor, notifyTask.id))[0]?.status).toBe('succeeded');

    // A refusal settles the run as failed and the notify reports the reason.
    refused.add('Refused');
    const refusedTask = await store.write(actor, {
      name: 'Refused',
      prompt: 'Admission will be refused.',
      agentId: newEntityId(),
      notifyOnCompletion: true,
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-11-13T00:02:00Z' }
    });
    now = new Date('2026-11-13T00:02:00Z');
    await dispatcher.runOnce(); // claim, prepare, start refuses → failed + notify
    expect(settled).toHaveLength(2);
    expect(settled[1]).toMatchObject({
      status: 'failed',
      reason: 'automation_agent_required'
    });
    expect((await store.listRuns(actor, refusedTask.id))[0]?.status).toBe('failed');

    // A transport failure never turns a settled success into a dispatch error.
    throwing = true;
    const flakyTask = await store.write(actor, {
      name: 'Flaky sink',
      prompt: 'The sink will throw.',
      agentId: newEntityId(),
      notifyOnCompletion: true,
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-11-13T00:03:00Z' }
    });
    now = new Date('2026-11-13T00:03:00Z');
    await dispatcher.runOnce(); // claim + admit
    await expect(dispatcher.runOnce()).resolves.toBeUndefined(); // settle + swallowed notify error
    expect((await store.listRuns(actor, flakyTask.id))[0]?.status).toBe('succeeded');
  } finally {
    await dispatcher.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('notifies only after the current lease settles an occurrence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-automation-lease-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  let now = new Date('2026-11-13T00:00:00Z');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const store = await openSqliteAutomationStore(db, { now: () => now });
  const notifications: string[] = [];
  const dispatcher = new AutomationDispatcher(
    store,
    {
      find: async () => null,
      prepare: async () => ({}),
      start: async (work) => {
        if (work.attempts === 1) {
          now = new Date(now.getTime() + 121_000);
          throw new AutomationAdmissionRefused('automation_agent_required');
        }
        return newEntityId();
      },
      outcome: async (work) => {
        if (work.attempts === 3) now = new Date(now.getTime() + 121_000);
        return { status: 'succeeded' };
      }
    },
    {
      batchSize: 1,
      onRunSettled: ({ status }) => {
        notifications.push(status);
      }
    }
  );
  try {
    await store.write(actor, {
      name: 'Lease recovery',
      prompt: 'Report the outcome.',
      agentId: newEntityId(),
      notifyOnCompletion: true,
      enabled: true,
      schedule: { kind: 'once', runAt: '2026-11-13T00:01:00Z' }
    });
    now = new Date('2026-11-13T00:01:00Z');
    for (const status of ['pending', 'running', 'running', 'succeeded']) {
      await dispatcher.runOnce();
      expect((await store.listRuns(actor))[0]?.status).toBe(status);
      expect(notifications).toEqual(status === 'succeeded' ? ['succeeded'] : []);
    }
  } finally {
    await dispatcher.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('reports the run time in the schedule timezone rather than the server timezone', async () => {
  const bodies: string[] = [];
  const notify = automationRunNotifier({
    create: async (input: { body: string }) => {
      bodies.push(input.body);
      return input;
    }
  });
  const definition = {
    name: '每日简报',
    prompt: 'Summarise the day.',
    agentId: newEntityId(),
    notifyOnCompletion: true,
    enabled: true,
    schedule: { kind: 'daily', time: '09:00', timezone: 'America/New_York' }
  };
  const run = {
    id: newEntityId(),
    taskId: newEntityId(),
    tenantId: newEntityId(),
    ownerUserId: newEntityId(),
    // 09:00 in the task's timezone; this suite runs with the clock at UTC+8.
    scheduledAt: '2026-11-26T14:00:00Z'
  };
  await notify({
    input: definition,
    run,
    status: 'succeeded',
    reason: null
  } as unknown as AutomationRunSettled);
  expect(bodies).toEqual(['「每日简报」已于 2026/11/26 09:00:00 完成，可查看运行结果。']);
});

it('names a failed run reason in the notification body instead of the raw code', async () => {
  const bodies: string[] = [];
  const notify = automationRunNotifier({
    create: async (input: { body: string }) => {
      bodies.push(input.body);
      return input;
    }
  });
  const definition = {
    name: '每日简报',
    prompt: 'Summarise the day.',
    agentId: newEntityId(),
    notifyOnCompletion: true,
    enabled: true,
    schedule: { kind: 'daily', time: '09:00', timezone: 'America/New_York' }
  };
  const run = {
    id: newEntityId(),
    taskId: newEntityId(),
    tenantId: newEntityId(),
    ownerUserId: newEntityId(),
    scheduledAt: '2026-11-26T14:00:00Z'
  };
  await notify({
    input: definition,
    run,
    status: 'failed',
    reason: 'automation_agent_required'
  } as unknown as AutomationRunSettled);
  expect(bodies).toEqual([
    '「每日简报」于 2026/11/26 09:00:00 执行失败（启用前请选择智能体或插件方案。），可查看运行记录处理。'
  ]);
});

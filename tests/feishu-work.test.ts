import { DatabaseSync } from 'node:sqlite';
import { setImmediate as settle } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { feishuWorkSettingsSchema, type FeishuWorkRecord } from '@keeco/contracts';
import {
  OwnerItems,
  ownerItemSignals,
  ownerItemsDueSignal,
  ownerItemTables
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import { sqliteEngine } from '@keeco/storage/driver';
import { FeishuWork } from '../apps/api/src/feishu-work.js';
import { WorkStore, workTable, workRunsTable } from '../apps/api/src/feishu-work-store.js';
import { WorkSourceError } from '../apps/api/src/personal/feishu-work-reader-authority.js';
import { residentAgentsTable, residentAgentStore } from '../apps/api/src/resident-agent-store.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

type Options = ConstructorParameters<typeof FeishuWork>[0];
const actor = { tenantId: newEntityId(), ownerId: newEntityId(), userId: newEntityId() };
const settings = feishuWorkSettingsSchema.parse({
  installationId: newEntityId(),
  connectionId: newEntityId(),
  chatIds: ['oc_group'],
  mail: 'inbox',
  approvals: true,
  purchase: {
    connectionId: newEntityId(),
    definitionCode: 'purchase',
    orderField: 'po',
    amountField: 'total',
    spreadsheetToken: 'budget',
    range: 'sheet!A2:D50'
  },
  timezone: 'Asia/Shanghai',
  briefTime: '08:30',
  leadMinutes: 120,
  notify: true,
  modelId: 'model'
});
const at = (time: string) => new Date('2026-12-21T' + time + ':00+08:00').toISOString();
const chat: FeishuWorkRecord = {
  source: 'chat',
  scope: 'oc_group',
  id: 'om_msg',
  text: '请核实 PO-317',
  at: at('08:10')
};
const mail: FeishuWorkRecord = {
  source: 'mail',
  scope: 'INBOX',
  id: 'letter',
  title: 'PO-317 报价',
  text: '报价今天 16:00 到期。',
  at: at('08:15')
};
const task: FeishuWorkRecord = {
  source: 'approval',
  id: 'task',
  scope: 'instance',
  instanceCode: 'instance',
  definitionCode: 'purchase',
  mine: true,
  status: 'PENDING',
  text: '采购申请',
  at: at('09:05'),
  form: JSON.stringify([
    { id: 'po', type: 'input', value: 'PO-317' },
    { id: 'total', type: 'amount', value: 128000 }
  ]),
  budget: [['PO-317', '120000', 'CNY', '含税可用未扣本单']]
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.useRealTimers();
});

async function open() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at('08:15'));
  const db = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  cleanup.push(() => db.close());
  const engine = sqliteEngine(db);
  for (const table of [residentAgentsTable, workTable, workRunsTable, ...ownerItemTables])
    for (const sql of engine.createTable(table)) await engine.query(sql);
  const homeId = newEntityId();
  await engine.query(
    `INSERT INTO resident_agents
    (id,tenant_id,owner_id,owner_user_id,package_key,package_version,agent_id,installation_id,home_session_id,status)
    VALUES (?,?,?,?,'kee','1',?,?,?,'active')`,
    [
      homeId,
      actor.tenantId,
      actor.ownerId,
      actor.userId,
      newEntityId(),
      newEntityId(),
      newEntityId()
    ]
  );
  const homes = residentAgentStore(engine);
  const items = new OwnerItems(engine);
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const store = new WorkStore(engine, async () => box);
  const signal = ownerItemSignals(items, (scope) => store.managedItemIds(scope))[
    ownerItemsDueSignal
  ]!;
  const reminders = () => signal.read(actor, new Date(), 'current');
  const source = { records: [chat, mail], granted: true, complete: true };
  const verify = vi.fn<Options['reader']['verify']>(async () => {
    if (!source.granted) throw new WorkSourceError('读取授权已撤销');
  });
  const read = vi.fn<Options['reader']['read']>(async (s, o) => {
    await o.revalidate();
    await verify(s, o.actor, o.signal, o.cursors);
    const checkedAt = o.now.toISOString();
    return {
      records: structuredClone(source.records),
      coverage: [
        {
          source: '飞书',
          checkedAt,
          read: source.records.length,
          complete: source.complete,
          gaps: source.complete ? [] : ['未读完']
        }
      ],
      cursors: { userIdentity: 'user', appIdentity: 'app', chat: checkedAt }
    };
  });
  const create = vi.fn<NonNullable<Options['notify']>['create']>(async () => {});
  const generate = vi.fn<Options['generate']>(async (_a, _m, _p, _id, _signal, revalidate) => {
    await revalidate();
    return JSON.stringify({
      notes: [
        { ref: 'e1', kind: 'request', quote: mail.text },
        { ref: 'e2', kind: 'request', quote: chat.text }
      ]
    });
  });
  const start = (delivery = true) => {
    const service = new FeishuWork({
      actor: async () => actor,
      home: (a) => homes.get(a, 'kee'),
      store,
      items,
      reader: { read, verify, searchChats: async () => [] },
      ...(delivery ? { notify: { create } } : {}),
      generate
    });
    cleanup.push(() => service.close());
    return service;
  };
  const work = start();
  async function enable(revision = 0, configuration = settings) {
    const p = await work.preview(actor, configuration);
    await work.configure(actor, { action: 'enable', revision, previewId: p.previewId });
    await settle();
    return work.view(actor);
  }
  async function wake(time: string, service = work) {
    vi.setSystemTime(at(time));
    service.wake();
    await settle();
    return service.view(actor);
  }
  const runs = async () =>
    (
      await engine.query(
        'SELECT outcome,read_count,finding_count FROM feishu_work_reviews ORDER BY started_at'
      )
    ).rows;
  return {
    engine,
    source,
    items,
    store,
    homes,
    homeId,
    read,
    generate,
    create,
    work,
    start,
    reminders,
    enable,
    wake,
    runs
  };
}

it('previews without recording a subscription or advancing its read window, then checks and briefs once after restart', async () => {
  const { work, items, store, runs, read, generate, create, wake, start } = await open();
  const { previewId, findings } = await work.preview(actor, settings);
  expect(findings).toMatchObject([
    { level: 'today', reason: expect.stringContaining('14:00'), dueAt: at('16:00') }
  ]);
  expect((await store.load(actor)).data).toBeNull();
  expect(await runs()).toEqual([]);
  expect((await items.list(actor)).items).toEqual([]);
  expect(create).not.toHaveBeenCalled();
  await expect(
    work.configure(actor, { action: 'enable', revision: 0, previewId: newEntityId() })
  ).rejects.toMatchObject({ status: 409 });
  await work.configure(actor, { action: 'enable', revision: 0, previewId });
  await settle();
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]![1].cursors).toEqual({ userIdentity: 'user', appIdentity: 'app' });
  const view = await work.view(actor);
  expect(view).toMatchObject({
    enabled: true,
    revision: 1,
    checkedAt: at('08:15'),
    findings: [{ state: 'candidate' }]
  });
  expect(await items.due(actor)).toEqual([]);
  expect(await runs()).toMatchObject([{ outcome: 'complete', read_count: 2, finding_count: 1 }]);
  await work.close();
  const resumed = start();
  await wake('08:16', resumed);
  expect(read).toHaveBeenCalledTimes(2);
  const brief = await wake('08:30', resumed);
  expect(brief.briefAt).toBe(at('08:30'));
  expect(brief.findings[0]?.id).toBe(view.findings[0]?.id);
  expect(read.mock.calls.at(-1)![1].cursors.chat).toBe(at('08:15'));
  await wake('08:32', resumed);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]![0].actionRoute).toBe('/kee?view=follow-up');
});

it('joins the application to the original quote and rechecks the same owner item as its budget, time and assignee change', async () => {
  const { enable, work, source, wake, items, create, read, engine, generate, reminders } =
    await open();
  const initial = (await enable()).findings[0]!;
  await wake('08:30');
  source.records.push(task);
  const card = (await wake('09:05')).findings[0]!;
  expect(card).toMatchObject({
    id: initial.id,
    itemId: initial.itemId,
    state: 'candidate',
    level: 'urgent',
    summary: expect.stringContaining('超出 8,000 元'),
    draft: expect.stringContaining('追加预算')
  });
  expect(card.refs).toHaveLength(3);
  expect(JSON.stringify(generate.mock.calls.map((c) => c[2]))).not.toMatch(
    /128000|120000|采购申请/
  );
  expect(
    read.mock.calls
      .at(-1)![1]
      .tracked.map((r) => r.source)
      .sort()
  ).toEqual(['chat', 'mail']);
  expect(JSON.stringify(read.mock.calls.at(-1)![1].tracked)).not.toContain('PO-317');
  const answer = {
    action: 'waiting' as const,
    id: card.id,
    revision: card.revision,
    until: at('10:30')
  };
  const waiting = await work.respond(actor, answer);
  expect(waiting.findings[0]).toMatchObject({ state: 'waiting', reviewAt: at('10:30') });
  await expect(work.respond(actor, answer)).rejects.toMatchObject({ status: 409 });
  expect(await items.get(actor, card.itemId!)).toMatchObject({
    state: 'waiting',
    nextActor: 'other',
    trust: 'external'
  });
  await wake('09:07');
  expect(create).toHaveBeenCalledTimes(2);
  source.records[2] = { ...task, budget: [['PO-317', '130000', 'CNY', '含税可用未扣本单']] };
  const amended = (await wake('10:30')).findings[0]!;
  expect(amended).toMatchObject({
    id: card.id,
    state: 'waiting',
    level: 'today',
    summary: expect.stringContaining('可覆盖')
  });
  expect(amended.draft).toBeUndefined();
  expect(create).toHaveBeenCalledTimes(3);
  const imminent = (await wake('12:00')).findings[0]!;
  expect(imminent).toMatchObject({ id: card.id, level: 'urgent', reviewAt: at('14:00') });
  expect(create).toHaveBeenCalledTimes(4);
  source.records[2] = {
    source: 'approval',
    id: task.id,
    scope: task.scope,
    instanceCode: task.scope,
    at: at('13:10'),
    text: '',
    mine: false,
    status: 'TRANSFERRED'
  };
  const moved = await wake('13:10');
  expect(moved.findings).toMatchObject([{ id: card.id, level: 'resolved' }]);
  await wake('14:00');
  expect(create).toHaveBeenCalledTimes(4);
  expect(await reminders()).toEqual([]);
  expect((await items.list(actor)).items).toHaveLength(1);
  const current = (await work.view(actor)).findings[0]!;
  const done = await work.respond(actor, {
    id: current.id,
    revision: current.revision,
    action: 'done'
  });
  expect(done.findings).toEqual([]);
  expect((await wake('16:30')).findings).toEqual([]);
  const item = await items.get(actor, card.itemId!);
  expect(item?.state).toBe('done');
  expect((await items.list(actor)).items).toEqual([]);
  const subscriptions = await engine.query('SELECT payload FROM feishu_work_subscriptions');
  expect(JSON.stringify([subscriptions.rows, create.mock.calls, item])).not.toMatch(
    /PO-317|追加预算|128000|报价/
  );
});

it('discards a scan if the grant changes before publication, without advancing its cursor', async () => {
  const { enable, work, source, store, wake, generate, runs, create } = await open();
  await enable();
  const previous = await store.load(actor);
  source.records.push(task);
  generate.mockImplementationOnce(async () => {
    source.granted = false;
    return '{"notes":[]}';
  });
  const denied = await wake('09:05');
  expect(denied.findings).toEqual([]);
  expect(denied.error).toContain('撤销');
  expect((await store.load(actor)).data?.cursors).toEqual(previous.data?.cursors);
  expect((await runs()).at(-1)).toMatchObject({ outcome: 'failed' });
  expect(create).not.toHaveBeenCalled();
  source.granted = true;
  source.complete = false;
  const retry = await work.configure(actor, { action: 'check', revision: 1 });
  expect(retry.findings[0]?.level).toBe('urgent');
  expect(retry.coverage[0]?.gaps).toEqual(['未读完']);
  expect((await runs()).at(-1)).toMatchObject({ outcome: 'partial' });
});

it('cancels in-flight checks on pause and retires unconfirmed candidates on removal', async () => {
  const { work, enable, wake, read, create, store, source, items } = await open();
  const card = (await enable()).findings[0]!;
  const hold = Promise.withResolvers<void>();
  const started = Promise.withResolvers<AbortSignal>();
  const scan = read.getMockImplementation()!;
  read.mockImplementationOnce(async (s, o) => {
    const result = await scan(s, o);
    started.resolve(o.signal);
    await hold.promise;
    return result;
  });
  source.records.push(task);
  vi.setSystemTime(at('09:05'));
  work.wake();
  const signal = await started.promise;
  try {
    await work.configure(actor, { action: 'pause', revision: 1 });
    expect(signal.aborted).toBe(true);
  } finally {
    hold.resolve();
  }
  const paused = await wake('09:10');
  expect(paused).toMatchObject({ enabled: false, revision: 2, findings: [] });
  expect(create).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(3);
  await expect(work.configure(actor, { action: 'resume', revision: 1 })).rejects.toMatchObject({
    status: 409
  });
  await work.configure(actor, { action: 'resume', revision: 2 });
  await settle();
  expect((await work.view(actor)).findings[0]?.level).toBe('urgent');
  await work.configure(actor, { action: 'remove', revision: 3 });
  expect((await store.load(actor)).data).toBeNull();
  expect((await items.get(actor, card.itemId!))?.state).toBe('dismissed');
  await wake('10:00');
  expect(read).toHaveBeenCalledTimes(4);
});

it('retains a brief while its delivery provider is absent and delivers it once after restart', async () => {
  const { enable, work, start, wake, create } = await open();
  await enable();
  await work.close();
  const offline = start(false);
  await wake('08:30', offline);
  expect(create).not.toHaveBeenCalled();
  await offline.close();
  const restored = start();
  await wake('08:31', restored);
  await wake('08:32', restored);
  expect(create).toHaveBeenCalledTimes(1);
});

it('respects quiet hours and checks access before delivering a deferred brief', async () => {
  const { enable, homes, homeId, source, wake, create, read, work } = await open();
  await homes.setQuietHours(
    actor,
    homeId,
    JSON.stringify({ start: '22:00', end: '08:31', timeZone: settings.timezone })
  );
  await enable();
  await wake('08:30');
  expect(create).not.toHaveBeenCalled();
  source.granted = false;
  expect((await wake('08:31')).findings).toEqual([]);
  expect(create).not.toHaveBeenCalled();
  source.granted = true;
  await wake('08:32');
  expect(create).toHaveBeenCalledTimes(1);
  const calls = read.mock.calls.length;
  await homes.setStatus(actor, homeId, 'paused');
  expect((await wake('09:30')).findings).toEqual([]);
  expect(read).toHaveBeenCalledTimes(calls);
  await expect(work.preview({ ...actor, ownerId: newEntityId() }, settings)).rejects.toMatchObject({
    status: 403
  });
  expect((await work.view({ ...actor, ownerId: newEntityId() })).enabled).toBe(false);
});

it('reminds a snoozed candidate once without turning it into a commitment', async () => {
  const { enable, work, wake, create, items } = await open();
  const card = (await enable()).findings[0]!;
  const snoozed = await work.respond(actor, {
    id: card.id,
    revision: card.revision,
    action: 'later',
    until: at('08:20')
  });
  expect(snoozed.findings).toEqual([]);
  const awake = await wake('08:20');
  expect(awake.findings).toMatchObject([{ id: card.id, state: 'candidate' }]);
  expect(create).toHaveBeenCalledTimes(1);
  await wake('08:22');
  expect(create).toHaveBeenCalledTimes(1);
  expect(await items.due(actor)).toEqual([]);
});

it('backs off after a revoked grant even when the morning brief is due', async () => {
  const { enable, wake, source, runs, create } = await open();
  await enable();
  source.granted = false;
  await wake('08:30');
  expect((await runs()).at(-1)).toMatchObject({ outcome: 'failed' });
  await wake('08:31');
  expect(await runs()).toHaveLength(2);
  expect(create).not.toHaveBeenCalled();
});

it('counts a paid analysis toward the daily limit when its review fails, then stops at the limit', async () => {
  const { enable, wake, source, generate, store } = await open();
  await enable();
  source.records.push(task);
  generate.mockImplementationOnce(async () => {
    source.granted = false;
    return '{}';
  });
  await wake('09:05');
  const failed = await store.load(actor);
  expect(failed.data).toMatchObject({ error: '读取授权已撤销', budget: { calls: 2 } });
  await store.write(actor, failed, { ...failed.data!, budget: { day: '2026-12-21', calls: 24 } });
  source.granted = true;
  generate.mockClear();
  expect((await wake('09:10')).findings[0]).toMatchObject({ level: 'urgent' });
  expect(generate).not.toHaveBeenCalled();
});

it('resumes an interrupted run only after its lease expires and fences out the stale writer', async () => {
  const { work, enable, store, start, read, wake, runs } = await open();
  await enable();
  await work.close();
  const interrupted = await store.claim(actor, await store.load(actor), new Date());
  const restarted = start();
  expect((await wake('08:17', restarted)).running).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect((await wake('08:19', restarted)).checkedAt).toBe(at('08:19'));
  expect((await runs()).map((r) => r.outcome)).toEqual(['complete', 'interrupted', 'complete']);
  await expect(store.write(actor, interrupted, null)).rejects.toMatchObject({ status: 409 });
});

it('keeps one candidate and its dismissal when the same sources are reconfigured', async () => {
  const { enable, wake, work, items, source, create } = await open();
  const card = (await enable()).findings[0]!;
  const polled = await wake('08:17');
  expect(polled.findings[0]).toMatchObject({ id: card.id, revision: card.revision });
  const revised = await enable(1, { ...settings, briefTime: '09:00' });
  expect(revised.findings).toMatchObject([
    { id: card.id, itemId: card.itemId, state: 'candidate' }
  ]);
  expect((await items.list(actor)).items).toHaveLength(1);
  await work.respond(actor, {
    action: 'dismiss',
    id: card.id,
    revision: revised.findings[0]!.revision
  });
  expect((await enable(2)).findings).toEqual([]);
  source.records.push(task);
  expect((await wake('09:05')).findings).toEqual([]);
  expect((await items.list(actor)).items).toEqual([]);
  expect(create).not.toHaveBeenCalled();
});

it('returns confirmed follow-ups to local reminders on pause or removal without deleting the owner’s choice', async () => {
  const { enable, work, items, read, create, reminders, wake } = await open();
  const card = (await enable()).findings[0]!;
  await work.respond(actor, {
    action: 'track',
    id: card.id,
    revision: card.revision,
    until: at('08:20')
  });
  const revised = await enable(1, { ...settings, notify: false });
  expect(revised.findings).toMatchObject([
    { itemId: card.itemId, state: 'open', reviewAt: at('08:20') }
  ]);
  vi.setSystemTime(at('08:20'));
  const local = [{ id: card.itemId, reviewAt: at('08:20') }];
  expect(await items.due(actor)).toMatchObject(local);
  expect(await reminders()).toEqual([]);
  await work.configure(actor, { action: 'pause', revision: 2 });
  const calls = read.mock.calls.length;
  await wake('08:30');
  expect(await reminders()).toMatchObject(local);
  await work.configure(actor, { action: 'remove', revision: 3 });
  await wake('09:30');
  expect(await reminders()).toMatchObject(local);
  expect((await items.list(actor)).items).toMatchObject([{ id: card.itemId, state: 'open' }]);
  expect(read).toHaveBeenCalledTimes(calls);
  expect(create).not.toHaveBeenCalled();
});

it('honors repeated ignores in the owner ledger across the next morning and reconfiguration', async () => {
  const { enable, work, items, create, reminders } = await open();
  const card = (await enable()).findings[0]!;
  await work.respond(actor, { action: 'track', id: card.id, revision: card.revision });
  const id = card.itemId!;
  for (let i = 0; i < 3; i++) {
    const item = await items.get(actor, id);
    await items.respond(actor, id, { expectedRevision: item!.revision, response: 'ignore' });
  }
  expect((await enable(1, { ...settings, briefTime: '09:00' })).findings).toEqual([]);
  vi.setSystemTime('2026-12-22T09:01:00+08:00');
  work.wake();
  await settle();
  const next = await work.view(actor);
  expect(next.checkedAt).toBe(new Date().toISOString());
  expect(next.findings).toEqual([]);
  expect((await items.get(actor, id))?.ignored).toBe(3);
  expect(create).not.toHaveBeenCalled();
  await work.configure(actor, { action: 'remove', revision: 2 });
  expect(await reminders()).toEqual([]);
});

it('separates only the corrected source and recalculates the original purchase before redisplay', async () => {
  const { source, work, enable, wake, start } = await open();
  source.records.push(task);
  const card = (await enable()).findings[0]!;
  const answer = { id: card.id, revision: card.revision, action: 'separate' as const };
  await expect(
    work.respond(actor, {
      ...answer,
      refIndex: card.refs.findIndex((r) => r.source === 'approval')
    })
  ).rejects.toMatchObject({ status: 409 });
  const updated = await work.respond(actor, {
    ...answer,
    refIndex: card.refs.findIndex((r) => r.source === 'mail')
  });
  expect(updated.findings).toHaveLength(2);
  const original = updated.findings.find((row) => row.id === card.id)!;
  expect(original.refs.map((r) => r.source).sort()).toEqual(['approval', 'chat']);
  expect(original.dueAt).toBeUndefined();
  expect(original.summary).toContain('超出 8,000 元');
  await work.close();
  source.records[1] = { ...mail, text: '报价改为今天 17:00 到期。' };
  const next = await wake('08:20', start());
  expect(next.findings.find((row) => row.id === card.id)?.refs).toEqual(original.refs);
});

it('defers a tracked reminder after an explicit ignore and retains the external trust label', async () => {
  const { work, enable, wake, items, create } = await open();
  const card = (await enable()).findings[0]!;
  const tracked = (
    await work.respond(actor, { id: card.id, revision: card.revision, action: 'track' })
  ).findings[0]!;
  const ignored = await work.respond(actor, {
    id: tracked.id,
    revision: tracked.revision,
    action: 'ignore'
  });
  expect(ignored.findings).toEqual([]);
  expect(await items.get(actor, tracked.itemId!)).toMatchObject({ trust: 'external', ignored: 1 });
  await wake('12:01');
  expect(create).not.toHaveBeenCalled();
});

it('updates evidence without sending another warning when the purchase risk has not changed', async () => {
  const { enable, wake, source, create } = await open();
  source.records.push(task);
  const first = (await enable()).findings[0]!;
  expect(create).toHaveBeenCalledTimes(1);
  source.records.push({
    ...chat,
    id: 'om_supplement',
    at: at('08:17'),
    text: 'PO-317 已提交追加预算材料。'
  });
  const updated = (await wake('08:18')).findings[0]!;
  expect(updated.id).toBe(first.id);
  expect(updated.refs).toHaveLength(4);
  expect(updated.summary).toBe(first.summary);
  expect(create).toHaveBeenCalledTimes(1);
});

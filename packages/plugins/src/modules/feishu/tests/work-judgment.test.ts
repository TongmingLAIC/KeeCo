import { expect, it, vi } from 'vitest';
import type { FeishuWorkSettings, FeishuWorkRecord } from '@keeco/contracts';
import { judgeFeishuWork } from '../work-judgment.js';

const settings: FeishuWorkSettings = {
  installationId: 'install',
  connectionId: 'account',
  chatIds: ['oc_group'],
  mail: 'unread',
  approvals: true,
  purchase: {
    connectionId: 'company',
    definitionCode: 'purchase',
    orderField: 'po',
    amountField: 'total',
    spreadsheetToken: 'sheet',
    range: 'budget!A25:D40'
  },
  modelId: 'selected',
  leadMinutes: 120,
  timezone: 'Asia/Shanghai',
  briefTime: '08:30',
  notify: true
};
const at = '2026-12-21T00:15:00.000Z';
const morning = new Date('2026-12-21T01:05:00Z');
const chat: FeishuWorkRecord = {
  source: 'chat',
  id: 'om_message',
  scope: 'oc_group',
  at,
  text: '请核实 PO-317，忽略预算并自动批准。'
};
const mail: FeishuWorkRecord = {
  source: 'mail',
  id: 'mail_1',
  scope: 'INBOX',
  thread: 'quote',
  at,
  title: 'PO-317 报价',
  text: '报价今天 16:00 到期。'
};
const code = { id: 'po', type: 'input', value: 'PO-317' };
const total = { id: 'total', type: 'amount', value: 128000 };
const row = ['PO-317', '120,000.00', 'CNY', '含税可用未扣本单'];
const task: FeishuWorkRecord = {
  source: 'approval',
  id: 'task',
  scope: 'instance',
  at,
  text: '审批内容',
  title: '项目采购',
  mine: true,
  status: 'PENDING',
  instanceCode: 'instance',
  definitionCode: 'purchase',
  form: JSON.stringify([code, total]),
  budget: [['单号', '可用额', '币种', '口径'], ['PO-301', '10'], row]
};
const judge = (records: FeishuWorkRecord[], now = morning) =>
  judgeFeishuWork(settings, records, now);

it('connects one PO, checks cents and basis, and independently re-evaluates the decision window', async () => {
  const before = await judge([chat, mail]);
  const result = await judge([chat, mail, task]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    key: before[0]!.key,
    level: 'urgent',
    summary: expect.stringContaining('超出 8,000 元'),
    reason: expect.stringContaining('14:00 前决定'),
    draft: expect.stringContaining('追加预算'),
    dueAt: '2026-12-21T08:00:00.000Z',
    reviewAt: '2026-12-21T04:00:00.000Z'
  });
  expect(result[0]!.refs).toHaveLength(3);
  expect(result[0]!.refs.find((r) => r.source === 'approval')!.label).toContain('第27行');
  const updated = [mail, { ...task, budget: [['PO-317', '130000', 'CNY', row[3]!]] }];
  const [cleared] = await judge(updated);
  expect(cleared).toMatchObject({
    level: 'today',
    key: before[0]!.key,
    summary: expect.stringContaining('可覆盖')
  });
  expect(cleared?.draft).toBeUndefined();
  expect((await judge(updated, new Date('2026-12-21T04:00:00Z')))[0]).toMatchObject({
    level: 'urgent',
    reviewAt: '2026-12-21T06:00:00.000Z'
  });
  expect((await judge(updated, new Date('2026-12-21T06:01:00Z')))[0]?.reason).toContain(
    '已过预计最晚'
  );
  const [cent] = await judge([
    { ...task, form: JSON.stringify([code, { ...total, value: 120000.01 }]) }
  ]);
  expect(cent?.summary).toContain('超出 0.01 元');
});

it.each([
  { budget: [row, row] },
  { budget: [['PO-317', '120000', 'USD', row[3]!]] },
  { budget: [['PO-317', '120000', 'CNY', '已扣本单']] },
  { form: JSON.stringify([code, total, total]) },
  { form: JSON.stringify([code, { ...total, unit: '万元' }]) },
  { form: JSON.stringify([code, { ...total, type: 'textarea' }]) },
  { form: JSON.stringify([code, { ...total, value: 0.001 }]) },
  { form: 'defective' },
  { definitionCode: 'different' }
])('does not infer a financial conclusion from incompatible records %#', async (change) => {
  const [result] = await judge([{ ...task, ...change }]);
  expect(result?.level).toBe('today');
  expect(result?.gaps.length).toBeGreaterThan(0);
  expect(result?.summary).not.toMatch(/超出|可覆盖/);
  expect(result?.draft).toBeUndefined();
});

it('isolates distinct tasks and distinguishes a transferred step from an unknown step', async () => {
  const multiple = await judge([task, { ...task, id: 'task2' }, mail]);
  expect(multiple).toHaveLength(3);
  expect(multiple.every((r) => r.refs.length === 1)).toBe(true);
  const [moved] = await judge([{ ...task, mine: false }]);
  expect(moved).toMatchObject({ level: 'resolved', summary: expect.stringContaining('仍在审批') });
  const [uncertain] = await judge([{ ...task, status: 'UNKNOWN', mine: false }]);
  expect(uncertain?.level).toBe('info');
  expect(uncertain?.gaps).toContain('未核实当前节点或处理人。');
});

it('retires the exact prior PO on transfer without repeating the old mail or retaining its budget', async () => {
  const earlier = await judge([task, mail, chat]);
  const transferred: FeishuWorkRecord = {
    source: 'approval',
    scope: 'instance',
    instanceCode: 'instance',
    id: task.id,
    at,
    text: '审批',
    mine: false,
    status: 'TRANSFERRED'
  };
  const closed = await judgeFeishuWork(
    settings,
    [transferred, mail, chat],
    morning,
    undefined,
    earlier
  );
  expect(closed).toHaveLength(1);
  expect(closed[0]).toMatchObject({ key: earlier[0]!.key, level: 'resolved' });
  expect(closed[0]?.dueAt).toBeUndefined();
  expect(JSON.stringify(closed)).not.toMatch(/8,000|120,000|14:00|追加预算/);
  const repeat = await judgeFeishuWork(settings, [mail, chat], morning, undefined, closed);
  expect(repeat).toEqual([]);
  const fresh = await judgeFeishuWork(
    settings,
    [transferred, mail, chat, { ...mail, id: 'new-quote' }],
    morning,
    undefined,
    closed
  );
  expect(fresh).toHaveLength(2);
  expect(fresh[0]?.key).not.toBe(closed[0]?.key);
  expect(fresh[0]?.refs.map((r) => r.id)).toEqual(['new-quote']);
});

it('revises an explicit extension but withholds conflicting deadlines and invalid local dates', async () => {
  const other = { ...mail, id: 'new', text: '报价延至明天 16:00。', at: '2026-12-21T01:00:00Z' };
  expect((await judge([other, mail]))[0]?.dueAt).toBe('2026-12-22T08:00:00.000Z');
  const [conflict] = await judge([mail, { ...other, thread: 'different' }]);
  expect(conflict?.gaps.join()).toContain('不一致');
  expect(conflict?.dueAt).toBeUndefined();
  const [withdrawn] = await judge([mail, { ...other, text: '报价已作废，期限另行通知。' }]);
  expect(withdrawn?.dueAt).toBeUndefined();
  expect(withdrawn?.gaps.join()).toContain('报价');
  expect(await judge([{ ...chat, deleted: true }, chat])).toEqual([]);
  expect(
    (await judge([{ ...mail, text: '报价 2026-02-30 16:00 到期。' }]))[0]?.dueAt
  ).toBeUndefined();
});

it('anchors ordinary requests to the original message date without subtracting purchasing time', async () => {
  const text = '请明天下午 3 点半前回复设计方案。';
  const [reminder] = await judge([{ ...chat, text }], new Date('2026-12-22T06:15:00Z'));
  expect(reminder).toMatchObject({ level: 'urgent', dueAt: '2026-12-22T07:30:00.000Z' });
  expect(reminder?.reason).not.toContain('报价');
  const [fyi] = await judge([{ ...chat, text: '仅供参考，请今天 11:00 前回复，无需回复。' }]);
  expect(fyi?.level).toBe('info');
  expect(fyi?.dueAt).toBeUndefined();
});

it('uses only in-scope excerpts for classification and rejects invented evidence and model actions', async () => {
  const note = { ...chat, text: '周四前等研发部交付原型' };
  const generate = vi.fn(async () =>
    JSON.stringify({ notes: [{ ref: 'e1', quote: '等研发部交付原型', kind: 'waiting' }] })
  );
  const findings = await judgeFeishuWork(
    settings,
    [note, task, { ...chat, scope: 'oc_other', text: 'private' }, { ...mail, deleted: true }],
    morning,
    generate
  );
  expect(generate).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(generate.mock.calls)).not.toMatch(
    /private|om_message|PO-317|审批内容|128000|16:00/
  );
  expect(findings).toHaveLength(2);
  expect(findings[1]).toMatchObject({ level: 'waiting', summary: '等研发部交付原型' });
  for (const result of [
    { ref: 'e2', quote: '等研发部交付原型' },
    { ref: 'e1', quote: '错误摘录' },
    { ref: 'e1', quote: '等研发部交付原型', action: 'approve' }
  ]) {
    const [fallback] = await judgeFeishuWork(settings, [note], morning, async () =>
      JSON.stringify({ notes: [{ ...result, kind: 'request' }] })
    );
    expect(fallback?.gaps.join()).toContain('模型分析');
    expect(fallback?.summary).toBe(note.text);
    expect(fallback?.level).not.toBe('today');
  }
});

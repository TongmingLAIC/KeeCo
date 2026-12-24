import { z } from 'zod';
import type { FeishuWorkRecord, FeishuWorkSettings } from '@keeco/contracts';
import { canSkipItem, WorkSourceError, type WorkAccess } from './feishu-work-reader-authority.js';

const id = z.string().regex(/^[\w-]{1,128}$/);
const task = z.object({
  task_id: id,
  instance_code: id,
  title: z.string().min(1),
  definition_code: id.optional(),
  approval_code: id.optional(),
  topic: z.literal('1'),
  status: z.literal('1'),
  instance_status: z.literal('1').optional(),
  user_id: z.string().optional()
});
const list = z.object({
  tasks: z.array(task).max(20),
  has_more: z.boolean(),
  page_token: z.string().min(1).max(4096).optional()
});
const node = z.object({ id, user_id: z.string().min(1), status: z.string().min(1) });
const personalDetail = z.object({
  instance_code: id,
  definition_name: z.string().min(1),
  definition_code: id.optional(),
  approval_code: id.optional(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELED', 'DELETED']),
  reverted: z.boolean().optional(),
  tasks: z.array(node).optional()
});
type Candidate = {
  instance: string;
  taskId: string;
  at: string;
  definition: string | undefined;
  title: string;
};
function checkedDefinition(row: {
  definition_code?: string | undefined;
  approval_code?: string | undefined;
}) {
  if (row.approval_code && row.definition_code && row.approval_code !== row.definition_code)
    throw new WorkSourceError('飞书审批定义不一致。');
  return row.approval_code ?? row.definition_code;
}

async function loadDetail(access: WorkAccess, row: Candidate) {
  const raw = await access.personal(
    'approval',
    { params: { instance_code: row.instance, user_id_type: 'open_id' } },
    'approval.instances.get'
  );
  const detail = personalDetail.extend({ instance_code: z.literal(row.instance) }).parse(raw);
  const definition = checkedDefinition(detail) ?? row.definition;
  if (row.definition && definition !== row.definition)
    throw new WorkSourceError('飞书审批定义已变更。');
  const base: FeishuWorkRecord = {
    source: 'approval',
    id: row.taskId,
    scope: row.instance,
    instanceCode: row.instance,
    at: row.at,
    title: row.title || detail.definition_name,
    text: detail.definition_name,
    ...(definition ? { definitionCode: definition } : {})
  };
  if (detail.status !== 'PENDING') return { ...base, mine: false, status: detail.status };
  if (detail.reverted || !detail.tasks?.length) return base;
  const matches = detail.tasks.filter((n) => n.id === row.taskId);
  if (matches.length !== 1) return base;
  const current = matches[0]!;
  if (current.status === 'PENDING') {
    if (current.user_id === access.subject) return { ...base, status: 'PENDING', mine: true };
    return { ...base, status: 'TRANSFERRED', mine: false };
  }
  if (['APPROVED', 'REJECTED', 'TRANSFERRED', 'DONE', 'CANCELED'].includes(current.status))
    return {
      ...base,
      status: current.status === 'TRANSFERRED' ? 'TRANSFERRED' : 'PENDING',
      mine: false
    };
  return base;
}

export async function approvalRecords(
  access: WorkAccess,
  tracked: readonly FeishuWorkRecord[],
  cursors: Record<string, string>,
  now: string,
  gaps: Set<string>
) {
  const items = new Map<string, Candidate>();
  const key = (instance: string, taskId: string) => instance + ':' + taskId;
  for (const old of tracked) {
    if (old.source !== 'approval' || old.scope !== old.instanceCode) continue;
    const row = {
      instance: id.parse(old.scope),
      taskId: id.parse(old.id),
      at: old.at,
      definition: old.definitionCode,
      title: ''
    };
    items.set(key(row.instance, row.taskId), row);
  }
  const scan = async (token?: string) => {
    const raw = await access.personal(
      'approval',
      {
        params: {
          user_id_type: 'open_id',
          topic: '1',
          page_size: 10,
          ...(token ? { page_token: token } : {})
        }
      },
      'approval.tasks.query'
    );
    const data = list.parse(raw);
    for (const item of data.tasks) {
      if (item.user_id && item.user_id !== access.subject)
        throw new WorkSourceError('飞书返回了其他人的审批任务，已停止读取。');
      const k = key(item.instance_code, item.task_id);
      const row = {
        instance: item.instance_code,
        taskId: item.task_id,
        at: items.get(k)?.at ?? now,
        definition: checkedDefinition(item),
        title: item.title.slice(0, 240)
      };
      items.set(k, row);
    }
    if (data.has_more && (!data.page_token || token === data.page_token))
      throw new WorkSourceError('审批分页中断，下次重查。');
    return data.has_more ? data.page_token : undefined;
  };
  const resume = cursors.approvals;
  delete cursors.approvals;
  let next = await scan();
  if (next) {
    try {
      next = await scan(resume || next);
    } catch (error) {
      if (!resume || !canSkipItem(error)) throw error;
      gaps.add('审批续页失效，下次重新核对。');
    }
  }
  if (next) {
    cursors.approvals = next;
    gaps.add('审批仍有后续页面。');
  }
  const records: FeishuWorkRecord[] = [];
  let failures = 0;
  for (const row of items.values()) {
    try {
      const result = await loadDetail(access, row);
      if (result.mine === undefined) gaps.add('部分审批的当前节点或处理人无法核实。');
      records.push(result);
      failures = 0;
    } catch (error) {
      if (!canSkipItem(error)) throw error;
      gaps.add('部分审批详情缺失，未核实当前节点。');
      if (++failures >= 3) break;
    }
  }
  return records;
}

type Purchase = NonNullable<FeishuWorkSettings['purchase']>;
function sheetRows(range: string) {
  const extent = /^[\w-]+!([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/.exec(range);
  const col = (letters: string) =>
    Array.from(letters).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  if (!extent || col(extent[3]!) - col(extent[1]!) !== 3)
    throw new WorkSourceError('预算范围需为连续四列，请检查工作表 ID 和坐标。');
  const count = Number(extent[4]) - Number(extent[2]) + 1;
  if (count < 1 || count > 1000) throw new WorkSourceError('预算范围需为 1 至 1,000 行。');
  return count;
}
async function budgetRows(access: WorkAccess, { spreadsheetToken, range }: Purchase) {
  const max = sheetRows(range);
  const raw = await access.enterprise('budget', { spreadsheetToken, range });
  const cell = z
    .union([z.string().max(512), z.number().finite(), z.null()])
    .transform((v) => String(v ?? '').trim());
  const data = z
    .object({
      spreadsheetToken: z.literal(spreadsheetToken),
      valueRange: z.object({
        range: z.literal(range),
        majorDimension: z.literal('ROWS'),
        values: z.array(z.array(cell).max(4)).max(max)
      })
    })
    .parse(raw);
  return data.valueRange.values;
}

/** The enterprise instance may enrich only a task that both identity lanes still assign to this user. */
async function verifiedForm(access: WorkAccess, record: FeishuWorkRecord, rule: Purchase) {
  const raw = await access.enterprise('form', { instanceId: record.scope });
  const instance = z
    .object({
      instance_code: z.literal(record.scope),
      approval_code: z.literal(rule.definitionCode),
      status: z.string(),
      form: z.string().min(1).max(500000),
      task_list: z
        .array(z.object({ id, status: z.string(), open_id: z.string().optional() }))
        .optional()
    })
    .parse(raw);
  const matching = instance.task_list?.filter((entry) => entry.id === record.id);
  if (
    instance.status !== 'PENDING' ||
    matching?.length !== 1 ||
    matching[0]!.status !== 'PENDING' ||
    matching[0]!.open_id !== access.subject
  ) {
    delete record.mine;
    delete record.status;
    throw new WorkSourceError('申请已流转或处理人不符，暂不核算预算。');
  }
  try {
    const fields = z
      .array(z.object({ id: z.string() }).catchall(z.unknown()))
      .max(500)
      .parse(JSON.parse(instance.form))
      .filter(({ id }) => id === rule.orderField || id === rule.amountField);
    const order = fields.find((field) => field.id === rule.orderField)?.value;
    return {
      form: JSON.stringify(fields),
      order: typeof order === 'string' ? order.trim() : undefined
    };
  } catch {
    throw new WorkSourceError('审批表单内容无法解析。');
  }
}

export async function purchaseRecords(
  access: WorkAccess,
  records: FeishuWorkRecord[],
  rule: Purchase,
  gaps: Set<string>,
  probe: boolean
) {
  const eligible = records.filter(
    (row) => row.source === 'approval' && row.mine && row.status === 'PENDING'
  );
  if (eligible.some((row) => !row.definitionCode)) {
    // Some personal responses omit the template. Confirm membership before the app read.
    const result = list.parse(
      await access.personal(
        'approval',
        {
          params: {
            user_id_type: 'open_id',
            topic: '1',
            page_size: 20,
            definition_code: rule.definitionCode
          }
        },
        'approval.tasks.query'
      )
    );
    for (const task of result.tasks) {
      if (task.user_id && task.user_id !== access.subject) continue;
      const code = checkedDefinition(task);
      if (code && code !== rule.definitionCode) continue;
      const current = eligible.find(
        (row) => row.scope === task.instance_code && row.id === task.task_id
      );
      if (current && !current.definitionCode) current.definitionCode = rule.definitionCode;
    }
    if (result.has_more) gaps.add('部分采购模板匹配尚未核实。');
  }
  const targets = eligible.filter((row) => row.definitionCode === rule.definitionCode);
  if (!targets.length) {
    await access.check('form');
    const { row } = await access.check('budget');
    sheetRows(rule.range);
    // Only the governed connection call can renew the application's short-lived token.
    if (probe || Date.parse(row.expiresAt!) <= Date.now()) await budgetRows(access, rule);
    gaps.add(
      eligible.some((row) => !row.definitionCode)
        ? '未取得审批定义，无法确认采购模板。'
        : '没有匹配的本人待审批，未核实采购表单。'
    );
    return 0;
  }
  const selected = new Map<FeishuWorkRecord, Awaited<ReturnType<typeof verifiedForm>>>();
  let failures = 0;
  for (const record of targets) {
    try {
      selected.set(record, await verifiedForm(access, record, rule));
      failures = 0;
    } catch (error) {
      if (!canSkipItem(error)) throw error;
      gaps.add('部分申请的表单、模板或审批人无法核实。');
      if (++failures >= 3) break;
    }
  }
  if (!selected.size) return 0;
  const budget = await budgetRows(access, rule);
  for (const [record, { form, order }] of selected) {
    record.form = form;
    // Keep sheet row offsets and all duplicates without passing unrelated orders to the reviewer.
    record.budget = budget.map((cells) => (order && cells[0] === order ? cells : []));
  }
  return selected.size;
}

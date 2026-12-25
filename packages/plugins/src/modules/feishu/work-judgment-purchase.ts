import type { FeishuWorkRecord, FeishuWorkSettings } from '@keeco/contracts';
import { z } from 'zod';

const fields = z
  .array(
    z.object({
      id: z.string().min(1),
      type: z.string(),
      value: z.unknown(),
      name: z.string().optional(),
      unit: z.string().optional(),
      currency: z.string().optional(),
      currency_code: z.string().optional()
    })
  )
  .max(500);

function formFields(raw: string) {
  try {
    if (raw.length > 500_000) return;
    const data = fields.parse(JSON.parse(raw));
    const result = new Map(data.map((field) => [field.id, field]));
    if (result.size === data.length) return result;
  } catch {
    return;
  }
}

/** A unit mismatch or fractional cent invalidates the comparison. */
function cents(value: unknown): bigint | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const matched = /^(?:[¥￥]\s*)?(\d{1,12}|\d{1,3}(?:,\d{3}){1,3})(?:\.(\d{1,2}))?\s*元?$/.exec(
    String(value).trim()
  );
  if (!matched) return null;
  return BigInt(matched[1]!.replaceAll(',', '')) * 100n + BigInt((matched[2] ?? '').padEnd(2, '0'));
}

function yuan(value: bigint) {
  const fraction = value % 100n;
  return (
    (value / 100n).toLocaleString('zh-CN') +
    (fraction ? '.' + String(fraction).padStart(2, '0') : '') +
    ' 元'
  );
}

export interface PurchaseReview {
  order?: string;
  gap?: string;
  comparison?: string;
  difference?: string;
  locator?: string;
}

export function reviewPurchase(
  settings: FeishuWorkSettings,
  task: FeishuWorkRecord
): PurchaseReview {
  const rule = settings.purchase;
  if (!rule || rule.definitionCode !== task.definitionCode)
    return { gap: '未绑定此审批模板的采购预审规则。' };
  if (!task.form) return { gap: '未取得已核验的审批表单。' };
  const form = formFields(task.form);
  const code = form?.get(rule.orderField);
  const order = typeof code?.value === 'string' ? code.value.trim() : '';
  if (!code || !['input', 'textarea'].includes(code.type) || !/^[\w-]{1,80}$/.test(order))
    return { gap: '采购单号控件缺失、重复或格式已变化。' };
  const field = form?.get(rule.amountField);
  const amount = cents(field?.value);
  if (
    !field ||
    !['number', 'amount'].includes(field.type) ||
    [field.unit, field.currency, field.currency_code].some(
      (v) => v !== undefined && !['元', '¥', '￥', '人民币', '人民币元', 'CNY', 'RMB'].includes(v)
    ) ||
    /(?:万|亿|千元|角|分|外币|美[元金]|港元|欧元|日元|美元|英镑|USD|EUR|JPY|HKD|GBP|不含税|未税|税前|不计税|[$€£])/i.test(
      field.name ?? ''
    ) ||
    amount === null ||
    amount === 0n
  )
    return { order, gap: '申请金额控件、人民币含税元口径或金额精度无法核实。' };
  const rows = (task.budget ?? [])
    .map((cells, index) => ({ cells, index }))
    .filter(({ cells }) => cells[0] === order);
  const row = rows[0];
  if (!row || rows.length !== 1)
    return {
      order,
      gap: rows.length
        ? '预算表内同一采购单号对应多行，需确认适用记录。'
        : '未取得同一采购单号的预算记录。'
    };
  const balance = cents(row.cells[1]);
  if (
    row.cells.length !== 4 ||
    row.cells[2] !== 'CNY' ||
    row.cells[3] !== '含税可用未扣本单' ||
    balance === null
  )
    return { order, gap: '未核实可用额、币种或本单是否已冻结，无法比较预算。' };
  const excess = amount - balance;
  const start = /(?:^|!)\$?[A-Za-z]+\$?(\d+)/.exec(rule.range)?.[1];
  const location = start
    ? '预算表第' + (Number(start) + row.index) + '行'
    : '预算范围内第' + (row.index + 1) + '行';
  return {
    order,
    locator: '审批金额控件 ' + rule.amountField + ' · ' + location,
    comparison:
      '申请 ' +
      yuan(amount) +
      '，同单可用预算 ' +
      yuan(balance) +
      '。' +
      (excess > 0n ? '超出 ' + yuan(excess) + '。' : '按本次含税金额计算，预算可覆盖。'),
    ...(excess > 0n ? { difference: yuan(excess) } : {})
  };
}

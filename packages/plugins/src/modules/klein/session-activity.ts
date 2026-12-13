import type { ReadRecordedToolActivity, SessionActivity } from '@keeco/contracts';
import { z } from 'zod';

type Copy = readonly [zh: string, en: string];
type Outcome = NonNullable<SessionActivity['outcome']>;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const verification: Copy = ['需要输入或核实', 'Input or verification needed'];
const pageMessages: Readonly<Record<string, string>> = {
  '该菜单在当前页不可见或不唯一，请先查看当前页面。':
    'The menu is hidden or ambiguous. Inspect the current page first.',
  '外部链接不属于当前网站。': 'The link leads outside the current site.',
  '当前菜单项不是站内链接或子菜单。': 'The menu item has no on-site link or submenu.',
  '未找到已编译的查询控件。': 'The compiled search controls were not found.',
  '查询框不可见或不唯一。': 'The search field is hidden or ambiguous.',
  '当前查询表单内没有唯一的搜索按钮。': 'The current form has no unique search button.',
  '已点击搜索，尚未观察到结果表刷新。请在原网页核对。':
    'Search was clicked. A table refresh could not be verified. Check the original page.'
};
const checksSchema = z
  .array(
    z.union([
      z.object({ header: z.string().min(1).max(240), matched: z.boolean() }),
      z.object({ rowCell: z.string().min(1).max(240), matched: z.boolean() })
    ])
  )
  .max(2);

const completed: Copy = ['已完成', 'Completed'];
const stepLabels: Readonly<Record<string, Copy>> = {
  waiting_user: ['等待原网页接管', 'Waiting for you on the original page'],
  completed,
  skipped: ['已跳过', 'Skipped']
};
const workflowSteps = z
  .array(
    z.object({
      id: z.string().trim().min(1).max(120),
      status: z.string()
    })
  )
  .max(100);

function outcome(label: Copy, summary?: Copy, tone?: Outcome['tone']): Outcome {
  const zh = summary?.[0].trim().slice(0, 1200);
  const en = summary?.[1].trim().slice(0, 1200);
  return {
    label: label[0],
    ...(zh ? { summary: zh } : {}),
    ...(tone ? { tone } : {}),
    i18n: {
      defaultLocale: 'zh-CN',
      translations: { en: { label: label[1], ...(en ? { summary: en } : {}) } }
    }
  };
}

function workflowOutcome(result: ReturnType<typeof record>): Outcome | undefined {
  if (result?.status === 'waiting_user')
    return outcome(['进度见执行步骤', 'See execution steps for progress']);
  if (result?.status === 'needs_review')
    return outcome(
      ['结果待核对', 'Result needs verification'],
      ['步骤已中断，请先核对页面结果。', 'The step was interrupted. Check the page result first.'],
      'warning'
    );
  const finished = workflowSteps
    .safeParse(result?.steps)
    .data?.filter(({ status }) => Object.hasOwn(stepLabels, status));
  if (!finished?.length) return;
  const summary = (language: 0 | 1) =>
    finished.map(({ id, status }) => `${id} · ${stepLabels[status]![language]}`).join(' → ');
  return outcome(completed, [summary(0), summary(1)]);
}

function trialOutcome(result: ReturnType<typeof record>): Outcome {
  const observation = record(result?.observation);
  if (result?.status === 'needs_input') {
    const message = observation?.message;
    const summary: Copy | undefined =
      result.reason === 'resource_busy'
        ? [
            '标签页正在被控制。交还后先核对原页，再继续试跑。',
            'The tab is under control. After handing it back, inspect the original page before continuing the trial.'
          ]
        : typeof message === 'string' && Object.hasOwn(pageMessages, message)
          ? [message, pageMessages[message]!]
          : undefined;
    return outcome(verification, summary, 'warning');
  }
  const checks = checksSchema.safeParse(result?.checks).data;
  if (!checks || !observation || observation.status !== undefined)
    return outcome(verification, undefined, 'warning');
  if (result?.status === 'observed' && !checks.length)
    return outcome(['已观察页面', 'Page observed']);
  const missing = checks.filter((check) => !check.matched);
  if (result?.status === 'passed' && checks.length && !missing.length)
    return outcome(['试跑通过', 'Trial passed']);
  if (result?.status === 'failed' && missing.length) {
    const messages = missing.map((check) =>
      'header' in check
        ? [`未找到表头“${check.header}”`, `Column header “${check.header}” was not found`]
        : [`未找到单元格“${check.rowCell}”`, `Cell “${check.rowCell}” was not found`]
    );
    return outcome(
      ['未满足预期', 'Expectations unmet'],
      [messages.map((text) => text[0]).join(' · '), messages.map((text) => text[1]).join(' · ')],
      'error'
    );
  }
  return outcome(verification, undefined, 'warning');
}

function rehearsalOutcome(result: ReturnType<typeof record>): Outcome {
  if (result?.status === 'failed')
    return outcome(['演练失败', 'Rehearsal failed'], undefined, 'error');
  if (result?.status === 'rehearsed' && Array.isArray(result.steps) && result.steps.length) {
    if (Array.isArray(result.missing) && result.missing.length)
      return outcome(['演练需要补充输入', 'Rehearsal needs input'], undefined, 'warning');
    return outcome(['演练完成', 'Rehearsal completed']);
  }
  return outcome(['演练结果待核对', 'Rehearsal result unverified'], undefined, 'warning');
}

/** Translate saved Klein receipts into standard activity data before the Session renders them. */
export const readKleinSessionActivity: ReadRecordedToolActivity = (call) => {
  const trial = call.tool === 'klein.trial';
  const rehearsal = call.tool === 'klein.rehearse';
  const workflow =
    call.operation === 'run_workflow' &&
    typeof call.tool === 'string' &&
    call.tool.startsWith('plugin.native-');
  if (!trial && !rehearsal && !workflow) return;
  const envelope = record(call.output);
  const result = record(
    envelope?.isError === false ? envelope.value : envelope?.isError === true ? undefined : envelope
  );
  const readOutcome = rehearsal ? rehearsalOutcome : trial ? trialOutcome : workflowOutcome;
  const verdict = call.succeeded ? readOutcome(result) : undefined;
  return {
    action: call.declared ?? 'tool',
    ...(verdict ? { outcome: verdict } : {}),
    ...(workflow ? { toolDisplay: { provider: 'Klein', operation: '工作流' } } : {})
  };
};

import assert from 'node:assert/strict';
import { openIsolatedInference } from './harness-efficiency-provider.mjs';
import { runEfficiency } from './harness-efficiency-runner.mjs';

const filler = Array.from({ length: 680 }, (_, n) => `Archived row ${n} ${'-'.repeat(88)}`).join(
  '\n'
);
export const tasks = [
  {
    id: 'graph',
    prompts: [
      '用 tools.load 加载 agent.executePlan，通过一张图核对附件。建立两个并行分支：content 的 A 读取附件、C 使用 A 返回的 resourceId 和 versionRef 再读取；version 的 B 读取同一附件的 digest。所有节点使用 session.resource.read。join 导出 content.C.text 和 version.B.digest，收到工具的终态结果后再回答。从 content.C.text 提取批号与件数，最终只返回批号与件数，用中文逗号隔开，不输出 digest。件数只写数字，省略标签、单位和句号。'
    ]
  },
  {
    id: 'attachment',
    prompts: ['请从附件中提取批号与件数，用中文逗号隔开。件数只写数字，不加单位。只返回这两个值。']
  },
  {
    id: 'brief',
    prompts: ['周一应发 120 箱，实际发了 96 箱。周二又发了剩余数量的一半。这批货还有多少没发？']
  },
  {
    id: 'direct',
    prompts: [
      '这是心算题，不需要计划或工具，直接作答。原价 135 元。先打八折再减 12 元，和先减 12 元再打八折，各多少钱，相差多少？只返回三个数。'
    ]
  },
  {
    id: 'automation-list',
    prompts: ['我目前一共保存了多少个自动化任务？请实际核实，包含已暂停的，只返回数字。']
  },
  {
    id: 'project-read',
    project: { name: '新客回访', description: '负责人代号 NOVA-619，本期回访 43 家。' },
    prompts: [
      '帮我看看“新客回访”项目说明。只返回负责人代号和本期回访家数，用中文逗号隔开，不加单位。'
    ]
  },
  {
    id: 'catalog-status',
    prompts: [
      '请从本机目录核实 KeeCo 创作插件和 Codex 智能体的可用状态，不要安装或启动它们。按上述顺序只给两个原始状态码，用中文逗号隔开。'
    ]
  },
  {
    id: 'project-catalog',
    project: { name: '春季访谈', description: '联络人代号 IRIS-406，录音整理指定使用友声插件。' },
    prompts: [
      '查看“春季访谈”项目说明，再去本机目录核实指定插件的可用状态。不要安装或启动插件。只返回联络人代号和插件原始状态码，用中文逗号隔开。'
    ]
  },
  {
    id: 'planned',
    prompts: [
      '用 agent.plan 记录核对 A、B 两步，然后用 agent.finish 结算。输入已核对，A 的值是 66，B 的值是 63，仅需原样转录；不查询数据库，不需其他工具。最终仅交付一行“A=数字，B=数字”。'
    ]
  },
  {
    id: 'core-readback',
    prompts: [
      '请用 session.resource.read 读取附件，再用 agent.result 读回这次读取的原始 result 回执，核对其中的批号和件数。缺少工具定义时才用 tools.load 加载。必须实际读回原始回执，不能只引用当前输入里的附件文本。最终只返回批号与件数，用中文逗号隔开，不加单位。'
    ]
  },
  {
    id: 'office',
    prompts: [
      '请用 tools.load 搜索 listthemes，再实际查询 Office 的 PPTX 主题目录，从查询返回的内置主题中给我两个不同的主题 ID。只列 ID。'
    ]
  },
  {
    id: 'readback',
    prompts: [
      '搜索 listthemes，实际查询 Office 的 PPTX 主题目录。用 agent.result 读回本次目录调用的原始回执，然后从原始回执给出一个主题 ID。'
    ]
  },
  {
    id: 'office-natural',
    prompts: ['看看 Office 里有哪些 PPT 主题可以用，给我两个内置主题的 ID，只列 ID。']
  },
  {
    id: 'office-route',
    prompts: [
      '请先用 plugins.search 查询本机插件，query 填“Office 主题”。根据目录找到对应的操作，再实际读取 Office 的 PPTX 内置主题。最后只列两个查到的内置主题 ID。'
    ]
  },
  {
    id: 'office-ppt',
    prompts: [
      '帮我做一个 3 页的 PPT，文件名叫“三季度销售复盘”。第 1 页是标题页；第 2 页写三个要点：营收同比增长 12%、新增客户 340 家、平均回款周期 45 天；第 3 页写下一步计划：扩大华东渠道、缩短回款周期。请导出可下载的 PPTX 文件，做完后告诉我文件名和页数。'
    ]
  },
  {
    id: 'history',
    prompts: [
      '这三条是普通对话，无需调用工具。第一批的批号是 QUARTZ-716，状态是待复核。下面是已经归档的抽检流水。收到请只答“收到”。\n' +
        filler.slice(0, Math.floor(filler.length / 2)),
      '追加记录，负责人代号改为 LIME-39。只答“收到”。\n' +
        filler.slice(Math.floor(filler.length / 2)),
      '这次请返回第一批的批号、当前负责人代号和第一批状态。'
    ]
  }
];
tasks.push({
  ...tasks.find((task) => task.id === 'history'),
  id: 'history-compact',
  compactBeforeFinal: true
});
const groups = new Map([
  ['efficiency', ['brief', 'direct', 'history']],
  ['core', ['direct', 'attachment', 'planned', 'graph', 'core-readback', 'history']],
  [
    'transfer',
    [
      'direct',
      'attachment',
      'history',
      'automation-list',
      'project-read',
      'catalog-status',
      'project-catalog'
    ]
  ]
]);
if (import.meta.main) {
  const output = process.argv[2];
  const selected = process.argv[3];
  assert(
    output && (groups.has(selected) || tasks.some((task) => task.id === selected)),
    'Pass a report path and task ID, efficiency, core or transfer.'
  );
  const option = (key) =>
    process.argv.find((arg) => arg.startsWith('--' + key + '='))?.split('=')[1];
  const repeats = Number(option('repeat') ?? 1);
  assert(Number.isInteger(repeats) && repeats >= 1 && repeats <= 10, 'repeat must be 1..10');
  const selectedTasks = (groups.get(selected) ?? [selected]).map((id) =>
    tasks.find((task) => task.id === id)
  );
  const plansEnabled = !process.argv.includes('--without-session-plans');
  const sessionGuidanceVersion = Number(
    option('guidance') ?? (process.argv.includes('--compact-session-guidance') ? 2 : 5)
  );
  const reasoningEffort = option('effort');
  const upstream = await openIsolatedInference(process.stdin);
  await runEfficiency({
    upstream,
    output,
    selectedTasks,
    repeats,
    plansEnabled,
    sessionGuidanceVersion,
    reasoningEffort,
    isolatedInference: true
  });
}

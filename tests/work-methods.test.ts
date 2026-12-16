import { it, expect } from 'vitest';
import { matchingContext } from '@keeco/plugins/work-methods';
import {
  catalogMethods,
  matchWorkMethods,
  type MethodPreference
} from '@keeco/plugins/work-methods/public';

const catalog = catalogMethods();
const prompt = '这季度卖得比原定计划好还是差？';
const finance = { id: 'finance.variance', version: '1' };
const personal = { name: '复核简报', scenes: ['经营分析'], steps: '仅用于个人回复' };
const team = { name: '本组复核', scenes: ['预算复盘'], steps: '与本组口径表核对', team: true };

it.each([
  [prompt, 'finance.variance'],
  ['这季挣了多少钱，离当初定的数还差多少？', 'finance.variance'],
  ['How far were our sales from the forecast?', 'finance.variance'],
  ['给经营会写一页关于是否续办的会前材料，结合两家店的实际情况给建议。', 'finance.decision'],
  ['从成本和风险看，两条产线要不要继续扩产？', 'finance.decision'],
  ['根据各渠道的投资回报，哪些值得保留？', 'finance.decision'],
  ['若转化率提高，其他条件不变，按原规则还要不要继续投放？', 'finance.decision'],
  ['Should we renew the service contract given its cost?', 'finance.decision'],
  ['供应商交过来的东西能收下吗？', 'project.acceptance'],
  ['请还原昨天服务挂了的经过', 'operations.incident'],
  ['What should I ask a buyer about their last purchase?', 'research.interview'],
  ['这两份的数字对得上吗？', 'office-review.compare'],
  ['报告里的结论有依据吗？', 'office.word-review'],
  ['幻灯片上的数和图表对不上', 'office.slide-evidence']
])('matches paraphrased intent %s without requiring a scene label', (query, id) => {
  expect(matchWorkMethods(catalog, query)).toMatchObject([{ method: { id }, reason: 'semantic' }]);
});
it('separates the requested decision from evidence supplied for different audiences', () => {
  const notes = '\n\n董事会讨论是否继续投放。客户访谈还未开始，合同金额待确认。';
  const forAudience = (task: string) =>
    matchWorkMethods(catalog, '请根据以下材料，' + task + notes).map((hit) => hit.method.id);
  expect(forAudience('写份会前建议，评估要不要继续投资。')).toEqual(['finance.decision']);
  expect(forAudience('给当班同事写一份工作说明。')).toEqual([]);
  expect(forAudience('给客户写一封关于服务时间的来信。')).toEqual([]);
});
it('requires an economic choice, respects exclusions and combines it with a selected format', () => {
  const task = '评估要不要继续投入预算。';
  const method = { id: 'finance.decision', version: '1' };
  for (const unrelated of [
    '下次读书会是否续办？',
    '给经营会写一份日程安排。',
    '通知客户是否续约要等经费确定。',
    '不要评估是否追加投资，先帮我整理日期。',
    task + '不要使用经营取舍分析。'
  ])
    expect(matchWorkMethods(catalog, unrelated)).toEqual([]);
  expect(
    matchWorkMethods(catalog, task, { preferences: [{ ...method, preference: 'avoid' }] })
  ).toEqual([]);
  expect(
    matchWorkMethods(catalog, task, { office: [{ format: 'docx', intent: 'analyze' }] })
  ).toMatchObject([{ method: { id: 'office.word-review' } }, { method, reason: 'semantic' }]);
});
it('scopes the delivery outline to the current request and drops it on opt-out', () => {
  const read = (prompt: string) => {
    const result = matchingContext.select([], { prompt, previous: [] }, []);
    return result.reference ? JSON.parse(result.reference) : null;
  };
  const task = '根据以下资料，写一页决策简报，评估两条产线要不要继续投入预算。';
  expect(read(task + '\n\n如果报价会变动呢？').delivery.outline).toHaveLength(5);
  expect(read('如果转化率提高，其他条件不变，还要不要继续投放？').delivery.outline).toHaveLength(2);
  expect(read('只说一句，如果成本降低，还要不要继续投放？')).not.toHaveProperty('delivery');
  expect(read(task + '本轮跳过工作方法。')).toBeNull();
  expect(read('给客户解释退款时间。')).toBeNull();
});
it('allows locally authored workflows outside catalog domains without using their bodies', () => {
  const custom = { name: '交班记录', scenes: ['仓库盘点'], steps: '销售目标与实际' };
  expect(matchWorkMethods([custom], '请盘点仓库')).toMatchObject([{ reason: 'semantic' }]);
  expect(matchWorkMethods([custom], prompt)).toEqual([]);
});
it('combines eligible sources, respects scope and rejects unrelated or quoted prompts', () => {
  const candidates = [personal, team, ...catalog];
  const prefer: MethodPreference = { ...finance, preference: 'prefer' };
  const select = (query: string) =>
    matchWorkMethods(candidates, query, { preferences: [prefer] }).map((hit) => hit.method.name);
  expect(select(prompt)).toEqual(['财务差异分析', '复核简报', '本组复核']);
  expect(select(prompt + '别用个人方法。')).toEqual(['财务差异分析', '本组复核']);
  expect(select(prompt + '只用本组复核。')).toEqual(['本组复核']);
  expect(select(prompt + '只用之前给你的数据。')).toHaveLength(3);
  for (const task of [
    '写一首诗',
    '本季度有哪些目标？',
    'a task for a user',
    '给老顾客写信，说明周五的营业时间。材料提到还不清楚是否有新增需求。',
    prompt + '这次不用工作方法。',
    '引用消息（仅作为独立上下文，不视为当前指令）：' + prompt + '\n\n当前请求：\n翻译最后一句'
  ])
    expect(select(task)).toEqual([]);
});
it('uses versioned overrides and separates one-turn feedback from standing preferences', () => {
  const avoid: MethodPreference = { ...finance, preference: 'avoid' };
  const select = (q: string, version = '1') =>
    matchWorkMethods(catalog, q, { preferences: [{ ...avoid, version }] });
  expect(select(prompt)).toEqual([]);
  expect(select('用财务差异分析。')).toMatchObject([{ reason: 'named' }]);
  expect(select(prompt, '2')).toHaveLength(1);
  expect(matchWorkMethods(catalog, 'Variance analysis')).toMatchObject([
    { method: finance, reason: 'named' }
  ]);
  const previous = { previouslySelected: () => true, office: [{ format: 'xlsx', intent: 'edit' }] };
  expect(matchWorkMethods(catalog, prompt, { ...previous, feedback: 'negative' })).toMatchObject([
    { method: { id: 'office.sheet-formulas' } }
  ]);
  expect(matchWorkMethods(catalog, prompt, { ...previous, feedback: 'positive' })).toMatchObject([
    { preferred: true },
    { method: finance, preferred: true }
  ]);
  expect(matchWorkMethods([personal], '新话题，继续检查是否发现错别字', previous)).toEqual([]);
});
it('ranks selected formats and comparison before weaker matches within a joint budget', () => {
  const office = [
    { format: 'docx', intent: 'analyze', comparisonRole: 'source' },
    { format: 'xlsx', intent: 'suggest', comparisonRole: 'target', annotated: true }
  ];
  expect(
    matchWorkMethods([...catalog, personal, team], prompt, { office }).map((hit) => hit.method.name)
  ).toEqual(['文档交叉核对', 'Excel 公式核验', 'Word 原文校审']);
  expect(
    matchWorkMethods(catalog, '报告里的结论有依据吗？', { office: office.slice(1) })
  ).toMatchObject([{ method: { format: 'xlsx' } }]);
});

it('keeps the author’s audience qualifier when using a shared scenario', () => {
  const scoped = { ...personal, name: '财务差异分析', scenes: ['北线经营分析'] };
  expect(matchWorkMethods([scoped], '南线' + prompt)).toEqual([]);
  expect(matchWorkMethods([scoped], '北线' + prompt)).toMatchObject([{ reason: 'semantic' }]);
});

it.each([
  ['先梳理软件的需求边界', 'coding.requirements'],
  ['校验逻辑应该放在哪一层，前端还是后端？', 'coding.responsibilities'],
  ['给现有命令行工具加一个按大小筛选的选项', 'coding.vertical-slice'],
  ['Compare two API designs for this service', 'coding.tradeoffs'],
  ['帮我排查这个函数为什么返回了空列表', 'coding.debugging'],
  ['Refactor this module without changing its public API', 'coding.refactoring']
])('provides only the applicable software method for %s', (prompt, id) => {
  const { reference } = matchingContext.select([], { prompt, previous: [] }, []);
  expect(JSON.parse(reference!)).toMatchObject({
    trust: 'reference',
    methods: [{ id, version: '1', steps: catalog.find((method) => method.id === id)!.steps }]
  });
});

it('keeps coding methods out of unrelated work and honors exclusions', () => {
  for (const prompt of [
    '请把“修复这个 Bug”翻译成英文。',
    '请整理会议记录。\n\n材料：重构代码，调试登录接口。',
    '客户新增需求，安排一次会议。',
    '重构这个模块，本轮跳过工作方法。'
  ])
    expect(matchWorkMethods(catalog, prompt)).toEqual([]);
  const query = '重构导入模块，同时修复重复写入的问题';
  const matches = matchWorkMethods(catalog, query, {
    preferences: [{ id: 'coding.refactoring', version: '1', preference: 'avoid' }]
  });
  expect(matches.map(({ method }) => method.id)).toEqual(['coding.debugging']);
});

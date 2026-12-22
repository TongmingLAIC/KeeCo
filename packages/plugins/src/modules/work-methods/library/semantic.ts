import { catalogMethods, type WorkMethod } from './catalog.js';

// A supplied source can describe a different task, including a method the user did not select.
export function methodRequest(prompt: string) {
  if (prompt.includes('\n\n当前请求：\n')) return prompt;
  const [intro] = prompt.split(/\r?\n[ \t]*\r?\n/, 1);
  if (
    intro &&
    /(?:以下|下列|下面的?|所附)(?:材料|素材|资料|数据|记录|原文|内容)|(?:following|supplied) (?:data|material|notes)/i.test(
      intro
    )
  )
    return intro;
  return prompt.split(/\r?\n[ \t]*(?:材料|素材|资料|原文|背景|source|data|notes)[：:]/i, 1)[0]!;
}

function economicChoice(text: string) {
  const request = text.replace(/“[^”]*”|「[^」]*」|"[^"]*"/g, '');
  if (/通知|告知|转述|翻译|排班|公开信|邀请函|translate|announce|notify|roster/.test(request))
    return false;
  const business =
    /经营|利润|毛利|收益|盈亏|回报|投资|成本|支出|预算|收入|盈利|经费|资金|产能|投放|销量|销售额|成交率|转化率|客单价|划算|business|profit|return on|invest|cost|budget|revenue|funding|margin|conversion rate|unit price/.test(
      request
    );
  const decision =
    /(?:是否|值不值得|要不要|该不该|应不应该|哪些.{0,12}值得|还值得)[^。?!,;]{0,16}(?:续办|续约|续签|续费|继续|保留|取消|暂停|停止|淘汰|追加|削减|缩减|扩大|扩建|扩产|投入|投资|投放|采购|租赁|外包|上线)|(?:还是|或是).{0,18}(?:合适|划算|值得)|(?:should we|whether to|worth) (?:keep|continue|renew|expand|invest|fund|buy|rent|stop)\w*/.test(
      request
    );
  return business && decision;
}

// Shared concept coordinates let a task and an author's example use different words or languages.
// Corroboration matters: e.g. a number, a date, or "target" alone cannot select a financial method.
const concepts = [
  /预算|原定|预期|计划数|计划值|目标|定额|指标|定的数|当初定的|计划卖|预估|budget|target|forecast|planned/i,
  /实绩|实际|实收|完成了|做到了|账面|本期|actual|realized|achieved/i,
  /差(?:了|着|了整整)?多少|差几|相差多远|多出多少|少了多少|少多少|还差|完成几成|达没达到|偏离|相差|差额|差距|缺口|达成|完成率|完成比例|超额|好还是差|差异|variance|shortfall|gap|attainment|how far|hit (?:our|the)/i,
  /财务|营收|收入|卖得|销售|利润|挣了|赚了|流水|费用|成本|开销|经营|revenue|sales|spent|spend|cost|earnings|financial/i,
  /季度|本季|这季|上季|环比|同比|本月|当月|上月|月报|quarter|monthly|last month/i,
  /两份|各版|两版|另一份|前后版本|多稿|多个文件|跨文档|两边|两份稿|不同版本|versions|both files|two (?:files|documents|drafts)/i,
  /出入|冲突|矛盾|对得上|一致|核对|对照|比对|口径|差别|对不上|agree|inconsisten|contradict|\bmatch\b|discrepanc|reconcil|compare/i,
  /上线|交付|交接|交过来|交来的|交付物|收货|移交|供应商|交齐|handover|delivery|deliverable|vendor|hand.?off/i,
  /验收|收下|签收|合格|清单|标准|符合|约定|合同|达标|条件|criteria|sign.off|acceptance|requirement|contract|checklist/i,
  /故障|事故|宕机|不可用|报错|崩溃|停机|挂了|断网|中断|瘫痪|服务异常|outage|incident|crash|downtime|went down|failure/i,
  /发生了什么|原因|还原|经过|时间线|复盘|恢复|根因|再发生|如何避免|重现|timeline|cause|recover|postmortem|post.mortem|what happened|prevent/i,
  /客户|用户|顾客|受访者|买家|customer|participant|\busers?\b|buyer/i,
  /访谈|走访|回访|痛点|调研|怎么问|提问|提纲|聊聊|遇到.{0,40}困难|interview|research|\bask\b|pain point|survey/i,
  /报告|稿子|原稿|纪要|段落|正文|论据|文字|报告书|\bword\b|docx|passage|draft|paragraph|minutes|report/i,
  /校审|审阅|审稿|审校|说法|核实|结论|证据|依据|润色|措辞|校对|改稿|改写|改原|proofread|claim|conclusion|evidence|rewrite|wording/i,
  /工作表|表格|表里|单元格|xlsx|excel|\bcells?\b|spreadsheet|workbook/i,
  /公式|分母|算对|复算|算错|算得对|计算结果|formula|recalculate|denominator/i,
  /幻灯片|投影片|演示文稿|图表|图例|图文|pptx?|slides?|chart|deck|legend/i
];

// Pair the development task with a software subject. A quoted bug or a business requirement alone is insufficient.
const engineering = [
  /代码|编程|软件|程序|模块|接口|函数|调用方|调用链|组件|前端|后端|命令行|脚本|功能|这段逻辑|\b(?:code|software|programming|modules?|api|functions?|components?|codebase|cli|app|feature|bugs?)\b/i,
  /需求|功能边界|用户故事|预期行为|requirements?|user stor(?:y|ies)|expected behaviou?r/i,
  /职责|分层|哪一?层|哪个模块负责|放在(?:哪|谁)|接口契约|responsibilit|which layer|belongs? in|api contract/i,
  /(?:新增|加).{0,16}(?:功能|支持|选项|参数)|从零|(?:写|开发|实现).{0,16}(?:功能|程序|命令行|脚本)|\b(?:add|implement|build)\b.{0,36}\b(?:feature|support|app|cli|option)\b|from scratch/i,
  /选型|取舍|权衡|实现方案|哪种实现|方案对比|trade-?offs?|alternatives?|\bcompare\b.{0,28}\b(?:implementations|designs)/i,
  /修复|修好|排查|调试|定位|缺陷|\b(?:fix|debug(?:ging)?|troubleshoot|regression)\b/i,
  /重构|迁移旧|拆分|解耦|\b(?:refactor(?:ing)?|decouple|migrate)\b/i
];

function coordinates(text: string, space = concepts) {
  return space.flatMap((pattern, i) => (pattern.test(text) ? [i] : []));
}
function cosine<T>(a: readonly T[], b: readonly T[]) {
  const common = a.filter((x) => b.includes(x)).length;
  return common < 2 ? 0 : common / Math.sqrt(a.length * b.length);
}

// Local scenarios can use vocabulary outside the built-in domains.
function terms(text: string) {
  const tokens = text.toLowerCase().match(/[\p{Script=Han}]+|[a-z]{3,}/gu) ?? [];
  return [
    ...new Set(
      tokens.flatMap((token) =>
        /^[a-z]/.test(token)
          ? [token]
          : Array.from({ length: token.length - 1 }, (_, i) => token.slice(i, i + 2))
      )
    )
  ];
}

const definitions = catalogMethods();
const english = catalogMethods('en');
const profiles = definitions.map((method, index) => ({
  id: method.id,
  aliases: [
    method.name,
    ...method.scenes,
    english[index]!.name.toLowerCase(),
    ...english[index]!.scenes
  ],
  coding: method.domain === 'coding',
  vectors: method.examples.map((example) =>
    coordinates(example, method.domain === 'coding' ? engineering : concepts)
  )
}));

export function semanticMatcher(query: string) {
  const task = coordinates(query);
  const development = coordinates(query.replace(/“[^”]*”|「[^」]*」|"[^"]*"/g, ''), engineering);
  const words = terms(query);
  const scores = profiles.map(({ id, aliases, vectors, coding }) => ({
    id,
    aliases,
    score:
      id === 'finance.decision'
        ? Number(economicChoice(query))
        : Math.max(0, ...vectors.map((vector) => cosine(coding ? development : task, vector)))
  }));
  return (candidate: WorkMethod & { id?: string; examples?: readonly string[] }) => {
    if (candidate.examples)
      return (
        scores.find((profile) => profile.id === candidate.id)?.score ??
        Math.max(0, ...candidate.examples.map((example) => cosine(task, coordinates(example))))
      );
    let score = 0;
    // A method title or its steps cannot broaden the author’s stated scope.
    for (const scene of candidate.scenes) {
      const description = scene.toLowerCase().trim();
      const known = scores.find((profile) =>
        profile.aliases.some((alias) => description.includes(alias))
      );
      if (known) {
        const label = known.aliases.find((alias) => description.includes(alias))!;
        const qualifier = description.replace(label, '').trim();
        if (qualifier && !query.includes(qualifier)) continue;
        score = Math.max(score, known.score);
      }
      const example = terms(scene);
      const overlap = example.filter((word) => words.includes(word)).length;
      if (overlap >= 2 && overlap >= example.length * 0.6)
        score = Math.max(score, cosine(words, example));
      score = Math.max(score, cosine(coordinates(description), task));
    }
    return score;
  };
}

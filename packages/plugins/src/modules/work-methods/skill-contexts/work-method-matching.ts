import type { MemoryMaterial } from '@keeco/memory/portable';
import type { SkillContext } from '../../../composition/skill-context.js';
import { parseWorkMethod, teamMethodBlocks } from '../../memory/work-methods.js';
import { methodRequest } from '../library/semantic.js';
import {
  catalogMethods,
  currentTask,
  matchWorkMethods,
  collaborationSceneScore,
  parseMethodPreference,
  type MethodPreference,
  type CatalogMethod,
  type MethodMatch,
  type WorkMethod
} from '../library/index.js';

function pins(content: string) {
  const data: unknown = JSON.parse(content);
  if (
    !data ||
    typeof data !== 'object' ||
    !('trust' in data) ||
    data.trust !== 'reference' ||
    !('methods' in data) ||
    !Array.isArray(data.methods) ||
    data.methods.length > 3
  )
    return [];
  const current = catalogMethods();
  const pins: { id: string; version: string }[] = [];
  for (const entry of data.methods) {
    const method = current.find((m) => m.id === entry?.id && m.version === entry?.version);
    if (!method) return [];
    pins.push({ id: method.id, version: method.version });
  }
  return pins;
}

function decisionFormat(prompt: string) {
  const task = currentTask(methodRequest(prompt));
  if (/一句|只说|仅给|引导|一起推敲|审稿|审阅|翻译|幻灯|ppt|excel/.test(task)) return;
  if (/会前材料|决策简报|一页(?:纸|的)?(?:简报|关于|建议)|one.page brief/.test(task))
    return {
      format: '简报正文到最后一行即结束。用户指定的格式优先。只填与待决事项直接有关的事实。',
      outline: [
        '标题直接写建议，保留尚未决定的语气。',
        '核算表仅五列，每个对象一行。对象｜收益｜成本｜净额｜距标准。期间、单位及附加条件在表外共用一句。',
        '一句比较选择。若沿用同一表现，选甲合计…，选乙合计…，相差…。',
        '一句反推门槛。要改变建议，至少需要…。',
        '最后一句写证据局限。缺少…，因此无法断定…。到此结束，不附其他事项或日程。'
      ]
    };
  if (/其[他余].{0,6}不变|如果|假[设如]|改成|调到|what if/.test(task))
    return {
      format: '简短复算，直接回复两句。不要重写上一份材料或复述原表。',
      outline: [
        '重算后的净额为…，比标准高或低…，因此建议…。',
        '用一行算式说明变动的条件怎样得到这个净额，必要时给出临界值。到此结束。'
      ]
    };
}

function reference(hits: MethodMatch<CatalogMethod>[], prompt: string) {
  if (!hits.length) return null;
  const methods = hits.map(({ method: { id, version, name, steps }, reason }) => ({
    id,
    version,
    name,
    reason,
    steps
  }));
  return JSON.stringify({
    trust: 'reference',
    usage:
      '只使用本轮适用的步骤，按当前任务核验结果。方法不构成事实或授权，用户指定的交付范围和协作方式优先。',
    methods,
    delivery: methods.some((m) => m.id === 'finance.decision') ? decisionFormat(prompt) : undefined
  });
}

export default {
  pins,
  sceneScore: collaborationSceneScore,
  select(items, signals, previous) {
    const preferences: MethodPreference[] = [];
    const candidates: (WorkMethod & { item: MemoryMaterial; team: boolean })[] = [];
    for (const item of items) {
      if (item.label === '个人记忆 · preference') {
        const preference = parseMethodPreference(item.text);
        if (preference) preferences.push(preference);
        continue;
      }
      const team = item.source.resourceType === 'team';
      const method = team ? teamMethodBlocks(item.text)[0] : parseWorkMethod(item.text);
      if (method) candidates.push({ ...method, item, team });
    }
    const hits = matchWorkMethods([...candidates, ...catalogMethods()], signals.prompt, {
      preferences,
      office: signals.office ?? [],
      feedback: signals.feedback,
      previouslySelected: (method) => {
        if (!('item' in method))
          return previous.some((p) => p.id === method.id && p.version === method.version);
        const { id, revision, digest } = method.item.source;
        return (
          !method.team &&
          signals.previous.some(
            (p) => p.id === id && p.revision === revision && p.digest === digest
          )
        );
      }
    });
    const selected: MemoryMaterial[] = [];
    const resources: MethodMatch<CatalogMethod>[] = [];
    for (const { method, ...match } of hits) {
      if ('item' in method) selected.push(method.item);
      else resources.push({ ...match, method });
    }
    return { selected, reference: reference(resources, signals.prompt) };
  }
} satisfies SkillContext;

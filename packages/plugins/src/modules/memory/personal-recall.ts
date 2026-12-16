import type { activeSkillContexts, RecallSignals } from '../../composition/skill-context.js';
import {
  currentTask,
  sceneScore,
  parseWorkMethod,
  skipsWorkMethods,
  teamMethodBlocks
} from './work-methods.js';
import { parseCollaborationPreference, type CollaborationMethod } from './collaboration.js';
import { contextSearchTerms } from '@keeco/harness';
import type { MemoryMaterial } from '@keeco/memory/portable';

const operations: Record<Exclude<CollaborationMethod, 'custom'>, RegExp> = {
  draft: /起草|拟稿|写一(?:份|版|封|篇|段)|帮我写|直接写|\bdraft (?:me |a |the )/i,
  discuss: /一起(?:推敲|讨论|分析)|比较.*取舍|think through|weigh the options/i,
  recommend:
    /直接(?:说|告诉)|给(?:出|我)?(?:一句)?(?:结论|判断|建议|答案)|帮我决定|\brecommend\b|give me (?:the |your )?(?:answer|decision)/i,
  guide: /引导(?:我|思考)|启发我|一次只问|guide (?:me|my thinking)|coach me/i,
  review:
    /审稿|审阅|检查(?:一下)?[^。！？\n]{0,32}(?:稿|周报|报告)|检查现稿|review (?:my|this|the) (?:draft|report)/i,
  follow: /跟进|跟踪进度|提醒我|follow up|remind me/i
};

function personalEntry(item: MemoryMaterial) {
  return (
    item.source.provider === 'keeco.memory' &&
    item.source.resourceType === 'personal' &&
    item.source.part === 'entry' &&
    item.visibility === 'private'
  );
}

function personalPreference(item: MemoryMaterial) {
  return (
    personalEntry(item) &&
    item.label === '个人记忆 · preference' &&
    item.text.startsWith('KeeBot · ')
  );
}

const evidenceBoundary =
  '本轮要求和用户在该场景注明的具体做法优先于默认格式。不要替用户设计流程。材料未载明的处置路径一律省略，包括假设、备选方案和文末建议。即使用户想继续推进，也只能核查现有条件和证据，不要建议特批、变更审批、找人确认或通知他人。用户明确要求设计新流程时才可另行提出，并标明是新建议。';

const guide =
  '本轮默认采用引导思考。用户自己找答案。最终答复、工具收尾和进度消息合计只允许发一个简短中立的开放问句，用用户的语言。不要带出具体线索、数字、材料原话、差异、判断或建议，不复述，不列选项，不暗示对错。仅在用户明确要求揭晓时直接回答。';

const nextQuestions = {
  criteria:
    guide +
    '用户已经核实事实，不重问事实或从哪里入手。现在只问判断标准。可以直接问「你会用什么标准来判断？」',
  conclusion:
    guide +
    '用户已补充判断依据，沿用已知条件，不重问事实或标准。现在只请用户自己推断。可以直接问「结合刚才的核实，你得出了什么结论？」',
  check:
    guide +
    '沿用已有判断，不再问结论或标准。现在只问什么证据能推翻这个判断。可以直接问「什么情况会让你改变判断？」',
  reflect:
    guide +
    '回顾最近的问题，不能重问或同义改写。请用户自己选择尚未解决的一点，例如「你还想弄清什么？」'
};

function nextQuestion(query: string, last: string) {
  if (/改变判断|推翻|反例|change your mind/i.test(last)) return 'reflect';
  if (
    /得出|结论|推断|conclusion/i.test(last) ||
    /我认为|我觉得|我的判断|结论是|i think/.test(query)
  )
    return 'check';
  if (
    /标准|条件|规则|门槛|条款|criteria|threshold|requirement|rule/.test(query) ||
    /标准|条件|规则|门槛|criteria|standard|threshold/i.test(last)
  )
    return 'conclusion';
  return 'criteria';
}

const styles: Readonly<Record<CollaborationMethod, string>> = Object.freeze({
  draft:
    evidenceBoundary +
    '本轮默认采用直接起草。只交付一份可直接使用的正文。紧扣已有事实、适用条件和有据可查的结论，缺项写待核实。不要写分析过程、假设、额外行动或文末追问。最后一句仍应属于正文。没有指定体裁时写一段简短的成稿。',
  discuss:
    evidenceBoundary +
    '本轮默认采用一起推敲。在现有约束内，比较两种可行的处理思路和各自代价。若只剩一种结论，比较两种核实证据或呈现结论的方式，绝不把突破规则作为选项。把选择留给用户。以一个关于取舍的问题结束。',
  recommend:
    evidenceBoundary +
    '本轮默认采用给出判断。先给出明确判断，然后只说明一项核心依据与可改变判断的事实证据，至此结束。把提问中的预设反过来再核验一次。建议与实绩一致，不推测政策、规则的变化或安排，不附行动清单。',
  guide:
    guide +
    '先从尚未核实的事实入手，问一个作答点，例如「你想先核实哪项事实？」。已经说清的内容不再问，不能重问或改写以前问过的问题。',
  review:
    evidenceBoundary +
    '本轮默认采用检查现稿。只交付有原文依据的审稿意见。每项限定在原文片段、现有材料可证实的问题、保留原意的替换句。同一处只改一次。按影响排列，最后一条替换句结束即停。若无可证实的问题就简短说明。不要在结尾添加补充或猜测。只改稿，不设计后续流程。',
  follow:
    evidenceBoundary +
    '本轮默认采用持续跟进。先判断是否已有复查时间。没有时间时，整条回复只问时间，例如「你打算什么时候复查？」一个问号后立即结束。此时不提标准、不另做确认、不提出代办。已有时间时，只用一句话确认时间和已有验收标准，不再提问。只在有新增进展时补一句，全文不超过60个汉字。省略标题、清单和回顾。偏好不构成交办。用户自行处理时，以「你」作主语，直接复述用户自己的时间和完成条件，不承诺代办。没有真实写入回执时严禁说已记下、已记录、已安排、到时提醒或类似的话。未明确交办不得安排、记录或发送。只按实际工具回执报告执行结果。',
  custom:
    '用户为当前场景选择了自定义协作方式。参考本轮有效个人偏好中描述的工作顺序和表达形式，无需套用其他方法。'
});

export const collaborationInstructions: Readonly<Record<string, string>> = Object.freeze({
  ...styles,
  ...nextQuestions
});

function workMethod(item: MemoryMaterial) {
  if (personalEntry(item) && item.label === '个人记忆 · workflow')
    return parseWorkMethod(item.text);
  if (
    item.source.provider === 'keeco.memory' &&
    item.source.resourceType === 'team' &&
    item.source.part.startsWith('method:')
  )
    return teamMethodBlocks(item.text)[0];
}

export function collaborationMethod(items: readonly MemoryMaterial[], variant?: string) {
  const preferred = items.filter(personalPreference);
  const style =
    preferred.length === 1
      ? parseCollaborationPreference({ kind: 'preference', text: preferred[0]!.text })?.method
      : undefined;
  const key =
    style === 'guide' && variant && Object.hasOwn(nextQuestions, variant) ? variant : style;
  return key;
}

function continuingAnswer(query: string) {
  return (
    query.length > 0 &&
    query.length <= 360 &&
    !/换个|换一|另一个|另外|新话题|新任务|重新开始|帮我|请你|请帮|我(?:想|要|需要)(?:写|做|查|起草|翻译|准备)|\?|？|new (?:topic|task)|instead/.test(
      query
    ) &&
    /^(?:我(?:们)?(?:已|刚刚?核|又|查|核|会|打算|认为|觉得|判断|选|确认|想先|的)|已|刚|按|先|确认|是|对|好|再|还|继续|下一个|结果|目标|依据|标准|时间|周|星期|今天|明天|后天|下周|本周|下午|上午|[0-9]|i |we |yes|no\b|continue|next|today|tomorrow|on )|(?:核实|核对|条件|条款|门槛|结论)(?:是|了|就是|没变)/.test(
      query
    )
  );
}

/** Match only the owner's current request. Memory bodies cannot recruit other preferences. */
export function personalRecall(
  items: readonly MemoryMaterial[],
  signals: RecallSignals,
  contexts: Awaited<ReturnType<typeof activeSkillContexts>> = [],
  preview = false
) {
  const { prompt, previous, lastReply = '' } = signals;
  const query = currentTask(prompt);
  const instruction = query.replace(
    /(?:不要|不用|无需|别|不必|do not |don't )[^，。！？,;.!?]{1,24}/g,
    ''
  );
  const scorers = contexts.map(({ context }) => context.sceneScore?.(instruction));
  const preferenceScore = (scene: string) =>
    Math.max(sceneScore(scene, instruction), ...scorers.map((score) => score?.(scene) ?? 0));
  const requested = (Object.keys(operations) as (keyof typeof operations)[]).filter((key) =>
    operations[key].test(instruction)
  );
  const optOut =
    /(?:忽略|(?:不要|别|不)(?:再)?(?:使用|参考|检索|调用|读取|用))(?:我的)?(?:之前的|以往的|已保存的)?(?:个人|协作)?(偏好|记忆)|(?:ignore|(?:do not|don't|don’t) use) (?:my )?(?:personal |saved )?(preferences|memory|memories)\b/g;
  const skipped = Array.from(query.matchAll(optOut), (match) => match[1] ?? match[2]);
  const skipPersonal = skipped.some((kind) => kind !== '偏好' && kind !== 'preferences');
  const skipMethods = skipsWorkMethods(query);
  const candidates: MemoryMaterial[] = [];
  const selected: MemoryMaterial[] = [];
  const carry: MemoryMaterial[] = [];

  const prior = (item: MemoryMaterial) =>
    previous.some(
      (p) =>
        p.id === item.source.id &&
        p.revision === item.source.revision &&
        p.digest === item.source.digest
    );

  const terms = contextSearchTerms(query);
  const other: MemoryMaterial[] = [];
  const matches: { item: MemoryMaterial; score: number }[] = [];
  for (const item of items) {
    if (skipPersonal && item.source.resourceType === 'personal') continue;
    if (skipped.length && personalEntry(item) && item.label === '个人记忆 · preference') continue;
    if (
      personalEntry(item) &&
      item.label === '个人记忆 · preference' &&
      item.text.startsWith('KeeCo · work-method · ')
    ) {
      if (!skipMethods) candidates.push(item);
      continue;
    }
    const method = workMethod(item);
    if (method) {
      if (!skipMethods) {
        candidates.push(item);
        if (
          preview &&
          !/(?:不用|忽略|不要|别用)(?:团队|企业|组织)方法/.test(query) &&
          method.scenes.some((scene) => sceneScore(scene, instruction))
        )
          selected.push(item);
      }
      continue;
    }
    if (!personalPreference(item)) {
      // The lexical ranker fills unused slots even at score zero. Keep unrelated private facts out.
      if (
        personalEntry(item) &&
        item.label !== '个人记忆 · preference' &&
        ![...contextSearchTerms(item.text)].some((term) => terms.has(term))
      )
        continue;
      other.push(item);
      continue;
    }
    if (skipMethods) continue;
    const pref = parseCollaborationPreference({ kind: 'preference', text: item.text });
    if (!pref) continue;
    if (pref.method !== 'custom' && requested.length && !requested.includes(pref.method)) continue;
    if (
      pref.method === 'guide' &&
      /(?:不要|别|不用|无需)(?:再)?(?:提问|问我|反问)|no questions|don.t ask/i.test(query)
    )
      continue;
    if (
      pref.method !== 'custom' &&
      operations[pref.method].test(query) &&
      !operations[pref.method].test(instruction)
    )
      continue;
    if (
      signals.feedback === 'negative' &&
      prior(item) &&
      (pref.method === 'custom' || !requested.includes(pref.method))
    )
      continue;
    const score = preferenceScore(pref.scene);
    if (score) matches.push({ item, score });
    else if (
      signals.feedback !== 'negative' &&
      (pref.method === 'guide' || pref.method === 'follow') &&
      prior(item)
    )
      carry.push(item);
  }
  matches.sort((a, b) => b.score - a.score);
  const [first, second] = matches;
  // Avoid guessing between competing defaults. A fresh instruction still reaches the model.
  const references = new Map<string, string>();
  if (!skipMethods) {
    for (const { id, context, pins } of contexts) {
      const result = context.select(candidates, signals, pins);
      // An extension can rank authorized slices, never introduce or rewrite memory.
      for (const item of result.selected)
        if (candidates.includes(item) && !selected.includes(item)) selected.push(item);
      if (result.reference) references.set(id, result.reference);
    }
  }
  const preferred = first
    ? first.score !== second?.score
      ? first.item
      : undefined
    : selected.every(prior) && carry.length === 1 && continuingAnswer(query)
      ? carry[0]
      : undefined;
  const priority = preferred ? [preferred, ...selected] : selected;
  const variant =
    preferred && prior(preferred) && collaborationMethod([preferred]) === 'guide'
      ? nextQuestion(query, lastReply)
      : undefined;
  return { items: [...priority, ...other], priority, variant, references };
}

import type { SessionGoalAcceptance } from '@keeco/contracts';

type Attachment = NonNullable<SessionGoalAcceptance['attachments']>[number];
type Prepared = { attachmentId: string; name?: string | undefined };
type Range = 'all' | 'text' | number[];

function pageNumber(token: string) {
  if (/^\d+$/.test(token)) return Number(token);
  if (!/^(?:[一二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)$/u.test(token))
    return 0;
  const digit = (char: string) => '〇一二三四五六七八九'.indexOf(char);
  const [tens, units] = token.split('十');
  if (units === undefined) return token.length === 1 ? digit(token) : 0;
  return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0);
}

function requestedRange(text: string): Range | undefined {
  if (
    /仅供参考|仅作参考|只作参考|跳过|不必|无需|不用|不要|排除|\b(?:skip|exclude|ignore|not|except|reference only|just context|for context)\b/iu.test(
      text
    )
  )
    return;
  const prefix = text.match(/前\s*([0-9一二三四五六七八九十]+)\s*页|\bfirst\s+(\d+)\s+pages\b/iu);
  const page = text.match(
    /第\s*([0-9一二三四五六七八九十]+)(?:\s*页?\s*[-—~至到]\s*第?\s*([0-9一二三四五六七八九十]+))?\s*页|\bpages?\s+(\d+)(?:\s*(?:[-—~]|to|through)\s*(\d+))?\b/iu
  );
  if (prefix || page) {
    const first = prefix ? 1 : pageNumber(page![1] ?? page![3]!);
    const last = pageNumber(prefix?.[1] ?? prefix?.[2] ?? page?.[2] ?? page?.[4] ?? String(first));
    if (
      Number.isSafeInteger(first) &&
      first > 0 &&
      Number.isSafeInteger(last) &&
      last >= first &&
      last - first < 4000
    )
      return Array.from({ length: last - first + 1 }, (_, i) => first + i);
    return;
  }
  if (
    /逐页|每一?页|所有页|全部页|\b(?:page[ -]by[ -]page|every page|each page|all pages|pages\b.{0,100}\bone by one)\b/iu.test(
      text
    )
  )
    return 'all';
  if (
    /全文|通读|整份|全篇|\b(?:full text|in full|entire (?:file|document|pdf|attachment|[\w-]+\.\w+))\b/iu.test(
      text
    )
  )
    return 'text';
}

function namedInputs(ids: string[], files: readonly Prepared[]) {
  const names = new Map<string, string | null>();
  for (const { attachmentId, name } of files) {
    if (!name || !ids.includes(attachmentId)) continue;
    const full = name.normalize('NFKC').trim();
    for (const alias of [full, full.replace(/\.[^.]+$/u, '')]) {
      if (!alias || alias.length > 512) continue;
      const key = alias.length === 1 ? alias : alias.toLowerCase();
      names.set(key, names.has(key) && names.get(key) !== attachmentId ? null : attachmentId);
    }
  }
  return (phrase: string) => {
    const found = new Set<string>();
    for (const [name, id] of names) {
      if (!id) continue;
      const text = name.length === 1 ? phrase : phrase.toLowerCase();
      let at = text.indexOf(name);
      while (at >= 0) {
        if (
          !/[a-z0-9_]/iu.test(text[at - 1] ?? '') &&
          !/[a-z0-9_]/iu.test(text[at + name.length] ?? '')
        ) {
          found.add(id);
          break;
        }
        at = text.indexOf(name, at + name.length);
      }
    }
    return [...found];
  };
}

/** File names are taken from authorized input parts, never the completion report.
 * Without a unique name or an explicit group, keep ambiguous multi-file requests unbound. */
function requestedAttachments(text: string, ids: string[], files: readonly Prepared[]) {
  const named = namedInputs(ids, files);
  const collective =
    ids.length === 2 &&
    !named(text).length &&
    !/参考|背景|\b(?:reference|background|context)\b/iu.test(text);
  const ranges = new Map<string, Range>();
  const phrases = text.split(/[，,；;。!?\n]|\.\s+/u);
  for (const phrase of phrases) {
    const clauses = phrase.split(/\b(?:and|with|against|but)\b|以及|同时|并且|并|和|与/iu);
    const parts =
      clauses.filter((clause) => requestedRange(clause)).length > 1 ||
      clauses.some((clause) =>
        /参考|背景|摘要|总结|概述|不要|无需|\b(?:reference|context|background|summarize|outline|summary|not)\b/iu.test(
          clause
        )
      )
        ? clauses
        : [phrase];
    for (const part of parts) {
      const range = requestedRange(part);
      if (!range) continue;
      const targets = named(part);
      if (
        !targets.length &&
        (ids.length === 1 ||
          (ids.length === 2 && /两份|两个|\bboth\b/iu.test(part)) ||
          /所有(?:附件|文件|文档)|全部(?:附件|文件|文档)|\b(?:all|each|every) (?:attached )?(?:files?|documents?|attachments?|pdfs?)\b/iu.test(
            part
          ) ||
          (collective &&
            part === phrase &&
            range === 'all' &&
            /比对|对比|\bcompare\b/iu.test(part) &&
            !/仅|只|其中|\bonly\b|\.(?:pdf|docx|xlsx|pptx|txt)\b/iu.test(part)))
      )
        targets.push(...ids);
      for (const id of targets) {
        const prior = ranges.get(id);
        if (prior === 'all' || (prior === 'text' && Array.isArray(range))) continue;
        ranges.set(
          id,
          Array.isArray(range) && Array.isArray(prior) ? [...new Set([...prior, ...range])] : range
        );
      }
    }
  }
  const attachments: Attachment[] = [];
  for (const [attachmentId, pages] of ranges)
    attachments.push(pages === 'text' ? { attachmentId } : { attachmentId, pages });
  return attachments.length ? attachments : undefined;
}

export function resolveGoalAcceptance(
  objective: string,
  selected: readonly string[],
  policy?: SessionGoalAcceptance,
  files: readonly Prepared[] = []
): SessionGoalAcceptance | undefined {
  const text = objective
    .normalize('NFKC')
    .replace(/[^\S\n]+/gu, ' ')
    .trim();
  const ids = [...new Set(selected)];
  const attachments =
    policy?.attachments ?? (ids.length ? requestedAttachments(text, ids, files) : undefined);
  const observe =
    !attachments?.length &&
    /^(?:仅|只)(?:观察|记录|复现)|^(?:only (?:observe|record|reproduce)|observe only)\b/iu.test(
      text
    ) &&
    !/修复|验证|核验|交付|\b(?:fix|verify|deliver)\b/iu.test(text);
  if (!policy && !attachments && !observe) return;
  return {
    ...policy,
    purpose: policy?.purpose ?? (observe ? 'observation' : 'verification'),
    ...(attachments ? { attachments } : {})
  };
}

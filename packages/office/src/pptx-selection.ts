import { scopeAuthorizeCommand, type ReviewScope, type ScopedCommand } from './review-scope.js';

const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
export const hasPptxTextRange = (scope: ReviewScope): boolean =>
  scope.format === 'pptx' && (scope.endCharacter ?? 0) > 0;

type Paragraph = { paragraphId: string; text: string };
type ElementText = { elementId: string; slideId: string; paragraphs: Paragraph[] };
function elementsOf(metadata: unknown): ElementText[] | undefined {
  if (!record(metadata)) return undefined;
  const view = record(metadata['inspect']) ? metadata['inspect'] : metadata;
  if (!Array.isArray(view['slides'])) return undefined;
  const elements: ElementText[] = [];
  for (const slide of view['slides']) {
    if (!record(slide) || typeof slide['slideId'] !== 'string' || !Array.isArray(slide['elements']))
      return undefined;
    for (const element of slide['elements']) {
      if (!record(element) || typeof element['elementId'] !== 'string') return undefined;
      if (!Array.isArray(element['paragraphs'])) continue;
      const paragraphs: Paragraph[] = [];
      for (const paragraph of element['paragraphs']) {
        if (
          !record(paragraph) ||
          typeof paragraph['paragraphId'] !== 'string' ||
          typeof paragraph['text'] !== 'string'
        )
          return undefined;
        paragraphs.push({ paragraphId: paragraph['paragraphId'], text: paragraph['text'] });
      }
      if (
        element['truncated'] === true ||
        (typeof element['text'] === 'string' &&
          element['text'] !== paragraphs.map((p) => p.text).join('\n'))
      )
        continue;
      elements.push({ elementId: element['elementId'], slideId: slide['slideId'], paragraphs });
    }
  }
  return elements;
}

/** Scalar offsets address paragraph text joined with one LF, as the native inspect does.
 * Resolve paragraph IDs from the sealed document, never from model-supplied offsets. */
export function pptxTextBatchCoverage(
  metadata: unknown,
  scopes: readonly ReviewScope[],
  commands: readonly ScopedCommand[]
): ReviewScope[] | undefined {
  const elements = elementsOf(metadata);
  if (!elements || scopes.some((scope) => scope.format !== 'pptx')) return undefined;
  const view = record(metadata) && record(metadata['inspect']) ? metadata['inspect'] : metadata;
  const ownersByElement = new Map<string, string>();
  if (record(view) && Array.isArray(view['slides'])) {
    for (const slide of view['slides']) {
      if (
        !record(slide) ||
        typeof slide['slideId'] !== 'string' ||
        !Array.isArray(slide['elements'])
      )
        return undefined;
      for (const item of slide['elements']) {
        if (!record(item) || typeof item['elementId'] !== 'string') return undefined;
        if (ownersByElement.has(item['elementId'])) return undefined;
        ownersByElement.set(item['elementId'], slide['slideId']);
      }
    }
  }
  const moving = scopes.map((scope) => ({ ...scope }));
  for (const scope of scopes.filter(hasPptxTextRange)) {
    const element = elements.find(
      (e) => e.slideId === scope.slideId && e.elementId === scope.elementId
    );
    if (
      !element ||
      scope.endCharacter! > [...element.paragraphs.map((p) => p.text).join('\n')].length
    )
      return undefined;
  }
  const covered = new Set<number>();
  for (const command of commands) {
    const element = elements.find((e) => e.elementId === command.elementId);
    const ranged = moving.some(
      (s, i) => hasPptxTextRange(scopes[i]!) && s.elementId === command.elementId
    );
    if (!ranged) {
      const owners = moving.flatMap((s, i) =>
        !hasPptxTextRange(scopes[i]!) &&
        (!command.elementId ||
          !s.slideId ||
          ownersByElement.get(command.elementId) === s.slideId) &&
        scopeAuthorizeCommand(s, 'transact', command)
          ? [i]
          : []
      );
      if (!owners.length) return undefined;
      owners.forEach((i) => covered.add(i));
      continue;
    }
    if (
      !element ||
      !['replaceTextRange', 'setTextRangeStyle'].includes(command.type) ||
      !record(command.range)
    )
      return undefined;
    const { startScalar, endScalar } = command.range;
    if (!Number.isSafeInteger(startScalar) || !Number.isSafeInteger(endScalar)) return undefined;
    const start = startScalar as number,
      end = endScalar as number;
    let left: number;
    let right: number;
    let chars: string[];
    let paragraph: Paragraph | undefined;
    if (command.type === 'setTextRangeStyle') {
      chars = [...element.paragraphs.map((p) => p.text).join('\n')];
      left = start;
      right = end;
    } else {
      if (typeof command.text !== 'string') return undefined;
      paragraph = element.paragraphs.find((p) => p.paragraphId === command.paragraphId);
      if (!paragraph) return undefined;
      chars = [...paragraph.text];
      let offset = 0;
      for (const p of element.paragraphs) {
        if (p === paragraph) break;
        offset += [...p.text].length + 1;
      }
      left = offset + start;
      right = offset + end;
    }
    if (
      start < 0 ||
      end < start ||
      end > (command.type === 'setTextRangeStyle' ? chars.length : [...paragraph!.text].length) ||
      command.expectedText !== chars.slice(start, end).join('')
    )
      return undefined;
    const owners = moving.flatMap((s, i) => {
      if (s.slideId !== element.slideId || s.elementId !== element.elementId) return [];
      const allowed = hasPptxTextRange(scopes[i]!)
        ? left >= (s.startCharacter ?? 0) && right <= s.endCharacter!
        : scopeAuthorizeCommand(s, 'transact', command);
      return allowed ? [i] : [];
    });
    if (!owners.length) return undefined;
    owners.forEach((i) => covered.add(i));
    if (command.type === 'setTextRangeStyle') continue;
    if (!paragraph || typeof command.text !== 'string') return undefined;
    const replacementText = command.text;
    const length = [...replacementText].length,
      delta = length - (right - left);
    for (const [i, s] of moving.entries()) {
      if (
        !hasPptxTextRange(scopes[i]!) ||
        s.elementId !== element.elementId ||
        s.slideId !== element.slideId
      )
        continue;
      const a = s.startCharacter ?? 0,
        b = s.endCharacter!;
      if (left === right && left >= a && left <= b) s.endCharacter = b + length;
      else if (right <= a) {
        s.startCharacter = a + delta;
        s.endCharacter = b + delta;
      } else if (left < b) {
        s.startCharacter = Math.min(a, left);
        s.endCharacter = Math.max(left + length, b + delta);
      }
    }
    paragraph.text = [...chars.slice(0, start), replacementText, ...chars.slice(end)].join('');
  }
  return scopes.filter((_, i) => covered.has(i));
}

/** Retain only selected text; no full runs, notes, chart data, alt text or siblings.
 * The explicit paragraph-native ranges let the Agent issue bounded native edits. */
export function selectedPptxMetadata(
  metadata: unknown,
  scopes: readonly ReviewScope[]
): Record<string, unknown> | undefined {
  if (!record(metadata)) return undefined;
  const view = record(metadata['inspect']) ? metadata['inspect'] : metadata;
  if (!Array.isArray(view['slides'])) return undefined;
  const slides: Record<string, unknown>[] = [];
  for (const slide of view['slides']) {
    if (!record(slide) || !Array.isArray(slide['elements'])) return undefined;
    const matching = scopes.filter((s) => !s.slideId || s.slideId === slide['slideId']);
    if (!matching.length) continue;
    if (matching.some((s) => !s.elementId)) {
      slides.push(slide);
      continue;
    }
    const elements: Record<string, unknown>[] = [];
    for (const element of slide['elements']) {
      if (!record(element)) return undefined;
      const targets = matching.filter((s) => s.elementId === element['elementId']);
      if (!targets.length) continue;
      if (targets.some((s) => !hasPptxTextRange(s))) {
        elements.push(element);
        continue;
      }
      // A second filtering pass must not recover or invent previously omitted text.
      const sourceRanges: Record<string, unknown>[] = [];
      if (Array.isArray(element['textRanges'])) {
        for (const range of element['textRanges']) {
          if (!record(range)) return undefined;
          sourceRanges.push(range);
        }
      } else {
        const parsed = elementsOf({ slides: [{ ...slide, elements: [element] }] })?.[0];
        if (!parsed) return undefined;
        let offset = 0;
        for (const paragraph of parsed.paragraphs) {
          const length = [...paragraph.text].length;
          sourceRanges.push({
            paragraphId: paragraph.paragraphId,
            startCharacter: offset,
            endCharacter: offset + length,
            startScalar: 0,
            endScalar: length,
            text: paragraph.text
          });
          offset += length + 1;
        }
        if (targets.some((s) => s.endCharacter! > Math.max(0, offset - 1))) return undefined;
      }
      const textRanges: Record<string, unknown>[] = [];
      for (const source of sourceRanges) {
        if (
          typeof source['text'] !== 'string' ||
          typeof source['startCharacter'] !== 'number' ||
          typeof source['endCharacter'] !== 'number' ||
          typeof source['startScalar'] !== 'number'
        )
          return undefined;
        for (const target of targets) {
          const start = Math.max(target.startCharacter ?? 0, source['startCharacter']);
          const end = Math.min(target.endCharacter!, source['endCharacter']);
          if (start >= end) continue;
          const local = start - source['startCharacter'];
          const range = {
            paragraphId: source['paragraphId'],
            startCharacter: start,
            endCharacter: end,
            startScalar: source['startScalar'] + local,
            endScalar: source['startScalar'] + local + end - start,
            text: [...source['text']].slice(local, local + end - start).join('')
          };
          if (!textRanges.some((r) => JSON.stringify(r) === JSON.stringify(range)))
            textRanges.push(range);
        }
      }
      elements.push({ elementId: element['elementId'], textRanges });
    }
    slides.push({ slideId: slide['slideId'], elements });
  }
  return { protocolVersion: view['protocolVersion'], partial: true, slides };
}

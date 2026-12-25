import { utf8Decode, utf8Encode } from './bytes.js';
import { OfficeError } from './protocol.js';
import { planTextBodyEdit } from './text-edit.js';
import { applyBytePatches, directChildren, NS, type XmlElement } from './xml.js';

/** Reuse complete native run XML, changing only text nodes when a run is split.
 * Paragraph properties and untouched paragraphs are copied from their source. */
export function preserveTextBodyRuns(
  bytes: Uint8Array,
  paragraphs: XmlElement[],
  text: string
): string {
  if (!paragraphs.length)
    throw new OfficeError(
      'unsupportedFeature',
      'This text body has no native paragraph to preserve.'
    );
  const raw = (node: XmlElement) => utf8Decode(bytes.subarray(node.start, node.end));
  const sources = paragraphs.map((paragraph) => {
    const runs = paragraph.children.filter(
      (child): child is XmlElement =>
        child.kind === 'element' &&
        child.ns === NS.drawing &&
        ['r', 'fld', 'br'].includes(child.localName)
    );
    return {
      paragraph,
      runs,
      textRuns: runs.map((run) => {
        if (run.localName === 'br') return { text: '', node: run, run, softBreak: true };
        const texts = directChildren(run, NS.drawing, 't');
        if (run.localName !== 'r' || texts.length !== 1)
          throw new OfficeError(
            'unsupportedFeature',
            'Structural text editing requires ordinary native text runs; fields must remain unchanged.'
          );
        const node = texts[0]!;
        const text = node.children
          .map((child) => (child.kind === 'text' ? child.text : ''))
          .join('');
        return { text, node, run };
      })
    };
  });
  const logicalBefore = sources
    .map((source) => source.textRuns.map((run) => (run.softBreak ? '\n' : run.text)).join(''))
    .join('\n');
  const usedMarkers = new Set([logicalBefore, text]);
  let softBreakMarker = '\uE000';
  while ([...usedMarkers].some((value) => value.includes(softBreakMarker))) {
    const next = softBreakMarker.codePointAt(0)! + 1;
    if (next > 0xf8ff)
      throw new OfficeError('operationInvalid', 'Unable to reserve an internal soft-break marker.');
    softBreakMarker = String.fromCodePoint(next);
  }
  const markedSources = sources.map((source) => ({
    ...source,
    textRuns: source.textRuns.map((run) =>
      run.softBreak ? { ...run, text: softBreakMarker } : run
    )
  }));
  const softBreakOffsets: number[] = [];
  let sourceOffset = 0;
  for (const [paragraphIndex, source] of sources.entries()) {
    for (const run of source.textRuns) {
      if (run.softBreak) softBreakOffsets.push(sourceOffset++);
      else sourceOffset += [...run.text].length;
    }
    if (paragraphIndex < sources.length - 1) sourceOffset++;
  }
  const left = [
    ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(logicalBefore)
  ].map((part) => part.segment);
  const right = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(
    (part) => part.segment
  );
  let prefix = 0;
  let suffix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - suffix - 1] === right[right.length - suffix - 1]
  )
    suffix++;
  const scalarLength = (value: string) => [...value].length;
  const changedStart = scalarLength(left.slice(0, prefix).join(''));
  const changedEnd =
    scalarLength(logicalBefore) - scalarLength(left.slice(left.length - suffix).join(''));
  const delta = scalarLength(text) - scalarLength(logicalBefore);
  const target = [...text];
  for (const offset of softBreakOffsets) {
    const mappedOffset =
      offset < changedStart ? offset : offset >= changedEnd ? offset + delta : undefined;
    if (mappedOffset !== undefined && target[mappedOffset] === '\n')
      target[mappedOffset] = softBreakMarker;
  }
  const plan = planTextBodyEdit(
    markedSources.map((source) => ({ runs: source.textRuns })),
    target.join('')
  );
  return plan
    .map((paragraph) => {
      const source = markedSources[paragraph.paragraphIndex]!;
      const value = paragraph.runs.map((run) => run.text).join('');
      if (
        value === source.textRuns.map((run) => run.text).join('') &&
        paragraph.runs.every((run) => run.paragraphIndex === paragraph.paragraphIndex)
      )
        return raw(source.paragraph);
      const runs = paragraph.runs
        .map((slice) => {
          const original = sources[slice.paragraphIndex]!.textRuns[slice.runIndex];
          if (original?.softBreak && slice.text === softBreakMarker) return raw(original.run);
          if (!original) {
            const prefix = source.paragraph.prefix;
            const q = (name: string) => (prefix ? `${prefix}:${name}` : name);
            const end = directChildren(source.paragraph, NS.drawing, 'endParaRPr')[0];
            const properties = end ? raw(end).replace(/endParaRPr/g, 'rPr') : '';
            return `<${q('r')}>${properties}<${q('t')} xml:space="preserve">${escapeText(slice.text)}</${q('t')}></${q('r')}>`;
          }
          const opening = utf8Decode(bytes.subarray(original.node.start, original.node.openEnd))
            .replace(/\s+xml:space\s*=\s*(['"])[\s\S]*?\1/u, '')
            .replace(/\s*\/?\s*>$/u, ' xml:space="preserve">');
          let fragment =
            original.text === slice.text
              ? raw(original.run)
              : utf8Decode(bytes.subarray(original.run.start, original.node.start)) +
                opening +
                escapeText(slice.text) +
                `</${original.node.rawName}>` +
                utf8Decode(bytes.subarray(original.node.end, original.run.end));
          // A merged run must not start inheriting the destination paragraph's
          // defaults. Keep the source's complete native default run properties.
          if (
            slice.paragraphIndex !== paragraph.paragraphIndex &&
            !directChildren(original.run, NS.drawing, 'rPr').length
          ) {
            const pPr = directChildren(
              sources[slice.paragraphIndex]!.paragraph,
              NS.drawing,
              'pPr'
            )[0];
            const defaults = pPr && directChildren(pPr, NS.drawing, 'defRPr')[0];
            if (defaults) {
              const properties = raw(defaults).replace(/(<\/?)([\w.-]+:)?defRPr\b/gu, '$1$2rPr');
              const insertion = original.run.openEnd - original.run.start;
              fragment = fragment.slice(0, insertion) + properties + fragment.slice(insertion);
            }
          }
          return fragment;
        })
        .join('');
      const node = source.paragraph;
      const first = source.runs[0];
      const last = source.runs.at(-1);
      const opening = utf8Decode(bytes.subarray(node.start, node.openEnd));
      if (opening.endsWith('/>')) return opening.slice(0, -2) + '>' + runs + `</${node.rawName}>`;
      const start =
        first?.start ?? directChildren(node, NS.drawing, 'endParaRPr')[0]?.start ?? node.closeStart;
      const end = last?.end ?? start;
      return utf8Decode(
        applyBytePatches(bytes.subarray(node.start, node.end), [
          {
            start: start - node.start,
            end: end - node.start,
            bytes: utf8Encode(runs)
          }
        ])
      );
    })
    .join('');
}

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

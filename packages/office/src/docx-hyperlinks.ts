import {
  OfficeError,
  applyBytePatches,
  attr,
  directChildren,
  escapeXmlText,
  parseXml,
  walkElements,
  type XmlElement
} from '@keeco/office-kernel';
import { OoxmlPackage } from './ooxml-package.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PR = 'http://schemas.openxmlformats.org/package/2006/relationships';
const RELS = 'word/_rels/document.xml.rels';
const encode = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const escape = (s: string) => escapeXmlText(s).replace(/"/g, '&quot;');

export function validWordLink(url: unknown): url is string {
  // eslint-disable-next-line no-control-regex -- Link destinations cannot contain raw control characters.
  if (typeof url !== 'string' || !url || url.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(url))
    return false;
  if (/^#[\p{L}_][\p{L}\p{N}_.-]{0,255}$/u.test(url)) return true;
  try {
    const parsed = new URL(url);
    return (
      ['https:', 'http:', 'mailto:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      (parsed.protocol === 'mailto:' ? Boolean(parsed.pathname) : Boolean(parsed.hostname))
    );
  } catch {
    return false;
  }
}

export function wordParagraphRuns(paragraph: XmlElement): XmlElement[] {
  return paragraph.children.flatMap((node) =>
    node.kind !== 'element' || node.ns !== W
      ? []
      : node.localName === 'r'
        ? [node]
        : node.localName === 'hyperlink'
          ? directChildren(node, W, 'r')
          : []
  );
}

export function wordLinkTargets(archive: OoxmlPackage): Map<string, string> {
  const targets = new Map<string, string>();
  if (archive.has(RELS))
    for (const rel of directChildren(parseXml(archive.part(RELS)), PR, 'Relationship')) {
      const target = attr(rel, 'Target');
      if (
        attr(rel, 'Type') === `${R}/hyperlink` &&
        attr(rel, 'TargetMode') === 'External' &&
        validWordLink(target)
      )
        targets.set(attr(rel, 'Id') ?? '', target);
    }
  return targets;
}

export function wordRunLink(
  paragraph: XmlElement,
  run: XmlElement,
  targets: Map<string, string>
): string | undefined {
  const link = directChildren(paragraph, W, 'hyperlink').find((node) =>
    node.children.includes(run)
  );
  if (!link) return;
  const id = attr(link, 'id', R);
  if (id) return targets.get(id);
  const anchor = attr(link, 'anchor', W);
  return anchor && validWordLink(`#${anchor}`) ? `#${anchor}` : undefined;
}

export interface WordLinkCommand {
  type: 'setHyperlink';
  blockId: string;
  start: number;
  count: number;
  expectedText: string;
  url: string | null;
}

/** Wrap only the addressed native run fragments. Unselected markup and unknown
 * package parts are retained; relationship IDs are OPC-local protocol IDs. */
export function applyWordLink(
  archive: OoxmlPackage,
  bytes: Uint8Array,
  paragraph: XmlElement,
  command: WordLinkCommand,
  textOf: (node: XmlElement) => string,
  canSplit: (node: XmlElement) => boolean,
  textMarkup: (text: string, prefix: string) => string
): { document: Uint8Array; parts: Record<string, Uint8Array> } {
  const text = textOf(paragraph),
    chars = [...text],
    end = command.start + command.count;
  if (end > chars.length || chars.slice(command.start, end).join('') !== command.expectedText)
    throw new OfficeError('operationInvalid', 'Word link selection no longer matches its text.');
  const boundaries = new Set([
    0,
    text.length,
    ...[...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text)].map((s) => s.index)
  ]);
  if (![command.start, end].every((n) => boundaries.has(chars.slice(0, n).join('').length)))
    throw new OfficeError('unsupportedFeature', 'Word link range splits a grapheme.');
  let relations = archive.has(RELS) ? archive.part(RELS) : encode(`<Relationships xmlns="${PR}"/>`);
  let relationshipId: string | undefined;
  const parts: Record<string, Uint8Array> = {};
  if (command.url && !command.url.startsWith('#')) {
    const root = parseXml(relations);
    if (root.ns !== PR || root.localName !== 'Relationships')
      throw new OfficeError('packageInvalid', 'Invalid Word relationships.');
    const entries = directChildren(root, PR, 'Relationship');
    relationshipId = entries
      .find(
        (r) =>
          attr(r, 'Type') === `${R}/hyperlink` &&
          attr(r, 'TargetMode') === 'External' &&
          attr(r, 'Target') === command.url
      )
      ?.attrs.find((a) => a.localName === 'Id')?.value;
    if (!relationshipId) {
      const used = new Set(entries.map((r) => attr(r, 'Id')));
      let index = 1;
      while (used.has(`rIdOfficeLink${index}`)) index++;
      relationshipId = `rIdOfficeLink${index}`;
      const tag = root.prefix ? `${root.prefix}:Relationship` : 'Relationship';
      const markup = `<${tag} Id="${relationshipId}" Type="${R}/hyperlink" TargetMode="External" Target="${escape(command.url)}"/>`;
      relations = applyBytePatches(relations, [
        relations[root.openEnd - 2] === 47
          ? {
              start: root.openEnd - 2,
              end: root.openEnd,
              bytes: encode(`>${markup}</${root.rawName}>`)
            }
          : { start: root.closeStart, end: root.closeStart, bytes: encode(markup) }
      ]);
      parts[RELS] = relations;
      const contentTypes = archive.part('[Content_Types].xml');
      const types = parseXml(contentTypes);
      const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
      if (types.ns !== CT || types.localName !== 'Types')
        throw new OfficeError('packageInvalid', 'Invalid Word content types.');
      if (
        !directChildren(types, CT, 'Default').some((node) => attr(node, 'Extension') === 'rels') &&
        !directChildren(types, CT, 'Override').some((node) => attr(node, 'PartName') === `/${RELS}`)
      ) {
        const tag = types.prefix ? `${types.prefix}:Override` : 'Override';
        const markup = `<${tag} PartName="/${RELS}" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`;
        parts['[Content_Types].xml'] = applyBytePatches(contentTypes, [
          contentTypes[types.openEnd - 2] === 47
            ? {
                start: types.openEnd - 2,
                end: types.openEnd,
                bytes: encode(`>${markup}</${types.rawName}>`)
              }
            : { start: types.closeStart, end: types.closeStart, bytes: encode(markup) }
        ]);
      }
    }
  }
  const raw = (node: XmlElement) => decode(bytes.subarray(node.start, node.end));
  let offset = 0;
  const patches: { start: number; end: number; bytes: Uint8Array }[] = [];
  const displaced = new Set<string>();
  for (const node of paragraph.children) {
    if (node.kind !== 'element' || node.ns !== W || !['r', 'hyperlink'].includes(node.localName))
      continue;
    const oldLink = node.localName === 'hyperlink' ? node : undefined;
    const runs = oldLink ? directChildren(oldLink, W, 'r') : [node];
    let changed = false;
    const oldWrap = (s: string) =>
      oldLink
        ? decode(bytes.subarray(oldLink.start, oldLink.openEnd)) +
          s +
          decode(bytes.subarray(oldLink.closeStart, oldLink.end))
        : s;
    const output = runs
      .map((run) => {
        const runChars = [...textOf(run)],
          from = Math.max(0, command.start - offset),
          to = Math.min(runChars.length, end - offset);
        offset += runChars.length;
        if (from >= to) return oldWrap(raw(run));
        if (!canSplit(run))
          throw new OfficeError(
            'unsupportedFeature',
            'The link selection contains a picture or unsupported run content.'
          );
        changed = true;
        const props = directChildren(run, W, 'rPr')[0];
        const runStyle = props && directChildren(props, W, 'rStyle')[0];
        let linkedProps = props ? raw(props) : '';
        const propName = run.prefix ? `${run.prefix}:rPr` : 'rPr';
        const styleName = run.prefix ? `${run.prefix}:rStyle` : 'rStyle';
        if (command.url && !runStyle) {
          const style = `<${styleName} xmlns:wl="${W}" wl:val="Hyperlink"/>`;
          if (!props) linkedProps = `<${propName}>${style}</${propName}>`;
          else if (bytes[props.openEnd - 2] === 47)
            linkedProps = linkedProps.slice(0, -2) + `>${style}</${props.rawName}>`;
          else
            linkedProps = decode(
              applyBytePatches(bytes.subarray(props.start, props.end), [
                {
                  start: props.openEnd - props.start,
                  end: props.openEnd - props.start,
                  bytes: encode(style)
                }
              ])
            );
        } else if (!command.url && props && runStyle && attr(runStyle, 'val', W) === 'Hyperlink') {
          linkedProps = decode(
            applyBytePatches(bytes.subarray(props.start, props.end), [
              {
                start: runStyle.start - props.start,
                end: runStyle.end - props.start,
                bytes: new Uint8Array()
              }
            ])
          );
        }
        const open = decode(bytes.subarray(run.start, run.openEnd));
        // Retain namespace bindings originally scoped to the hyperlink wrapper
        // when its runs move outside it or into a replacement link.
        const namespaces =
          oldLink?.attrs
            .filter(
              (a) =>
                (a.rawName === 'xmlns' || a.rawName.startsWith('xmlns:')) &&
                !run.attrs.some((b) => b.rawName === a.rawName)
            )
            .map((a) => ` ${a.rawName}="${escape(a.value)}"`)
            .join('') ?? '';
        const fragment = (a: number, b: number, properties = props ? raw(props) : '') =>
          a >= b
            ? ''
            : open.slice(0, -1) +
              namespaces +
              '>' +
              properties +
              textMarkup(runChars.slice(a, b).join(''), run.prefix) +
              decode(bytes.subarray(run.closeStart, run.end));
        const before = fragment(0, from),
          selected = fragment(from, to, linkedProps),
          after = fragment(to, runChars.length);
        const name = paragraph.prefix ? `${paragraph.prefix}:hyperlink` : 'hyperlink';
        const attribute = command.url?.startsWith('#')
          ? ` xmlns:wl="${W}" wl:anchor="${escape(command.url.slice(1))}"`
          : ` xmlns:rl="${R}" rl:id="${escape(relationshipId ?? '')}"`;
        return (
          (before ? oldWrap(before) : '') +
          (command.url ? `<${name}${attribute}>${selected}</${name}>` : selected) +
          (after ? oldWrap(after) : '')
        );
      })
      .join('');
    if (changed) {
      patches.push({ start: node.start, end: node.end, bytes: encode(output) });
      const oldId = oldLink && attr(oldLink, 'id', R);
      if (oldId) displaced.add(oldId);
    }
  }
  if (!patches.length) throw new OfficeError('operationInvalid', 'Word link selection is empty.');
  const document = applyBytePatches(bytes, patches);
  if (displaced.size) {
    const used = new Set<string>();
    walkElements(parseXml(document), (node) => {
      for (const attribute of node.attrs) if (attribute.ns === R) used.add(attribute.value);
    });
    const stale = directChildren(parseXml(relations), PR, 'Relationship').filter((rel) => {
      const id = attr(rel, 'Id') ?? '';
      return displaced.has(id) && !used.has(id) && attr(rel, 'Type') === `${R}/hyperlink`;
    });
    if (stale.length)
      parts[RELS] = applyBytePatches(
        relations,
        stale.map((node) => ({ start: node.start, end: node.end, bytes: new Uint8Array() }))
      );
  }
  return { document, parts };
}

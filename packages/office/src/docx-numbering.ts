import { packagePath as posix } from './package-path.js';
import {
  applyBytePatches,
  attr,
  directChildren,
  parseXml,
  type XmlElement
} from '@keeco/office-kernel';
import { OoxmlPackage } from './ooxml-package.js';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering';
const encode = (s: string) => new TextEncoder().encode(s);
const child = (node: XmlElement, name: string) => directChildren(node, WORD, name)[0];
const value = (node: XmlElement | undefined, name = 'val') =>
  node ? (attr(node, name, WORD) ?? '') : '';
const tag = (node: XmlElement, name: string) => (node.prefix ? `${node.prefix}:${name}` : name);
function append(bytes: Uint8Array, markup: string) {
  const root = parseXml(bytes);
  return applyBytePatches(
    bytes,
    bytes[root.openEnd - 2] === 47
      ? [
          {
            start: root.openEnd - 2,
            end: root.openEnd,
            bytes: encode(`>${markup}</${root.rawName}>`)
          }
        ]
      : [{ start: root.closeStart, end: root.closeStart, bytes: encode(markup) }]
  );
}
function wordNamespace(bytes: Uint8Array) {
  const root = parseXml(bytes);
  if (root.attrs.some((a) => a.rawName === 'xmlns:w' && a.value === WORD)) return bytes;
  return applyBytePatches(bytes, [
    {
      start: root.openEnd - (bytes[root.openEnd - 2] === 47 ? 2 : 1),
      end: root.openEnd - (bytes[root.openEnd - 2] === 47 ? 2 : 1),
      bytes: encode(` xmlns:w="${WORD}"`)
    }
  ]);
}
function numberingPart(archive: OoxmlPackage) {
  const relations = 'word/_rels/document.xml.rels';
  if (archive.has(relations)) {
    for (const node of directChildren(parseXml(archive.part(relations)), REL, 'Relationship')) {
      if (attr(node, 'Type') !== TYPE || attr(node, 'TargetMode') === 'External') continue;
      const target = attr(node, 'Target') ?? '';
      if (/[\\:?#]/.test(target)) continue;
      const part = posix.normalize(
        target.startsWith('/') ? target.slice(1) : posix.join('word', target)
      );
      if (!part.startsWith('../') && archive.has(part)) return part;
    }
  }
  return archive.has('word/numbering.xml') ? 'word/numbering.xml' : undefined;
}

/** Add standard OOXML numbering to the built-in list paragraph styles.
 * Existing numbering definitions and unrelated ZIP parts are preserved. */
const LIST_FORMATS = new Set([
  'bullet',
  'decimal',
  'decimalZero',
  'lowerLetter',
  'upperLetter',
  'lowerRoman',
  'upperRoman',
  'chineseCounting',
  'chineseCountingThousand'
]);

/** The `w:lvlText` and `w:numFmt` a marker format writes at one level. */
function levelDefinition(format: string, level: number): { numFmt: string; lvlText: string } {
  if (format === 'bullet') return { numFmt: 'bullet', lvlText: '•' };
  const index = level + 1;
  // `w:lvlText` only accepts `%1`-`%9` as level placeholders, so padding stays
  // out of the pattern: `w:numFmt="decimalZero"` is what pads the marker.
  const patterns: Record<string, string> = {
    decimal: `%${index}.`,
    decimalZero: `%${index}.`,
    lowerLetter: `%${index})`,
    upperLetter: `%${index})`,
    lowerRoman: `%${index}.`,
    upperRoman: `%${index}.`,
    chineseCounting: `%${index}、`,
    chineseCountingThousand: `%${index}、`
  };
  return { numFmt: format, lvlText: patterns[format] ?? `%${index}.` };
}

/**
 * Give a paragraph a direct `w:numPr` pointing at a numbering definition for
 * `format` at `level`. Each call reuses a matching abstractNum when one already
 * exists (same format/level) so repeated grouping does not pile up definitions;
 * otherwise it appends a fresh abstractNum + num. When `restart` is true a new
 * `w:num` is always appended (still pointing at the matching abstractNum) so the
 * sequence counts from 1 instead of continuing the previous list of that format.
 * Returns the new document bytes and the numId so the caller can write the
 * paragraph's `w:numPr`.
 */
export function ensureParagraphNumbering(
  content: Uint8Array,
  format: string,
  level: number,
  restart = false
): { content: Uint8Array; numId: number } {
  if (!LIST_FORMATS.has(format)) throw new Error(`Unsupported list format ${format}.`);
  const archive = new OoxmlPackage(content);
  const part = numberingPart(archive) ?? 'word/numbering.xml';
  let numbering = archive.has(part)
    ? wordNamespace(archive.part(part))
    : encode(`<w:numbering xmlns:w="${WORD}"></w:numbering>`);
  const root = parseXml(numbering);
  const abstracts = new Map(
    directChildren(root, WORD, 'abstractNum').map((node) => [value(node, 'abstractNumId'), node])
  );
  const nums = directChildren(root, WORD, 'num');
  // Reuse an abstractNum whose level already matches this format and depth.
  const wanted = levelDefinition(format, level);
  let abstractId: number | undefined;
  for (const [id, abstract] of abstracts) {
    const lvl = directChildren(abstract, WORD, 'lvl').find(
      (node) => Number(value(node, 'ilvl')) === level
    );
    if (
      lvl &&
      value(child(lvl, 'numFmt')) === wanted.numFmt &&
      value(child(lvl, 'lvlText')) === wanted.lvlText
    ) {
      abstractId = Number(id);
      break;
    }
  }
  if (abstractId === undefined) {
    abstractId =
      Math.max(
        -1,
        ...directChildren(root, WORD, 'abstractNum').map(
          (n) => Number(value(n, 'abstractNumId')) || 0
        )
      ) + 1;
    const levels = Array.from({ length: level + 1 }, (_, depth) => {
      const definition = levelDefinition(format, depth);
      return `<w:lvl w:ilvl="${depth}"><w:start w:val="1"/><w:numFmt w:val="${definition.numFmt}"/><w:lvlText w:val="${definition.lvlText}"/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="${720 * (depth + 1)}"/></w:tabs><w:ind w:left="${720 * (depth + 1)}" w:hanging="360"/></w:pPr></w:lvl>`;
    }).join('');
    const abstract = `<w:abstractNum w:abstractNumId="${abstractId}"><w:multiLevelType w:val="hybridMultilevel"/>${levels}</w:abstractNum>`;
    const firstNum = nums[0];
    numbering = firstNum
      ? applyBytePatches(numbering, [
          { start: firstNum.start, end: firstNum.start, bytes: encode(abstract) }
        ])
      : append(numbering, abstract);
  }
  // Find or create a `w:num` pointing at that abstractNum. A restart always
  // allocates a fresh num so its counters begin at 1.
  const existingNum = restart
    ? undefined
    : directChildren(parseXml(numbering), WORD, 'num').findLast(
        (node) => Number(value(child(node, 'abstractNumId'))) === abstractId
      );
  let numId = existingNum ? Number(value(existingNum, 'numId')) : undefined;
  if (numId === undefined) {
    numId =
      Math.max(
        0,
        ...directChildren(parseXml(numbering), WORD, 'num').map(
          (n) => Number(value(n, 'numId')) || 0
        )
      ) + 1;
    numbering = append(
      numbering,
      `<w:num w:numId="${numId}"><w:abstractNumId w:val="${abstractId}"/></w:num>`
    );
  }
  const replacements: Record<string, Uint8Array> = { [part]: numbering };
  const relPath = 'word/_rels/document.xml.rels';
  const relations = archive.has(relPath)
    ? archive.part(relPath)
    : encode(`<Relationships xmlns="${REL}"></Relationships>`);
  const relRoot = parseXml(relations);
  if (!directChildren(relRoot, REL, 'Relationship').some((node) => attr(node, 'Type') === TYPE)) {
    const ids = new Set(
      directChildren(relRoot, REL, 'Relationship').map((node) => attr(node, 'Id'))
    );
    let id = 'rIdKeeCoNumbering';
    while (ids.has(id)) id += 'N';
    replacements[relPath] = append(
      relations,
      `<${tag(relRoot, 'Relationship')} Id="${id}" Type="${TYPE}" Target="${posix.relative('word', part)}"/>`
    );
  }
  const types = archive.part('[Content_Types].xml');
  const typesRoot = parseXml(types);
  if (
    !typesRoot.children.some(
      (node) => node.kind === 'element' && attr(node, 'PartName') === '/' + part
    )
  )
    replacements['[Content_Types].xml'] = append(
      types,
      `<${tag(typesRoot, 'Override')} PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`
    );
  return { content: archive.replaceParts(replacements), numId };
}

export function ensureDocxListStyles(
  content: Uint8Array,
  requested: readonly string[]
): Uint8Array {
  const lists = [...new Set(requested)].filter((style) =>
    ['ListBullet', 'ListNumber'].includes(style)
  );
  if (!lists.length) return content;
  const archive = new OoxmlPackage(content);
  if (!archive.has('word/styles.xml')) return content;
  let styles = archive.part('word/styles.xml');
  const definitions = directChildren(parseXml(styles), WORD, 'style');
  const missing = lists.flatMap((name) => {
    const style = definitions.find((node) => value(node, 'styleId') === name);
    return style && !child(child(style, 'pPr') ?? style, 'numPr') ? [{ name, style }] : [];
  });
  if (!missing.length) return content;
  const part = numberingPart(archive) ?? 'word/numbering.xml';
  let numbering = archive.has(part)
    ? wordNamespace(archive.part(part))
    : encode(`<w:numbering xmlns:w="${WORD}"></w:numbering>`);
  const root = parseXml(numbering);
  let numId = Math.max(
    0,
    ...directChildren(root, WORD, 'num').map((n) => Number(value(n, 'numId')) || 0)
  );
  let abstractId = Math.max(
    -1,
    ...directChildren(root, WORD, 'abstractNum').map((n) => Number(value(n, 'abstractNumId')) || 0)
  );
  const stylePatches = [];
  for (const { name, style } of missing) {
    numId++;
    abstractId++;
    const bullet = name === 'ListBullet';
    const abstract = `<w:abstractNum w:abstractNumId="${abstractId}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${bullet ? 'bullet' : 'decimal'}"/><w:lvlText w:val="${bullet ? '•' : '%1.'}"/><w:lvlJc w:val="left"/><w:pPr><w:tabs><w:tab w:val="num" w:pos="720"/></w:tabs><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>`;
    const firstNumber = directChildren(parseXml(numbering), WORD, 'num')[0];
    numbering = firstNumber
      ? applyBytePatches(numbering, [
          { start: firstNumber.start, end: firstNumber.start, bytes: encode(abstract) }
        ])
      : append(numbering, abstract);
    numbering = append(
      numbering,
      `<w:num w:numId="${numId}"><w:abstractNumId w:val="${abstractId}"/></w:num>`
    );
    const props = child(style, 'pPr');
    const numPr = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>`;
    const local = props
      ? append(styles.subarray(props.start, props.end), numPr)
      : encode(`<w:pPr>${numPr}</w:pPr>`);
    stylePatches.push(
      props
        ? { start: props.start, end: props.end, bytes: local }
        : { start: style.closeStart, end: style.closeStart, bytes: local }
    );
  }
  styles = applyBytePatches(styles, stylePatches);
  const replacements: Record<string, Uint8Array> = { 'word/styles.xml': styles, [part]: numbering };
  const relPath = 'word/_rels/document.xml.rels';
  const relations = archive.has(relPath)
    ? archive.part(relPath)
    : encode(`<Relationships xmlns="${REL}"></Relationships>`);
  const relRoot = parseXml(relations);
  if (!directChildren(relRoot, REL, 'Relationship').some((node) => attr(node, 'Type') === TYPE)) {
    const ids = new Set(
      directChildren(relRoot, REL, 'Relationship').map((node) => attr(node, 'Id'))
    );
    let id = 'rIdKeeCoNumbering';
    while (ids.has(id)) id += 'N';
    replacements[relPath] = append(
      relations,
      `<${tag(relRoot, 'Relationship')} Id="${id}" Type="${TYPE}" Target="${posix.relative('word', part)}"/>`
    );
  }
  const types = archive.part('[Content_Types].xml');
  const typesRoot = parseXml(types);
  if (
    !typesRoot.children.some(
      (node) => node.kind === 'element' && attr(node, 'PartName') === '/' + part
    )
  )
    replacements['[Content_Types].xml'] = append(
      types,
      `<${tag(typesRoot, 'Override')} PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`
    );
  return archive.replaceParts(replacements);
}

const SUPPORTED_FORMATS = new Set([
  'bullet',
  'decimal',
  'decimalZero',
  'lowerLetter',
  'upperLetter',
  'lowerRoman',
  'upperRoman',
  'chineseCounting',
  'chineseCountingThousand'
]);
const ROMAN_NUMERALS: readonly [number, string][] = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i']
];
const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;
const CHINESE_UNITS = ['', '十', '百', '千'] as const;

function romanLabel(number: number, upper: boolean): string {
  if (!Number.isInteger(number) || number < 1 || number > 3999) return String(number);
  let remaining = number;
  let label = '';
  for (const [amount, symbol] of ROMAN_NUMERALS) {
    while (remaining >= amount) {
      label += symbol;
      remaining -= amount;
    }
  }
  return upper ? label.toUpperCase() : label;
}

function chineseCountingLabel(number: number): string {
  if (!Number.isInteger(number) || number < 0 || number > 9999) return String(number);
  if (number === 0) return CHINESE_DIGITS[0];
  if (number < 20) {
    if (number < 10) return CHINESE_DIGITS[number]!;
    return number === 10 ? '十' : `十${CHINESE_DIGITS[number - 10]!}`;
  }
  const digits = String(number);
  let label = '';
  let pendingZero = false;
  for (let index = 0; index < digits.length; index++) {
    const digit = Number(digits[index]);
    const unitIndex = digits.length - 1 - index;
    if (digit === 0) {
      pendingZero = true;
      continue;
    }
    if (pendingZero && label) label += CHINESE_DIGITS[0];
    pendingZero = false;
    label += CHINESE_DIGITS[digit]! + CHINESE_UNITS[unitIndex]!;
  }
  return label;
}

function numberLabel(number: number, format: string) {
  if (format === 'decimalZero') {
    return number >= 0 && number < 10 ? `0${number}` : String(number);
  }
  if (format === 'lowerLetter' || format === 'upperLetter') {
    if (!Number.isInteger(number) || number < 1) return String(number);
    let label = '';
    for (let remaining = number; remaining > 0; remaining = Math.floor((remaining - 1) / 26))
      label = String.fromCharCode(97 + ((remaining - 1) % 26)) + label;
    return format === 'upperLetter' ? label.toUpperCase() : label;
  }
  if (format === 'lowerRoman' || format === 'upperRoman') {
    return romanLabel(number, format === 'upperRoman');
  }
  if (format === 'chineseCounting' || format === 'chineseCountingThousand') {
    return chineseCountingLabel(number);
  }
  return String(number);
}

function resolveNumberingLevel(num: XmlElement, abstract: XmlElement, ilvl: number) {
  const override = directChildren(num, WORD, 'lvlOverride').find(
    (node) => Number(value(node, 'ilvl')) === ilvl
  );
  const overrideLevel = override && child(override, 'lvl');
  const baseLevel = directChildren(abstract, WORD, 'lvl').find(
    (node) => Number(value(node, 'ilvl')) === ilvl
  );
  const level = overrideLevel ?? baseLevel;
  if (!level) return undefined;
  const startRaw =
    value(override && child(override, 'startOverride')) ||
    value(child(level, 'start')) ||
    value(baseLevel && child(baseLevel, 'start'));
  const parsedStart = startRaw === '' ? 1 : Number(startRaw);
  const legalNode = child(level, 'isLgl');
  const restart = child(level, 'lvlRestart') ?? (baseLevel && child(baseLevel, 'lvlRestart'));
  return {
    kind: value(child(level, 'numFmt')) || value(baseLevel && child(baseLevel, 'numFmt')),
    pattern: value(child(level, 'lvlText')) || value(baseLevel && child(baseLevel, 'lvlText')),
    start: Number.isInteger(parsedStart) ? parsedStart : 1,
    neverRestart: value(restart) === '0',
    // `w:isLgl` is an OOXML OnOff: a bare element turns legal numbering on, while
    // `off`/`0`/`false` turn it explicitly off. Missing `off` here would force a
    // document that disabled it back to decimal parent numbers.
    isLegal: Boolean(legalNode && !['0', 'false', 'off'].includes(value(legalNode)))
  };
}

/** Resolve native list markers without inserting them into editable paragraph text. */
export function applyDocxListLabels(archive: OoxmlPackage, blocks: Array<Record<string, unknown>>) {
  const part = numberingPart(archive);
  if (!part) return;
  const root = parseXml(archive.part(part));
  const abstracts = new Map(
    directChildren(root, WORD, 'abstractNum').map((node) => [value(node, 'abstractNumId'), node])
  );
  const nums = new Map(
    directChildren(root, WORD, 'num').map((node) => [value(node, 'numId'), node])
  );
  const counters = new Map<string, Array<number | undefined>>();
  for (const block of blocks) {
    const format = block['format'] as Record<string, unknown> | undefined;
    const id = String(format?.['numberingId'] ?? '');
    const depth = Number(format?.['listLevel'] ?? 0);
    const num = nums.get(id);
    const abstract = num && abstracts.get(value(child(num, 'abstractNumId')));
    if (!num || !abstract || !Number.isInteger(depth) || depth < 0 || depth > 8 || id === '0')
      continue;
    const current = resolveNumberingLevel(num, abstract, depth);
    if (!current || !SUPPORTED_FORMATS.has(current.kind)) continue;
    const { kind, pattern, start, isLegal } = current;
    const values = counters.get(id) ?? [];
    values[depth] = values[depth] === undefined ? start : values[depth]! + 1;
    for (let deeper = depth + 1; deeper < values.length; deeper++) {
      if (
        values[deeper] !== undefined &&
        !resolveNumberingLevel(num, abstract, deeper)?.neverRestart
      )
        values[deeper] = undefined;
    }
    counters.set(id, values);
    const label =
      kind === 'bullet'
        ? /^[\uE000-\uF8FF]$/.test(pattern)
          ? '•'
          : pattern || '•'
        : pattern.replace(/%([1-9])/g, (_match, index) => {
            const targetLevel = Number(index) - 1;
            const resolved =
              targetLevel === depth ? current : resolveNumberingLevel(num, abstract, targetLevel);
            const targetKind = isLegal ? 'decimal' : resolved?.kind || kind;
            const count = targetLevel <= depth ? values[targetLevel] : undefined;
            return numberLabel(count ?? resolved?.start ?? 1, targetKind);
          });
    block['list'] = { label, level: depth, format: kind };
  }
}

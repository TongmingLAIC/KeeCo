import { createEditSummary, OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT } from './collaboration-summary.js';
import { assertDocumentResources } from '@keeco/document/portable';
import { sha256BytesHex, sha256Hex } from '@keeco/contracts/sha256';
import { packagePath as posix } from './package-path.js';
import {
  OfficeError,
  assertOfficeControlBudget,
  applyBytePatches,
  attr,
  directChildren,
  escapeXmlText,
  parseXml,
  parseZip,
  walkElements,
  zipFromParts,
  isOfficeThemeId,
  OFFICE_THEMES,
  recolorDocxChrome,
  recolorDocxStyles,
  recolorStoredPart,
  themeVariantColors,
  DRAWING_KINDS,
  type XmlElement
} from '@keeco/office-kernel';
import { officePlatform, equalOfficeBytes } from './platform.js';
import { rebaseWordEdits } from './word-merge.js';
import { OoxmlPackage } from './ooxml-package.js';
import {
  editorialColumns,
  editorialStyles,
  figureStyle,
  fitEditorialTitle,
  minimumCellWidth
} from './docx-editorial.js';
import {
  applyWordLink,
  validWordLink,
  wordParagraphRuns,
  wordLinkTargets,
  wordRunLink,
  type WordLinkCommand
} from './docx-hyperlinks.js';
import {
  applyWordBookmark,
  insertWordRunAt,
  validWordBookmarkName,
  wordParagraphBookmarks,
  type WordBookmarkCommand
} from './docx-bookmarks.js';
import {
  applyDocxListLabels,
  ensureDocxListStyles,
  ensureParagraphNumbering
} from './docx-numbering.js';
import { activeAlternateBranch, namespaceScopes, MARKUP_COMPAT } from './docx-alternate.js';
import { wordTableGeometry, type WordCellView } from './docx-tables.js';
import { WordImageReader } from './docx-images.js';
import {
  applyWordImageCommand,
  parseWordImageCommand,
  WORD_IMAGE_SCHEMAS,
  type WordImageCommand
} from './docx-image-edit.js';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const WORD14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const WORD_DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const DRAWINGML = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const WORD_SHAPE = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const DC = 'http://purl.org/dc/elements/1.1/';
const WORD_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const STYLES_REL = `${WORD_REL}/styles`;
const FOOTER_REL = `${WORD_REL}/footer`;
const HEADER_REL = `${WORD_REL}/header`;
const FOOTER_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml';
const HEADER_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml';
const FOOTNOTE_REL = `${WORD_REL}/footnotes`;
const ENDNOTE_REL = `${WORD_REL}/endnotes`;
const FOOTNOTE_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml';
const ENDNOTE_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml';

interface DocxResult {
  document: Uint8Array;
  metadata: Record<string, unknown>;
}

function child(parent: XmlElement, name: string): XmlElement | undefined {
  return directChildren(parent, WORD, name)[0];
}

function attribute(element: XmlElement, name: string): string {
  return attr(element, name, WORD) ?? '';
}

function nodeText(element: XmlElement): string {
  let value = '';
  for (const node of element.children) {
    if (node.kind === 'text') value += node.text;
    else if (node.kind === 'element') value += nodeText(node);
  }
  return value;
}

function wordIssues(
  body: XmlElement,
  scopes?: WeakMap<XmlElement, Map<string, string>>
): Array<{ code: 'emptySection' | 'raggedTable'; index: number }> {
  const issues: Array<{ code: 'emptySection' | 'raggedTable'; index: number }> = [];
  let section = 1;
  let texts: string[] = [];
  let tables = 0;
  const flush = () => {
    if (texts.length > 0 && texts.every((text) => text.trim() === '') && tables === 0)
      issues.push({ code: 'emptySection', index: section });
    section += 1;
    texts = [];
    tables = 0;
  };
  const visit = (node: XmlElement): void => {
    if (node.localName === 'p') {
      texts.push(wordText(node, scopes));
      const props = child(node, 'pPr');
      if (props && child(props, 'sectPr')) flush();
      return;
    }
    if (node.localName === 'tbl') {
      tables += 1;
      const rows = directChildren(node, WORD, 'tr').map((row) => directChildren(row, WORD, 'tc'));
      const counts = rows.map((cells) => cells.length);
      const merged = rows.some((cells) =>
        cells.some((cell) => {
          const props = child(cell, 'tcPr');
          return Boolean(
            props && (child(props, 'vMerge') || child(props, 'gridSpan') || child(props, 'hMerge'))
          );
        })
      );
      if (!merged && counts.length > 1 && new Set(counts).size > 1)
        issues.push({ code: 'raggedTable', index: tables });
      return;
    }
    if (['sdt', 'sdtContent', 'customXml'].includes(node.localName)) {
      for (const inner of node.children)
        if (inner.kind === 'element' && inner.ns === WORD) visit(inner);
    }
  };
  for (const node of body.children) if (node.kind === 'element' && node.ns === WORD) visit(node);
  flush();
  return issues;
}

/**
 * Text of a Word element. `scopes` carries the part's namespace bindings so a
 * `mc:AlternateContent` can pick the `mc:Choice` whose `Requires` this reader
 * supports. Editing paths omit it: they only touch paragraphs `editableParagraph`
 * accepted, which rejects anything outside the `w:` namespace, so a Choice guard
 * can never apply there.
 */
function wordText(element: XmlElement, scopes?: WeakMap<XmlElement, Map<string, string>>): string {
  if (element.ns === MARKUP_COMPAT && element.localName === 'AlternateContent') {
    // Without bindings every `Requires`-guarded Choice reads as unsupported, so
    // the fallback wins — the safe direction for a branch this reader cannot see.
    const selected = activeAlternateBranch(element, scopes ?? new Map());
    return selected ? wordText(selected, scopes) : '';
  }
  if (element.ns === WORD) {
    if (element.localName === 't') return nodeText(element);
    if (element.localName === 'tab') return '\t';
    if (element.localName === 'br' || element.localName === 'cr') return '\n';
    // A phonetic guide's base text is body text; its `rt` annotation is not.
    if (element.localName === 'ruby') {
      const base = child(element, 'rubyBase');
      return base ? wordText(base, scopes) : '';
    }
  }
  // A text box's content is a nested story, not body text: its runs must not
  // shift the paragraph's character offsets. Skip the whole `w:txbxContent`.
  if (element.ns === WORD && element.localName === 'txbxContent') return '';
  let value = '';
  for (const node of element.children) if (node.kind === 'element') value += wordText(node, scopes);
  return value;
}

/** A `w:sdt` is a checkbox content control when it carries `w14:checkbox` state
 *  and its content holds no visible text (the box renders on its own, not as
 *  body text). Only such controls are allowed inside an editable paragraph. */
function isCheckboxControl(node: XmlElement): boolean {
  if (node.ns !== WORD || node.localName !== 'sdt') return false;
  const props = child(node, 'sdtPr');
  if (!props || !directChildren(props, WORD14, 'checkbox').length) return false;
  const content = child(node, 'sdtContent');
  if (content && wordText(content) !== '') return false;
  return true;
}

/** The checked state of a paragraph's checkbox control, or undefined when the
 *  paragraph has no checkbox. `w14:checked/@w14:val` truthy values count. */
function wordCheckboxState(paragraph: XmlElement): { checked: boolean } | undefined {
  const control = directChildren(paragraph, WORD, 'sdt').find(isCheckboxControl);
  if (!control) return undefined;
  const props = child(control, 'sdtPr');
  const checkbox = props ? directChildren(props, WORD14, 'checkbox')[0] : undefined;
  const checkedNode = checkbox ? directChildren(checkbox, WORD14, 'checked')[0] : undefined;
  const value = checkedNode ? (attr(checkedNode, 'val', WORD14) ?? '').toLowerCase() : '';
  return { checked: ['1', 'true', 'on'].includes(value) };
}

// Annotation text never advances body offsets, including in imported run-contained guides.
function paragraphRuby(paragraph: XmlElement, scopes?: WeakMap<XmlElement, Map<string, string>>) {
  const guides: Array<{
    node: XmlElement;
    parent: XmlElement;
    base: XmlElement;
    baseText: string;
    rubyText: string;
    start: number;
  }> = [];
  let offset = 0;
  const visit = (node: XmlElement, parent: XmlElement) => {
    if (node.ns === MARKUP_COMPAT && node.localName === 'AlternateContent') {
      const branch = activeAlternateBranch(node, scopes ?? new Map());
      if (branch) visit(branch, node);
      return;
    }
    if (node.ns === WORD && node.localName === 'ruby') {
      const base = child(node, 'rubyBase');
      const annotation = child(node, 'rt');
      const baseText = base ? wordText(base, scopes) : '';
      if (base)
        guides.push({
          node,
          parent,
          base,
          baseText,
          rubyText: annotation ? wordText(annotation, scopes) : '',
          start: offset
        });
      offset += [...baseText].length;
      return;
    }
    if (node.ns === WORD && ['t', 'tab', 'br', 'cr'].includes(node.localName)) {
      offset += [...wordText(node)].length;
      return;
    }
    for (const part of node.children) if (part.kind === 'element') visit(part, node);
  };
  visit(paragraph, paragraph);
  return guides;
}

function editableParagraph(paragraph: XmlElement): boolean {
  for (const node of paragraph.children) {
    if (node.kind !== 'element') continue;
    if (node.ns !== WORD) return false;
    if (['pPr', 'bookmarkStart', 'bookmarkEnd'].includes(node.localName)) continue;
    if (isCheckboxControl(node)) continue;
    if (!['r', 'hyperlink'].includes(node.localName)) return false;
    if (node.localName === 'hyperlink' && !attr(node, 'id', WORD_REL) && !attribute(node, 'anchor'))
      return false;
    if (
      node.localName === 'hyperlink' &&
      node.children.some(
        (part) => part.kind === 'element' && (part.ns !== WORD || part.localName !== 'r')
      )
    )
      return false;
    for (const part of node.localName === 'hyperlink'
      ? directChildren(node, WORD, 'r').flatMap((run) => run.children)
      : node.children) {
      if (part.kind !== 'element') continue;
      if (part.ns !== WORD) return false;
      if (['drawing', 'pict'].includes(part.localName)) {
        if (!editablePicture(part)) return false;
        continue;
      }
      // Field chars/instructions (page numbers) and footnote/endnote references
      // are zero-width run children; they do not affect text offsets, so a
      // paragraph that carries one stays editable.
      if (
        ![
          'rPr',
          't',
          'tab',
          'br',
          'cr',
          'fldChar',
          'instrText',
          'footnoteReference',
          'endnoteReference'
        ].includes(part.localName)
      )
        return false;
      if (part.localName === 'br' && !['', 'textWrapping'].includes(attribute(part, 'type')))
        return false;
    }
  }
  return true;
}

/** A picture is an immutable boundary between text regions. Text boxes,
 * alternate content, fields and other nested Word stories remain protected. */
function editablePicture(picture: XmlElement): boolean {
  let references = 0;
  let nestedWordContent = false;
  walkElements(picture, (node) => {
    if (node !== picture && node.ns === WORD) nestedWordContent = true;
    if (
      (node.ns === 'http://schemas.openxmlformats.org/drawingml/2006/main' &&
        node.localName === 'blip') ||
      (node.ns === 'urn:schemas-microsoft-com:vml' && node.localName === 'imagedata')
    )
      references += 1;
  });
  return references === 1 && !nestedWordContent;
}

/** Body paragraphs, descending into content controls and custom XML but never
 *  into a drawing, picture or text box: those hold a nested story whose
 *  paragraphs are not body blocks and must not consume body paragraph ids. */
function paragraphsUnder(element: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  const visit = (node: XmlElement): void => {
    if (node.ns === WORD && node.localName === 'p') {
      found.push(node);
      return;
    }
    if (node.ns === WORD && ['drawing', 'pict', 'txbxContent'].includes(node.localName)) return;
    for (const child of node.children) if (child.kind === 'element') visit(child);
  };
  visit(element);
  return found;
}

function paragraphIdWatermark(root: XmlElement, part: Uint8Array) {
  for (const node of root.children) {
    if (node.kind !== 'other' || node.end - node.start > 48) continue;
    const match = /^<!--keeco:paraId=([0-9A-F]{8})-->$/.exec(
      new TextDecoder().decode(part.subarray(node.start, node.end))
    );
    if (match) return { start: node.start, end: node.end, value: Number.parseInt(match[1]!, 16) };
  }
}

// A pending edit can still reference the largest ID after its paragraph disappears.
// Keep the allocation floor in a non-rendering XML comment that travels with this file.
function reserveParagraphIds(part: Uint8Array) {
  const root = parseXml(part);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const prior = paragraphIdWatermark(root, part);
  let floor = prior?.value ?? 0;
  for (const paragraph of paragraphsUnder(body)) {
    const raw = attr(paragraph, 'paraId', WORD14);
    if (raw && /^[a-f0-9]{8}$/i.test(raw)) floor = Math.max(floor, Number.parseInt(raw, 16));
  }
  if (floor === prior?.value) return part;
  const id = floor.toString(16).padStart(8, '0').toUpperCase();
  return applyBytePatches(part, [
    {
      start: prior?.start ?? root.openEnd,
      end: prior?.end ?? root.openEnd,
      bytes: new TextEncoder().encode(`<!--keeco:paraId=${id}-->`)
    }
  ]);
}

function paragraphIDs(
  root: XmlElement,
  body: XmlElement,
  documentPart: Uint8Array
): Map<XmlElement, string> {
  const paragraphs = paragraphsUnder(body);
  const used = new Set<string>();
  for (const paragraph of paragraphs) {
    const id = (attr(paragraph, 'paraId', WORD14) ?? '').toUpperCase();
    if (/^[0-9A-F]{8}$/.test(id) && id !== '00000000') used.add(id);
  }
  const ids = new Map<XmlElement, string>();
  const seen = new Set<string>();
  const allocated = root.attrs.some((item) => item.rawName === 'xmlns:w14');
  const seed = sha256BytesHex(documentPart);
  for (const [index, paragraph] of paragraphs.entries()) {
    let id = (attr(paragraph, 'paraId', WORD14) ?? '').toUpperCase();
    if (!/^[0-9A-F]{8}$/.test(id) || id === '00000000' || seen.has(id)) {
      for (let attempt = 0; ; attempt += 1) {
        id = allocated
          ? sha256Hex(`${seed}:${index}:${attempt}`).slice(0, 8).toUpperCase()
          : (index + attempt + 1).toString(16).padStart(8, '0').toUpperCase();
        if (id !== '00000000' && !used.has(id)) break;
      }
      used.add(id);
    }
    seen.add(id);
    ids.set(paragraph, `p${Number.parseInt(id, 16)}`);
  }
  return Object.assign(ids, {
    allocatedThrough: paragraphIdWatermark(root, documentPart)?.value ?? 0
  });
}

// Fallback IDs synthesized from a paragraph's position cannot identify it across revisions.
export function stableWordParagraphs(content: Uint8Array) {
  const part = new OoxmlPackage(content).part('word/document.xml');
  const body = child(parseXml(part), 'body');
  const paragraphs = new Map<string, { text: string; editable: boolean; xml: Uint8Array }>();
  if (!body) return paragraphs;
  const seen = new Set<string>();
  for (const paragraph of paragraphsUnder(body)) {
    const raw = attr(paragraph, 'paraId', WORD14);
    if (!raw || !/^[a-f0-9]{8}$/i.test(raw) || raw === '00000000') continue;
    const id = 'p' + Number.parseInt(raw, 16);
    if (seen.has(id)) {
      paragraphs.delete(id);
      continue;
    }
    seen.add(id);
    paragraphs.set(id, {
      text: wordText(paragraph),
      editable: editableParagraph(paragraph),
      xml: part.subarray(paragraph.start, paragraph.end)
    });
  }
  return paragraphs;
}

function runFormat(run: XmlElement): Record<string, unknown> {
  const props = child(run, 'rPr');
  if (!props) return {};
  const format: Record<string, unknown> = {};
  for (const [key, name] of [
    ['bold', 'b'],
    ['italic', 'i'],
    ['underline', 'u'],
    ['strike', 'strike']
  ] as const) {
    const element = child(props, name);
    if (!element) continue;
    const value = attribute(element, 'val');
    if (key !== 'underline') {
      format[key] = !['0', 'false', 'off', 'none'].includes(value);
      continue;
    }
    // Keep the line style, but report single as `true` so existing data and
    // callers that treat underline as a flag keep working; unknown heavy
    // variants fall back to `true` rather than being dropped.
    if (['0', 'false', 'off', 'none'].includes(value)) format[key] = false;
    else if (value !== 'single' && (UNDERLINE_STYLES as readonly string[]).includes(value))
      format[key] = value;
    else format[key] = true;
    // The underline colour rides on the same `w:u` element as `w:color`.
    const underlineColor = attribute(element, 'color');
    if (/^[0-9a-fA-F]{6}$/.test(underlineColor))
      format['underlineColor'] = `#${underlineColor.toUpperCase()}`;
  }
  // Double strikethrough (`w:dstrike`) is a separate run toggle from `w:strike`.
  const doubleStrike = child(props, 'dstrike');
  if (doubleStrike)
    format['doubleStrike'] = !['0', 'false', 'off'].includes(attribute(doubleStrike, 'val'));
  const highlight = child(props, 'highlight');
  if (highlight && HIGHLIGHT_COLORS.includes(attribute(highlight, 'val')))
    format['highlight'] = attribute(highlight, 'val');
  // Character shading is a solid `w:shd` fill, distinct from highlight (which
  // is a named palette entry) and from paragraph shading in `pPr`.
  const shading = child(props, 'shd');
  const fill = shading ? attribute(shading, 'fill') : undefined;
  if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) format['shading'] = `#${fill.toUpperCase()}`;
  else if (shading && fill?.toLowerCase() === 'auto') {
    const shdVal = attribute(shading, 'val').toLowerCase();
    const shdColor = attribute(shading, 'color').toLowerCase();
    if (
      (!shdVal || shdVal === 'clear' || shdVal === 'nil') &&
      (!shdColor || shdColor === 'auto') &&
      [
        'themeFill',
        'themeFillTint',
        'themeFillShade',
        'themeColor',
        'themeTint',
        'themeShade'
      ].every((name) => !attribute(shading, name))
    )
      format['shading'] = 'none';
  }
  const verticalAlign = child(props, 'vertAlign');
  if (
    verticalAlign &&
    ['baseline', 'superscript', 'subscript'].includes(attribute(verticalAlign, 'val'))
  )
    format['verticalAlign'] = attribute(verticalAlign, 'val');
  const size = child(props, 'sz');
  if (size) {
    const halfPoints = Number(attribute(size, 'val'));
    if (Number.isFinite(halfPoints)) format['fontSizePt'] = halfPoints / 2;
  }
  const color = child(props, 'color');
  if (color && /^[0-9a-fA-F]{6}$/.test(attribute(color, 'val')))
    format['textColor'] = `#${attribute(color, 'val')}`;
  const fonts = child(props, 'rFonts');
  if (fonts) {
    if (attribute(fonts, 'ascii')) format['fontLatin'] = attribute(fonts, 'ascii');
    if (attribute(fonts, 'eastAsia')) format['fontEa'] = attribute(fonts, 'eastAsia');
  }
  const charSpacing = child(props, 'spacing');
  if (charSpacing) {
    const twips = Number(attribute(charSpacing, 'val'));
    if (Number.isFinite(twips) && attribute(charSpacing, 'val') !== '')
      format['charSpacingPt'] = twips / 20;
  }
  // Character scale is stored in percent; 100 is the implicit default.
  const scale = child(props, 'w');
  if (scale) {
    const percent = Number(attribute(scale, 'val'));
    if (Number.isInteger(percent) && percent >= 1 && percent <= 600 && percent !== 100)
      format['characterScale'] = percent;
  }
  // A character border (`w:bdr`) boxes the run; it is distinct from the
  // paragraph bottom border stored as `border` in `pPr`.
  const border = child(props, 'bdr');
  if (border) {
    const value = attribute(border, 'val').toLowerCase();
    if (value && !['nil', 'none'].includes(value)) format['characterBorder'] = true;
  }
  // 着重号 (emphasis mark): `w:em` with a non-none value marks the run.
  const emphasis = child(props, 'em');
  if (emphasis) {
    const value = attribute(emphasis, 'val').toLowerCase();
    if (value && value !== 'none') format['emphasisMark'] = true;
  }
  // Word character effects are on/off elements; an explicit off is the default.
  for (const [key, name] of [
    ['outline', 'outline'],
    ['shadow', 'shadow'],
    ['emboss', 'emboss'],
    ['imprint', 'imprint']
  ] as const) {
    const element = child(props, name);
    if (element && !['0', 'false', 'off', 'none'].includes(attribute(element, 'val')))
      format[key] = true;
  }
  // Character position (raised/lowered baseline) is stored in half-points.
  const position = child(props, 'position');
  if (position) {
    const halfPoints = Number(attribute(position, 'val'));
    if (Number.isFinite(halfPoints) && attribute(position, 'val') !== '' && halfPoints !== 0)
      format['positionPt'] = halfPoints / 2;
  }
  // Hidden text is `w:vanish`; an explicit off means visible.
  const vanish = child(props, 'vanish');
  if (vanish && !['0', 'false', 'off', 'none'].includes(attribute(vanish, 'val')))
    format['hidden'] = true;
  // Kerning is a minimum font size in half-points; 0 disables it.
  const kern = child(props, 'kern');
  if (kern) {
    const halfPoints = Number(attribute(kern, 'val'));
    if (Number.isFinite(halfPoints) && halfPoints > 0) format['kerningPt'] = halfPoints / 2;
  }
  const noProof = child(props, 'noProof');
  if (noProof && !['0', 'false', 'off', 'none'].includes(attribute(noProof, 'val')))
    format['noProof'] = true;
  const rtl = child(props, 'rtl');
  if (rtl && !['0', 'false', 'off', 'none'].includes(attribute(rtl, 'val'))) format['rtl'] = true;
  const webHidden = child(props, 'webHidden');
  if (webHidden && !['0', 'false', 'off', 'none'].includes(attribute(webHidden, 'val')))
    format['webHidden'] = true;
  const caps = child(props, 'caps');
  if (caps && !['0', 'false', 'off', 'none'].includes(attribute(caps, 'val')))
    format['caps'] = true;
  const smallCaps = child(props, 'smallCaps');
  if (smallCaps && !['0', 'false', 'off', 'none'].includes(attribute(smallCaps, 'val')))
    format['smallCaps'] = true;
  // specVanish hides the run in specialized views (Word uses it for field codes)
  // while the text stays in the document; it is distinct from `vanish`.
  const specVanish = child(props, 'specVanish');
  if (specVanish && !['0', 'false', 'off', 'none'].includes(attribute(specVanish, 'val')))
    format['specVanish'] = true;
  const complexScript = child(props, 'cs');
  if (complexScript && !['0', 'false', 'off', 'none'].includes(attribute(complexScript, 'val')))
    format['complexScript'] = true;
  return format;
}

function paragraphFormat(properties: XmlElement | undefined): Record<string, unknown> {
  if (!properties) return {};
  const format: Record<string, unknown> = {};
  const alignment = child(properties, 'jc');
  if (alignment) {
    const value = attribute(alignment, 'val');
    if (value) format['align'] = value === 'both' ? 'justify' : value;
  }
  const spacing = child(properties, 'spacing');
  if (spacing) {
    const line = Number(attribute(spacing, 'line'));
    const before = Number(attribute(spacing, 'before'));
    const after = Number(attribute(spacing, 'after'));
    if (Number.isFinite(line) && line > 0) {
      // OOXML auto spacing uses 240ths of a line; exact/atLeast use twips.
      // Resolve fixed spacing after paragraph-style font inheritance below.
      const rule = attribute(spacing, 'lineRule');
      const fixed = ['exact', 'atLeast'].includes(rule);
      format['_lineSpacingTwips'] = fixed ? line : undefined;
      if (fixed) {
        // Fixed spacing is reported in points with its rule; auto stays a percent.
        format['lineSpacingPt'] = line / 20;
        format['lineSpacingRule'] = rule === 'exact' ? 'exact' : 'atLeast';
      } else {
        format['lineSpacingPercent'] = (line / 240) * 100;
      }
    }
    if (Number.isFinite(before) && attribute(spacing, 'before') !== '')
      format['spaceBeforePt'] = before / 20;
    if (Number.isFinite(after) && attribute(spacing, 'after') !== '')
      format['spaceAfterPt'] = after / 20;
    // Word also stores paragraph spacing in lines (beforeLines/afterLines),
    // each in hundredths of a line. When present these take precedence.
    const beforeLines = Number(attribute(spacing, 'beforeLines'));
    if (Number.isFinite(beforeLines) && attribute(spacing, 'beforeLines') !== '')
      format['spaceBeforeLines'] = beforeLines / 100;
    const afterLines = Number(attribute(spacing, 'afterLines'));
    if (Number.isFinite(afterLines) && attribute(spacing, 'afterLines') !== '')
      format['spaceAfterLines'] = afterLines / 100;
  }
  const indent = child(properties, 'ind');
  if (indent) {
    const chars = Number(attribute(indent, 'firstLineChars'));
    if (Number.isFinite(chars) && attribute(indent, 'firstLineChars') !== '')
      format['firstLineChars'] = chars / 100;
    const leftChars = Number(attribute(indent, 'leftChars'));
    if (Number.isFinite(leftChars) && attribute(indent, 'leftChars') !== '')
      format['leftChars'] = leftChars / 100;
    const hangingChars = Number(attribute(indent, 'hangingChars'));
    if (Number.isFinite(hangingChars) && attribute(indent, 'hangingChars') !== '')
      format['hangingChars'] = hangingChars / 100;
    const rightChars = Number(attribute(indent, 'rightChars'));
    if (Number.isFinite(rightChars) && attribute(indent, 'rightChars') !== '')
      format['rightChars'] = rightChars / 100;
  }
  const outline = child(properties, 'outlineLvl');
  const numbering = child(properties, 'numPr');
  if (numbering) {
    const id = child(numbering, 'numId');
    const level = child(numbering, 'ilvl');
    if (id) format['numberingId'] = attribute(id, 'val');
    if (level) format['listLevel'] = Number(attribute(level, 'val'));
  }
  if (outline) {
    const level = Number(attribute(outline, 'val'));
    if (Number.isInteger(level) && level >= 0 && level <= 9) format['outlineLevel'] = level;
  }
  const border = child(properties, 'pBdr');
  const ruled = (edge: string): boolean => {
    if (!border) return false;
    const node = child(border, edge);
    return Boolean(node) && ['single', 'thin', 'medium', 'thick'].includes(attribute(node!, 'val'));
  };
  if (border && ['top', 'left', 'bottom', 'right'].every(ruled)) format['border'] = 'box';
  else if (ruled('bottom')) format['border'] = 'horizontal';
  if (format['border']) {
    const bottom = child(border!, 'bottom');
    const color = bottom ? attribute(bottom, 'color') : '';
    if (/^[0-9a-f]{6}$/i.test(color) && color.toLowerCase() !== 'auto')
      format['borderColor'] = `#${color.toUpperCase()}`;
  }
  // Pagination flags are on/off elements; an explicit off is the default.
  for (const [key, name] of [
    ['keepNext', 'keepNext'],
    ['keepLines', 'keepLines'],
    ['widowControl', 'widowControl'],
    ['pageBreakBefore', 'pageBreakBefore'],
    ['autoSpaceDE', 'autoSpaceDE'],
    ['autoSpaceDN', 'autoSpaceDN'],
    ['overflowPunct', 'overflowPunct'],
    ['wordWrap', 'wordWrap']
  ] as const) {
    const element = child(properties, name);
    if (element && !['0', 'false', 'off', 'none'].includes(attribute(element, 'val')))
      format[key] = true;
  }
  const contextual = child(properties, 'contextualSpacing');
  if (contextual && !['0', 'false', 'off', 'none'].includes(attribute(contextual, 'val')))
    format['contextualSpacing'] = true;
  const snapToGrid = child(properties, 'snapToGrid');
  if (snapToGrid && !['0', 'false', 'off', 'none'].includes(attribute(snapToGrid, 'val')))
    format['snapToGrid'] = true;
  const bidi = child(properties, 'bidi');
  if (bidi && !['0', 'false', 'off', 'none'].includes(attribute(bidi, 'val')))
    format['rightToLeft'] = true;
  const suppressHyphens = child(properties, 'suppressAutoHyphens');
  if (suppressHyphens && !['0', 'false', 'off', 'none'].includes(attribute(suppressHyphens, 'val')))
    format['suppressAutoHyphens'] = true;
  const mirror = child(properties, 'mirrorIndents');
  if (mirror && !['0', 'false', 'off', 'none'].includes(attribute(mirror, 'val')))
    format['mirrorIndents'] = true;
  // Paragraph shading is a solid `w:shd` fill in pPr, distinct from character
  // shading in rPr.
  const paragraphShading = child(properties, 'shd');
  const shadingFill = paragraphShading ? attribute(paragraphShading, 'fill') : undefined;
  if (shadingFill && /^[0-9a-fA-F]{6}$/.test(shadingFill))
    format['paragraphShading'] = `#${shadingFill.toUpperCase()}`;
  else if (paragraphShading && shadingFill?.toLowerCase() === 'auto')
    format['paragraphShading'] = 'none';
  // Paragraph tab stops: w:tabs/w:tab, each with a val, position (twips) and
  // optional leader. Read them in document order so the editor can show them.
  const tabsNode = child(properties, 'tabs');
  if (tabsNode) {
    const stops = directChildren(tabsNode, WORD, 'tab')
      .map((tab) => {
        const val = attribute(tab, 'val').toLowerCase();
        const pos = Number(attribute(tab, 'pos'));
        if (!['left', 'right', 'center', 'decimal', 'bar'].includes(val)) return undefined;
        if (!Number.isFinite(pos) || pos < 0) return undefined;
        const leader = attribute(tab, 'leader').toLowerCase();
        return {
          posPt: pos / 20,
          align: val as 'left' | 'right' | 'center' | 'decimal' | 'bar',
          ...(['dot', 'hyphen', 'underscore'].includes(leader) ? { leader } : {})
        };
      })
      .filter(
        (
          stop
        ): stop is {
          posPt: number;
          align: 'left' | 'right' | 'center' | 'decimal' | 'bar';
          leader?: 'dot' | 'hyphen' | 'underscore';
        } => stop !== undefined
      )
      .slice(0, 64);
    if (stops.length) format['tabStops'] = stops;
  }
  const suppressLineNumbers = child(properties, 'suppressLineNumbers');
  if (
    suppressLineNumbers &&
    !['0', 'false', 'off', 'none'].includes(attribute(suppressLineNumbers, 'val'))
  )
    format['suppressLineNumbers'] = true;
  const kinsoku = child(properties, 'kinsoku');
  if (kinsoku && !['0', 'false', 'off', 'none'].includes(attribute(kinsoku, 'val')))
    format['kinsoku'] = true;
  const topLinePunct = child(properties, 'topLinePunct');
  if (topLinePunct && !['0', 'false', 'off', 'none'].includes(attribute(topLinePunct, 'val')))
    format['topLinePunct'] = true;
  const adjustRightInd = child(properties, 'adjustRightInd');
  if (adjustRightInd && !['0', 'false', 'off', 'none'].includes(attribute(adjustRightInd, 'val')))
    format['adjustRightInd'] = true;
  const textAlignment = child(properties, 'textAlignment');
  if (textAlignment) {
    const value = attribute(textAlignment, 'val');
    if (['auto', 'top', 'center', 'baseline', 'bottom'].includes(value))
      format['textAlignment'] = value;
  }
  return format;
}

/** Outline level (0-based) for every paragraph style, resolved through basedOn
 * and falling back to the built-in Heading/Title names. 9 means body text. */
function styleOutlineLevels(archive: OoxmlPackage): Map<string, number> {
  const levels = new Map<string, number>();
  const part = stylePart(archive);
  if (!part) return levels;
  const root = parseXml(archive.part(part));
  if (root.ns !== WORD || root.localName !== 'styles') return levels;
  const definitions = new Map<string, XmlElement>();
  for (const style of directChildren(root, WORD, 'style')) {
    if (attribute(style, 'type') !== 'paragraph') continue;
    const id = attribute(style, 'styleId');
    if (id) definitions.set(id, style);
  }
  const resolve = (id: string, seen = new Set<string>()): number | undefined => {
    const definition = definitions.get(id);
    if (!definition || seen.has(id) || seen.size > 64) return undefined;
    seen.add(id);
    const props = child(definition, 'pPr');
    const outline = props ? child(props, 'outlineLvl') : undefined;
    if (outline) {
      const level = Number(attribute(outline, 'val'));
      if (Number.isInteger(level) && level >= 0 && level <= 8) return level;
    }
    const styleName = attribute(child(definition, 'name') ?? definition, 'val') || id;
    const heading = /^heading\s*([1-9])$/i.exec(styleName);
    if (heading) return Number(heading[1]) - 1;
    const base = child(definition, 'basedOn');
    return base ? resolve(attribute(base, 'val'), seen) : undefined;
  };
  for (const id of definitions.keys()) {
    const level = resolve(id);
    if (level !== undefined) levels.set(id, level);
  }
  return levels;
}

/** Heading level of a paragraph: a direct outlineLvl wins, then its style's
 * resolved level, then the built-in Heading/Title style IDs. */
function paragraphHeadingLevel(
  paragraph: XmlElement,
  styleLevels: Map<string, number>
): number | undefined {
  const props = child(paragraph, 'pPr');
  if (!props) return undefined;
  const outline = child(props, 'outlineLvl');
  if (outline) {
    const level = Number(attribute(outline, 'val'));
    if (Number.isInteger(level) && level >= 0 && level <= 8) return level;
  }
  const style = child(props, 'pStyle');
  const id = style ? attribute(style, 'val') : '';
  if (!id) return undefined;
  if (styleLevels.has(id)) return styleLevels.get(id);
  const heading = /^heading\s*([1-9])$/i.exec(id);
  if (heading) return Number(heading[1]) - 1;
  return undefined;
}

function stylePart(archive: OoxmlPackage): string | undefined {
  let part = 'word/styles.xml';
  if (archive.has('word/_rels/document.xml.rels')) {
    const relations = parseXml(archive.part('word/_rels/document.xml.rels'));
    for (const relation of directChildren(relations, PACKAGE_REL, 'Relationship')) {
      const type = attr(relation, 'Type') ?? '';
      if (!type.endsWith('/styles') || attr(relation, 'TargetMode') === 'External') continue;
      const target = attr(relation, 'Target') ?? '';
      if (target === '' || target.includes('\\')) continue;
      const resolved = target.startsWith('/')
        ? posix.normalize(target.slice(1))
        : posix.normalize(posix.join('word', target));
      if (resolved === '..' || resolved.startsWith('../')) continue;
      part = resolved;
      break;
    }
  }
  return archive.has(part) ? part : undefined;
}

/** Accept the familiar Word heading spelling only when the document owns that ID.
 * Exact custom IDs win, and unknown styles still fail the existing catalog check. */
function paragraphStyleId(archive: OoxmlPackage, requested: string): string {
  const heading = /^Heading ([1-9])$/.exec(requested);
  if (!heading) return requested;
  const part = stylePart(archive);
  if (!part) return requested;
  const ids = new Set(
    directChildren(parseXml(archive.part(part)), WORD, 'style')
      .filter((style) => attribute(style, 'type') === 'paragraph')
      .map((style) => attribute(style, 'styleId'))
  );
  const canonical = `Heading${heading[1]}`;
  return !ids.has(requested) && ids.has(canonical) ? canonical : requested;
}

function styleNote(style: XmlElement): string | undefined {
  const paragraph = child(style, 'pPr');
  const run = child(style, 'rPr');
  const notes: string[] = [];
  if (run && child(run, 'i')) notes.push('斜体');
  const indent = paragraph ? child(paragraph, 'ind') : undefined;
  const left = indent ? attribute(indent, 'left') : '';
  if (left !== '' && left !== '0') notes.push(`缩进 ${left}`);
  const border = paragraph ? child(paragraph, 'pBdr') : undefined;
  const edge = border ? child(border, 'left') : undefined;
  if (edge && attribute(edge, 'val') === 'single') notes.push('左边线');
  const color = run ? child(run, 'color') : undefined;
  const hex = color ? attribute(color, 'val') : '';
  if (/^[0-9a-fA-F]{6}$/.test(hex)) notes.push(`#${hex.toUpperCase()}`);
  const size = run ? child(run, 'sz') : undefined;
  const half = size ? Number(attribute(size, 'val')) : NaN;
  if (Number.isFinite(half) && half > 0) {
    notes.push(`${half / 2} 磅`);
  }
  return notes.length > 0 ? notes.join(' ') : undefined;
}

function styleViews(
  archive: OoxmlPackage,
  blocks: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  const part = stylePart(archive);
  if (!part) return [];
  const root = parseXml(archive.part(part));
  if (root.ns !== WORD || root.localName !== 'styles') return [];
  const definitions = new Map<string, XmlElement>();
  let defaultID = 'Normal';
  for (const style of directChildren(root, WORD, 'style')) {
    if (attribute(style, 'type') !== 'paragraph') continue;
    const id = attribute(style, 'styleId');
    if (!id) continue;
    definitions.set(id, style);
    if (attribute(style, 'default') === '1') defaultID = id;
  }
  const properties = (element: XmlElement): Record<string, unknown> => {
    return { ...paragraphFormat(child(element, 'pPr')), ...runFormat(element) };
  };
  const defaults: Record<string, unknown> = {};
  const docDefaults = child(root, 'docDefaults');
  if (docDefaults) {
    for (const group of docDefaults.children)
      if (group.kind === 'element') Object.assign(defaults, properties(group));
  }
  const resolve = (id: string, seen = new Set<string>()): Record<string, unknown> => {
    const definition = definitions.get(id);
    if (!definition || seen.has(id) || seen.size > 64) return { ...defaults };
    seen.add(id);
    const base = child(definition, 'basedOn');
    const inherited = base ? resolve(attribute(base, 'val'), seen) : { ...defaults };
    return { ...inherited, ...properties(definition) };
  };
  const catalog = [...definitions].map(([id, style]) => {
    const note = styleNote(style);
    return {
      id,
      name: attribute(child(style, 'name') ?? style, 'val') || id,
      format: resolve(id),
      default: id === defaultID,
      ...(note ? { note } : {})
    };
  });
  for (const block of blocks) {
    if (block['type'] === 'table') continue;
    const id = (block['style'] as string) || defaultID;
    block['style'] = id;
    block['textBaseFormat'] = {
      ...resolve(id),
      ...(block['textBaseFormat'] as Record<string, unknown>)
    };
    block['format'] = { ...resolve(id), ...(block['format'] as Record<string, unknown>) };
    const level = (block['format'] as Record<string, unknown>)['outlineLevel'];
    if (level !== undefined) block['outlineLevel'] = level;
  }
  return catalog;
}

/** The nested `w:txbxContent` story a `wps:wsp` carries when it is a text box. */
function textBoxContent(shape: XmlElement): XmlElement | undefined {
  let found: XmlElement | undefined;
  walkElements(shape, (node) => {
    if (!found && node.ns === WORD && node.localName === 'txbxContent') found = node;
  });
  return found;
}

/** Text of a text box's nested story, one line per body paragraph. The body's
 *  `wordText` skips `w:txbxContent`, so read the paragraphs inside it directly. */
function textBoxText(content: XmlElement): string {
  const lines: string[] = [];
  const visit = (node: XmlElement): void => {
    if (node.ns === WORD && node.localName === 'p') {
      lines.push(wordText(node));
      return;
    }
    for (const item of node.children) if (item.kind === 'element') visit(item);
  };
  visit(content);
  return lines.join('\n');
}

function shapeExtent(shape: XmlElement): { cx: number; cy: number } {
  let cx = 0;
  let cy = 0;
  walkElements(shape, (item) => {
    if (item.ns === DRAWINGML && item.localName === 'ext') {
      cx = Number(attr(item, 'cx')) || cx;
      cy = Number(attr(item, 'cy')) || cy;
    }
  });
  return { cx, cy };
}

/** Preset shapes a paragraph carries as inline `wps:wsp` objects. A picture's
 *  `pic:pic` is not a shape, so only `a:prstGeom` inside a `wps:wsp` counts.
 *  A text box is a `wps:wsp` with a nested story; it is reported separately. */
function wordParagraphShapes(
  paragraph: XmlElement
): Array<{ preset: string; widthPt: number; heightPt: number }> {
  const shapes: Array<{ preset: string; widthPt: number; heightPt: number }> = [];
  walkElements(paragraph, (node) => {
    if (node.ns !== WORD_SHAPE || node.localName !== 'wsp') return;
    if (textBoxContent(node)) return;
    let preset = '';
    walkElements(node, (item) => {
      if (item.ns === DRAWINGML && item.localName === 'prstGeom') preset = attr(item, 'prst') ?? '';
    });
    if (!preset) return;
    const { cx, cy } = shapeExtent(node);
    shapes.push({
      preset,
      widthPt: cx ? Math.round((cx / 12700) * 100) / 100 : 0,
      heightPt: cy ? Math.round((cy / 12700) * 100) / 100 : 0
    });
  });
  return shapes;
}

/** Text boxes a paragraph carries as inline `wps:wsp` objects. Their nested text
 *  is a separate story and never enters the paragraph's body text/offsets. */
function wordParagraphTextBoxes(
  paragraph: XmlElement
): Array<{ text: string; widthPt: number; heightPt: number }> {
  const boxes: Array<{ text: string; widthPt: number; heightPt: number }> = [];
  walkElements(paragraph, (node) => {
    if (node.ns !== WORD_SHAPE || node.localName !== 'wsp') return;
    const content = textBoxContent(node);
    if (!content) return;
    const { cx, cy } = shapeExtent(node);
    boxes.push({
      text: textBoxText(content),
      widthPt: cx ? Math.round((cx / 12700) * 100) / 100 : 0,
      heightPt: cy ? Math.round((cy / 12700) * 100) / 100 : 0
    });
  });
  return boxes;
}

function paragraphView(
  paragraph: XmlElement,
  id: string,
  type: 'paragraph' | 'cell',
  linkTargets = new Map<string, string>(),
  scopes?: WeakMap<XmlElement, Map<string, string>>
): Record<string, unknown> {
  const text = wordText(paragraph, scopes);
  const props = child(paragraph, 'pPr');
  const style = props ? child(props, 'pStyle') : undefined;
  const noteOf = (run: XmlElement): { kind: 'footnote' | 'endnote'; id: number } | undefined => {
    for (const [local, kind] of [
      ['footnoteReference', 'footnote'],
      ['endnoteReference', 'endnote']
    ] as const) {
      const reference = directChildren(run, WORD, local)[0];
      if (reference) {
        const value = Number(attr(reference, 'id', WORD));
        return { kind, id: Number.isSafeInteger(value) ? value : -1 };
      }
    }
    return undefined;
  };
  const runs = wordParagraphRuns(paragraph)
    .map((run) => {
      const note = noteOf(run);
      return {
        text: wordText(run, scopes),
        format: runFormat(run),
        ...(note ? { note } : {}),
        ...(wordRunLink(paragraph, run, linkTargets)
          ? { link: wordRunLink(paragraph, run, linkTargets) }
          : {})
      };
    })
    // A note reference carries no text but must survive so the client can render
    // its superscript marker.
    .filter((run) => run.text !== '' || run.note !== undefined);
  const firstRun = wordParagraphRuns(paragraph)[0];
  const editable = editableParagraph(paragraph);
  const shapes = wordParagraphShapes(paragraph);
  const textBoxes = wordParagraphTextBoxes(paragraph);
  const regions = editable ? paragraphRegions(paragraph) : [];
  const format = { ...paragraphFormat(props), ...(firstRun ? runFormat(firstRun) : {}) };
  const pageBreak = props ? child(props, 'pageBreakBefore') : undefined;
  // A dedicated column-break paragraph holds exactly one `w:br w:type="column"`
  // and no text; the editor renders it as a marker instead of a blank line. A
  // paragraph that carries real text alongside a column break is ordinary
  // content, so it must not take the marker treatment.
  const hasColumnBreak = wordParagraphRuns(paragraph).some((run) =>
    directChildren(run, WORD, 'br').some((br) => attribute(br, 'type') === 'column')
  );
  const columnBreak = hasColumnBreak && text.replaceAll('\n', '') === '';
  const ruby = paragraphRuby(paragraph, scopes).flatMap(({ baseText, rubyText, start }) =>
    baseText && rubyText ? [{ text: baseText, rubyText, start }] : []
  );
  return {
    blockId: id,
    type,
    text,
    style: style ? attribute(style, 'val') : '',
    editable,
    ...(ruby.length ? { ruby } : {}),
    ...(columnBreak ? { columnBreak: true } : {}),
    ...(directChildren(paragraph, WORD, 'hyperlink').length ? { hasHyperlinks: true } : {}),
    ...(() => {
      const checkbox = wordCheckboxState(paragraph);
      return checkbox ? { checkbox } : {};
    })(),
    ...(() => {
      const bookmarks = wordParagraphBookmarks(paragraph, wordText);
      return bookmarks.length ? { bookmarks } : {};
    })(),
    ...(regions.length > 1
      ? {
          textSegments: regions.map((region) =>
            region.segments.map((segment) => segment.text).join('')
          )
        }
      : {}),
    truncated: false,
    textBaseFormat: paragraphFormat(props),
    format,
    ...(format['outlineLevel'] === undefined ? {} : { outlineLevel: format['outlineLevel'] }),
    ...(pageBreak
      ? { pageBreakBefore: !['0', 'false', 'off'].includes(attribute(pageBreak, 'val')) }
      : {}),
    ...(shapes.length ? { shapes } : {}),
    ...(textBoxes.length ? { textBoxes } : {}),
    ...(runs.map((run) => run.text).join('') === text ? { runs } : {})
  };
}

/** The document background fill from `w:background/@w:color`, as #RRGGBB; absent
 *  when the document has no page background or it is `auto`. */
function documentBackground(root: XmlElement): string | undefined {
  const background = directChildren(root, WORD, 'background')[0];
  const color = background ? attribute(background, 'color').toLowerCase() : '';
  return /^[0-9a-f]{6}$/.test(color) ? `#${color.toUpperCase()}` : undefined;
}

function pageLayout(body: XmlElement): Record<string, unknown> {
  const view: Record<string, unknown> = {
    pageSize: 'A4',
    orientation: 'portrait',
    widthPt: 595.3,
    heightPt: 841.9,
    marginTopPt: 72,
    marginBottomPt: 72,
    marginLeftPt: 90,
    marginRightPt: 90
  };
  const section = child(body, 'sectPr');
  if (!section) return view;
  const size = child(section, 'pgSz');
  if (size) {
    const width = Number(attribute(size, 'w'));
    const height = Number(attribute(size, 'h'));
    if (width > 0 && height > 0) {
      view['widthPt'] = width / 20;
      view['heightPt'] = height / 20;
      if (width > height || (width === height && attribute(size, 'orient') === 'landscape'))
        view['orientation'] = 'landscape';
      if (Math.min(width, height) === 12_240 && Math.max(width, height) === 15_840)
        view['pageSize'] = 'Letter';
      else if (Math.min(width, height) !== 11_906 || Math.max(width, height) !== 16_838)
        view['pageSize'] = 'custom';
    }
  }
  const margins = child(section, 'pgMar');
  if (margins) {
    for (const [key, name] of [
      ['marginTopPt', 'top'],
      ['marginBottomPt', 'bottom'],
      ['marginLeftPt', 'left'],
      ['marginRightPt', 'right'],
      ['headerDistancePt', 'header'],
      ['footerDistancePt', 'footer']
    ] as const) {
      const value = Number(attribute(margins, name));
      if (Number.isFinite(value) && attribute(margins, name) !== '') view[key] = value / 20;
    }
    // `w:gutter` is the binding allowance added to the inner margin.
    const gutter = Number(attribute(margins, 'gutter'));
    if (Number.isFinite(gutter) && gutter > 0 && attribute(margins, 'gutter') !== '')
      view['gutterPt'] = gutter / 20;
  }
  const columnsNode = child(section, 'cols');
  const columnCount = Number(attribute(columnsNode ?? section, 'num'));
  view['columns'] = Number.isFinite(columnCount) && columnCount > 0 ? columnCount : 1;
  if (margins && ['1', 'true'].includes(attribute(margins, 'mirrorMargins')))
    view['mirrorMargins'] = true;
  view['differentFirstPage'] = child(section, 'titlePg') !== undefined;
  const gridNode = child(section, 'docGrid');
  const linePitch = Number(attribute(gridNode ?? section, 'linePitch'));
  if (gridNode && Number.isFinite(linePitch) && linePitch > 0) view['lineGridPt'] = linePitch / 20;
  const columnSpace = Number(attribute(columnsNode ?? section, 'space'));
  if (columnsNode && Number.isFinite(columnSpace) && columnSpace >= 0)
    view['columnSpacePt'] = columnSpace / 20;
  // `w:pgNumType` sets the page-number format and the first number for the
  // section's PAGE fields.
  const pageNumberType = child(section, 'pgNumType');
  if (pageNumberType) {
    const format = attribute(pageNumberType, 'fmt');
    if (['decimal', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter'].includes(format))
      view['pageNumberFormat'] = format;
    const start = Number(attribute(pageNumberType, 'start'));
    if (Number.isInteger(start) && start >= 1 && start <= 32767) view['pageNumberStart'] = start;
  }
  // `w:lnNumType` turns on line numbering for the section; its `restart`
  // attribute chooses where the count resets.
  const lineNumbering = child(section, 'lnNumType');
  if (lineNumbering) {
    view['lineNumbers'] = true;
    const restart = attribute(lineNumbering, 'restart');
    view['lineNumberRestart'] = ['newPage', 'newSection', 'continuous'].includes(restart)
      ? restart
      : 'newPage';
  }
  // A page border is `w:pgBorders` with a rule on all four edges; a single edge
  // is unusual enough that only the framed page is reported.
  const pageBorders = child(section, 'pgBorders');
  const framed = (edge: string): boolean => {
    const node = pageBorders ? child(pageBorders, edge) : undefined;
    return Boolean(node) && !['nil', 'none'].includes(attribute(node!, 'val'));
  };
  if (pageBorders && ['top', 'left', 'bottom', 'right'].every(framed)) view['pageBorder'] = 'box';
  // `w:vAlign` centres the section's body text vertically on the page.
  const sectionVAlign = child(section, 'vAlign');
  const vAlignValue = sectionVAlign ? attribute(sectionVAlign, 'val') : '';
  if (['top', 'center', 'both', 'bottom'].includes(vAlignValue))
    view['pageVerticalAlign'] = vAlignValue;
  return view;
}

function paragraphXml(text: string, style: string, index: number): string {
  const properties = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  const run =
    text === '' ? '' : `<w:r><w:t xml:space="preserve">${escapeXmlText(text)}</w:t></w:r>`;
  return `<w:p w14:paraId="${index.toString(16).padStart(8, '0').toUpperCase()}">${properties}${run}</w:p>`;
}

function starterParagraphs(title: string, template: string): Array<[string, string]> {
  const paragraphs: Array<[string, string]> = [['Title', title]];
  if (template === 'report') {
    for (const heading of ['一、背景与目标', '二、主要进展', '三、风险与问题', '四、下一步计划']) {
      paragraphs.push(['Heading1', heading], ['', '']);
    }
  } else if (template === 'minutes') {
    paragraphs.push(['Normal', '会议时间：'], ['Normal', '会议地点：'], ['Normal', '参会人员：']);
    for (const heading of ['一、议题与讨论', '二、决议事项', '三、行动项与责任人']) {
      paragraphs.push(['Heading1', heading], ['', '']);
    }
  }
  return paragraphs;
}

function starterStyles(): string {
  const names = ['Normal', 'Title', 'Heading1', 'Heading2', 'Heading3'];
  const halfPoints: Record<string, number> = {
    Normal: 21,
    Title: 56,
    Heading1: 40,
    Heading2: 32,
    Heading3: 28
  };
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="${WORD}">` +
    names
      .map(
        (name) =>
          `<w:style w:type="paragraph" w:styleId="${name}"${name === 'Normal' ? ' w:default="1"' : ''}>` +
          `<w:name w:val="${name}"/>${name === 'Normal' ? '' : '<w:basedOn w:val="Normal"/>'}` +
          `<w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="160"/>` +
          (name.startsWith('Heading')
            ? `<w:keepNext/><w:keepLines/><w:outlineLvl w:val="${Number(name.slice(-1)) - 1}"/>`
            : '') +
          `</w:pPr><w:rPr><w:sz w:val="${halfPoints[name]}"/>` +
          (name === 'Normal' ? '<w:rFonts w:eastAsia="宋体"/>' : '<w:b w:val="1"/>') +
          '</w:rPr></w:style>'
      )
      .join('') +
    '</w:styles>'
  );
}

function builtInStyle(name: string, prefix: string): string {
  if (name === 'Hyperlink') {
    const tag = (local: string) => xmlName(prefix, local);
    return `<${tag('style')} w:type="character" w:styleId="Hyperlink"><${tag('name')} w:val="Hyperlink"/><${tag('rPr')}><${tag('color')} w:val="0563C1"/><${tag('u')} w:val="single"/></${tag('rPr')}></${tag('style')}>`;
  }
  const sizes: Record<string, number> = {
    Normal: 21,
    Title: 56,
    Heading1: 40,
    Heading2: 32,
    Heading3: 28,
    Heading4: 26,
    Heading5: 24,
    Heading6: 22,
    Quote: 24,
    ListParagraph: 24,
    ListBullet: 24,
    ListNumber: 24,
    Caption: 20,
    TOC1: 24,
    TOC2: 24,
    TOC3: 24,
    TOC4: 24,
    TOC5: 24,
    TOC6: 24,
    TOC7: 24,
    TOC8: 24,
    TOC9: 24
  };
  const size = sizes[name];
  if (!size) throw new OfficeError('operationInvalid', `Word style ${name} is not defined.`);
  const element = (local: string): string => xmlName(prefix, local);
  const heading = /^Heading[1-6]$/.test(name);
  const outline = heading
    ? `<${element('keepNext')}/><${element('keepLines')}/><${element('outlineLvl')} w:val="${Number(name.slice(-1)) - 1}"/>`
    : '';
  const indent =
    name.startsWith('List') || name === 'Quote'
      ? `<${element('ind')} w:left="720"${name === 'Quote' ? ' w:right="720"' : ''}/>`
      : '';
  const fonts = name === 'Normal' ? `<${element('rFonts')} w:eastAsia="宋体"/>` : '';
  const bold =
    name !== 'Normal' && !name.startsWith('List') && !/^TOC[1-9]$/.test(name) && name !== 'Caption'
      ? `<${element('b')} w:val="1"/>`
      : '';
  const italic = name === 'Quote' ? `<${element('i')} w:val="1"/>` : '';
  const color = name === 'Normal' ? '000000' : name === 'Quote' ? '5E7288' : '';
  return (
    `<${element('style')} w:type="paragraph" w:styleId="${name}"${name === 'Normal' ? ' w:default="1"' : ''}>` +
    `<${element('name')} w:val="${name}"/>` +
    (name === 'Normal' ? '' : `<${element('basedOn')} w:val="Normal"/>`) +
    `<${element('next')} w:val="Normal"/><${element('qFormat')}/>` +
    `<${element('pPr')}><${element('spacing')} w:after="160"/>${indent}${outline}</${element('pPr')}>` +
    `<${element('rPr')}>${fonts}${bold}${italic}` +
    (color ? `<${element('color')} w:val="${color}"/>` : '') +
    `<${element('sz')} w:val="${size}"/><${element('szCs')} w:val="${size}"/></${element('rPr')}>` +
    `</${element('style')}>`
  );
}

function appendXmlChild(part: Uint8Array, root: XmlElement, markup: string): Uint8Array {
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (part[root.openEnd - 2] === 47)
    return applyBytePatches(part, [
      {
        start: root.openEnd - 2,
        end: root.openEnd,
        bytes: encode(`>${markup}</${root.rawName}>`)
      }
    ]);
  return applyBytePatches(part, [
    { start: root.closeStart, end: root.closeStart, bytes: encode(markup) }
  ]);
}

function ensureDocxStyles(content: Uint8Array, requested: string[]): Uint8Array {
  if (requested.length === 0) return content;
  const archive = new OoxmlPackage(content);
  let partName = 'word/styles.xml';
  let relationFound = false;
  let relationsPart: Uint8Array | undefined;
  if (archive.has('word/_rels/document.xml.rels')) {
    relationsPart = archive.part('word/_rels/document.xml.rels');
    const relations = parseXml(relationsPart);
    if (relations.ns !== PACKAGE_REL || relations.localName !== 'Relationships')
      throw new OfficeError('packageInvalid', 'Word relationships are invalid.');
    for (const relation of directChildren(relations, PACKAGE_REL, 'Relationship')) {
      if (attr(relation, 'Type') !== STYLES_REL) continue;
      const target = attr(relation, 'Target') ?? '';
      if (
        relationFound ||
        attr(relation, 'TargetMode') === 'External' ||
        target === '' ||
        /[\\:?#]/.test(target)
      )
        throw new OfficeError('packageInvalid', 'Word styles relationship is unsafe.');
      relationFound = true;
      partName = target.startsWith('/')
        ? posix.normalize(target.slice(1))
        : posix.normalize(posix.join('word', target));
      if (partName === '..' || partName.startsWith('../') || !archive.has(partName))
        throw new OfficeError('packageInvalid', 'Word styles part is missing or unsafe.');
    }
  }
  let stylesPart: Uint8Array;
  if (archive.has(partName)) {
    stylesPart = archive.part(partName);
    let root = parseXml(stylesPart);
    if (root.ns !== WORD || root.localName !== 'styles')
      throw new OfficeError('packageInvalid', 'Word styles root is invalid.');
    const namespace = root.attrs.find((item) => item.rawName === 'xmlns:w');
    if (namespace && namespace.value !== WORD)
      throw new OfficeError('packageInvalid', 'Word style namespace is invalid.');
    if (!namespace) {
      const offset = insertionOffset(stylesPart, root);
      stylesPart = applyBytePatches(stylesPart, [
        {
          start: offset,
          end: offset,
          bytes: new TextEncoder().encode(` xmlns:w="${WORD}"`)
        }
      ]);
      root = parseXml(stylesPart);
    }
    const existing = new Set(
      directChildren(root, WORD, 'style').map((style) => attribute(style, 'styleId'))
    );
    const missing = new Set(requested.filter((name) => name !== '' && !existing.has(name)));
    // TOC levels and the Hyperlink character style are fixed OOXML conventions
    // every document can carry, so they are added on demand even to a themed
    // template with a closed style map.
    const addable = (name: string): boolean => name === 'Hyperlink' || /^TOC[1-9]$/.test(name);
    const closedCatalog =
      existing.has('Caption') ||
      existing.has('Subtitle') ||
      existing.has('ListNumber') ||
      existing.has('List1') ||
      existing.has('ThemeTable');
    if (closedCatalog && [...missing].some((name) => !addable(name)))
      throw new OfficeError(
        'operationInvalid',
        `样式 ${[...missing]
          .filter((name) => !addable(name))
          .sort()
          .join('、')} 不在这份文档的样式映射里。`
      );
    if (missing.size > 0 && !existing.has('Normal')) missing.add('Normal');
    if (missing.size > 0) {
      const definitions = [...missing]
        .sort((left, right) =>
          left === 'Normal' ? -1 : right === 'Normal' ? 1 : left.localeCompare(right)
        )
        .map((name) => builtInStyle(name, root.prefix))
        .join('');
      stylesPart = appendXmlChild(stylesPart, root, definitions);
    }
  } else {
    const names = new Set([...requested, 'Normal']);
    const definitions = [...names]
      .sort((left, right) =>
        left === 'Normal' ? -1 : right === 'Normal' ? 1 : left.localeCompare(right)
      )
      .map((name) => builtInStyle(name, 'w'))
      .join('');
    stylesPart = new TextEncoder().encode(`<w:styles xmlns:w="${WORD}">${definitions}</w:styles>`);
  }
  if (!archive.has('[Content_Types].xml'))
    throw new OfficeError('packageInvalid', 'Word content types part is missing.');
  let typesPart = archive.part('[Content_Types].xml');
  const types = parseXml(typesPart);
  if (types.ns !== CONTENT_TYPES || types.localName !== 'Types')
    throw new OfficeError('packageInvalid', 'Word content types root is invalid.');
  const hasOverride = directChildren(types, CONTENT_TYPES, 'Override').some(
    (override) => attr(override, 'PartName') === `/${partName}`
  );
  if (!hasOverride)
    typesPart = appendXmlChild(
      typesPart,
      types,
      `<${xmlName(types.prefix, 'Override')} PartName="/${partName}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`
    );
  if (!relationsPart)
    relationsPart = new TextEncoder().encode(`<Relationships xmlns="${PACKAGE_REL}"/>`);
  if (!relationFound) {
    const relations = parseXml(relationsPart);
    const used = new Set(
      directChildren(relations, PACKAGE_REL, 'Relationship').map((relation) => attr(relation, 'Id'))
    );
    let index = 1;
    while (used.has(`rIdOfficeStyles${index}`)) index += 1;
    relationsPart = appendXmlChild(
      relationsPart,
      relations,
      `<${xmlName(relations.prefix, 'Relationship')} Id="rIdOfficeStyles${index}" Type="${STYLES_REL}" Target="${posix.relative('word', partName)}"/>`
    );
  }
  return archive.replaceParts({
    [partName]: stylesPart,
    '[Content_Types].xml': typesPart,
    'word/_rels/document.xml.rels': relationsPart
  });
}

const DOCX_THEME_CHROME = [
  'word/header1.xml',
  'word/header2.xml',
  'word/header3.xml',
  'word/footer1.xml',
  'word/footer2.xml',
  'word/footer3.xml'
] as const;
const DOCX_THEME_SETTINGS = 'word/settings.xml';
const DOCX_THEME_NUMBERING = 'word/numbering.xml';
const DOCX_THEME_PART = 'word/theme/theme1.xml';

function themeBody(themeDocument: string): { cover: string; section: string } {
  const sections = [...themeDocument.matchAll(/<w:sectPr[\s\S]*?<\/w:sectPr>/g)];
  const last = sections.at(-1);
  if (!last) throw new OfficeError('packageInvalid', 'Word theme is missing page setup.');
  if (sections.length === 1) return { cover: '', section: last[0] };
  const bodyStart = themeDocument.indexOf('<w:body');
  const bodyOpenEnd = themeDocument.indexOf('>', bodyStart) + 1;
  return { cover: themeDocument.slice(bodyOpenEnd, last.index), section: last[0] };
}

function applyShippedDocxTheme(blank: Uint8Array, themeBytes: Uint8Array): Uint8Array {
  const theme = new OoxmlPackage(themeBytes);
  const themeDocument = new TextDecoder().decode(theme.part('word/document.xml'));
  const { cover, section } = themeBody(themeDocument);
  const base = new OoxmlPackage(blank);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let body = decoder.decode(base.part('word/document.xml'));
  if (!body.includes('xmlns:r=')) {
    body = body.replace(
      '<w:document ',
      '<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    );
  }
  if (!/<w:sectPr[\s\S]*?<\/w:sectPr>/.test(body))
    throw new OfficeError('packageInvalid', 'Word document is missing page setup.');
  if (cover) {
    const title = body.match(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/)?.[1] ?? '';
    const coverBody = cover.replace(
      /<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/,
      `<w:t xml:space="preserve">${title}</w:t>`
    );
    body = body.replace(
      /<w:body[^>]*>[\s\S]*<\/w:body>/,
      `<w:body>${coverBody}${section}</w:body>`
    );
  } else body = body.replace(/<w:sectPr[\s\S]*?<\/w:sectPr>/, section);
  const types = decoder.decode(base.part('[Content_Types].xml'));
  const typeByPart: Record<string, string> = {
    'word/header1.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
    'word/header2.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
    'word/header3.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
    'word/footer1.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml',
    'word/footer2.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml',
    'word/footer3.xml': 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml',
    'word/settings.xml':
      'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml',
    'word/numbering.xml':
      'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
    [DOCX_THEME_PART]: 'application/vnd.openxmlformats-officedocument.theme+xml'
  };
  const copied = [...DOCX_THEME_CHROME, DOCX_THEME_SETTINGS, DOCX_THEME_NUMBERING, DOCX_THEME_PART];
  const overrides = copied
    .filter((part) => theme.has(part) && !types.includes(`/${part}`))
    .map((part) => `<Override PartName="/${part}" ContentType="${typeByPart[part]}"/>`)
    .join('');
  const rels = decoder.decode(base.part('word/_rels/document.xml.rels'));
  const relationships = [
    ['rIdThemeHeader', `${WORD_REL}/header`, 'header1.xml'],
    ['rIdThemeHeaderFirst', `${WORD_REL}/header`, 'header2.xml'],
    ['rIdThemeHeaderEven', `${WORD_REL}/header`, 'header3.xml'],
    ['rIdThemeFooter', `${WORD_REL}/footer`, 'footer1.xml'],
    ['rIdThemeFooterEven', `${WORD_REL}/footer`, 'footer3.xml'],
    ['rIdThemeFooterFirst', `${WORD_REL}/footer`, 'footer2.xml'],
    ['rIdThemeSettings', `${WORD_REL}/settings`, 'settings.xml'],
    ['rIdThemeNumbering', `${WORD_REL}/numbering`, 'numbering.xml'],
    ['rIdTheme', `${WORD_REL}/theme`, 'theme/theme1.xml']
  ]
    .filter(([id, , target]) => theme.has(`word/${target}`) && !rels.includes(`Id="${id}"`))
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`)
    .join('');
  const replacements: Record<string, Uint8Array> = {
    'word/styles.xml': theme.part('word/styles.xml'),
    'word/document.xml': encoder.encode(body),
    '[Content_Types].xml': encoder.encode(types.replace('</Types>', `${overrides}</Types>`)),
    'word/_rels/document.xml.rels': encoder.encode(
      rels.replace('</Relationships>', `${relationships}</Relationships>`)
    )
  };
  for (const part of copied) {
    if (theme.has(part)) replacements[part] = theme.part(part);
  }
  return base.replaceParts(replacements);
}

function packDocx(title: string, template: string): Uint8Array {
  const encoder = new TextEncoder();
  const paragraphs = starterParagraphs(title, template)
    .map(([style, text], index) => paragraphXml(text, style, index + 1))
    .join('');
  const document =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="${WORD}" xmlns:w14="${WORD14}"><w:body>${paragraphs}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800"/></w:sectPr>' +
    '</w:body></w:document>';
  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '</Types>';
  const rootRelations =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="${PACKAGE_REL}">` +
    `<Relationship Id="rId1" Type="${WORD_REL}/officeDocument" Target="word/document.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '</Relationships>';
  const documentRelations =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="${PACKAGE_REL}">` +
    `<Relationship Id="rIdOfficeStyles1" Type="${WORD_REL}/styles" Target="styles.xml"/>` +
    '</Relationships>';
  const core =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"' +
    ` xmlns:dc="${DC}"><dc:title>${escapeXmlText(title)}</dc:title></cp:coreProperties>`;
  return zipFromParts({
    '[Content_Types].xml': encoder.encode(contentTypes),
    '_rels/.rels': encoder.encode(rootRelations),
    'docProps/core.xml': encoder.encode(core),
    'word/document.xml': encoder.encode(document),
    'word/styles.xml': encoder.encode(
      template === '' ? editorialStyles(WORD, false) : starterStyles()
    ),
    'word/_rels/document.xml.rels': encoder.encode(documentRelations)
  });
}

function validWordText(text: string): boolean {
  for (const symbol of text) {
    const code = symbol.codePointAt(0)!;
    if (
      (code < 32 && code !== 9 && code !== 10) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      code === 0xfffe ||
      code === 0xffff
    )
      return false;
  }
  return true;
}

/** Phonetic (ruby) annotation text: non-empty printable scalars within a cap. */
function validRubyText(text: string): boolean {
  return text.length > 0 && [...text].length <= 256 && validWordText(text);
}

interface TextCommand {
  type: 'setTextBody' | 'replaceTextRange';
  blockId: string;
  text: string;
  start?: number;
  count?: number;
}

interface SegmentTextCommand {
  type: 'setTextSegment';
  blockId: string;
  segmentIndex: number;
  text: string;
}

interface BulkCommand {
  type: 'replaceAllText';
  find: string;
  replacement: string;
  expectedMatches: number;
  blockIds?: string[];
}

interface InsertParagraphCommand {
  type: 'insertParagraph';
  afterBlockId?: string;
  style?: string;
  text: string;
  /** Insert the paragraph as a horizontal line (a bottom border). */
  border?: 'horizontal';
  /** Wrap the inserted text in an internal `#bookmark` hyperlink. */
  link?: string;
  /** Left indent in characters; used by table-of-contents entries. */
  leftChars?: number;
}

/** Start a new text column at this point. Written as a dedicated paragraph
 * holding a single `<w:br w:type="column"/>`, so the surrounding text stays
 * editable: a column break inside a text run makes that whole paragraph
 * non-editable. It only shows once the section has more than one column. */
interface InsertColumnBreakCommand {
  type: 'insertColumnBreak';
  /** Insert after this paragraph; omit to append before the trailing sectPr. */
  afterBlockId?: string;
}

/** Add or remove an inline checkbox content control (待办事项) on a paragraph,
 *  or toggle its checked state. The checkbox is a `w:sdt` with an empty
 *  `sdtContent` and a `w14:checkbox` state, so the label text stays editable. */
interface SetTodoCommand {
  type: 'setTodo';
  blockId: string;
  /** true adds the checkbox (keeps an existing one), false removes it. */
  present: boolean;
  /** Checked state when present; defaults to false. Ignored when present is false. */
  checked?: boolean;
}

/** Insert a Word shape as its own object paragraph. The shape is a `wps:wsp`
 *  inside an inline `w:drawing`; it carries no text, so surrounding paragraphs
 *  keep their character offsets and stay editable. */
interface InsertShapeCommand {
  type: 'insertShape';
  /** Insert after this paragraph; omit to append before the trailing sectPr. */
  afterBlockId?: string;
  /** A DrawingML preset from the kernel's DRAWING_KINDS. */
  preset: string;
  widthPt: number;
  heightPt: number;
}

/** Insert a Word text box as its own object paragraph. The text lives in a
 *  nested `w:txbxContent` story that never enters the body's character offsets,
 *  so surrounding paragraphs keep their offsets and stay editable. */
interface InsertTextBoxCommand {
  type: 'insertTextBox';
  /** Insert after this paragraph; omit to append before the trailing sectPr. */
  afterBlockId?: string;
  widthPt: number;
  heightPt: number;
  /** The text box's single-paragraph text; 1–1024 characters. */
  text: string;
}

/** Build a static table of contents: bookmark every heading and insert one
 * paragraph of heading text per entry, each wrapped in a `#bookmark` hyperlink
 * so a click jumps to the heading. */
interface InsertTableOfContentsCommand {
  type: 'insertTableOfContents';
  /** Insert the generated entries after this paragraph; omit to append. */
  afterBlockId?: string;
  /** Insert the entries at the very start of the body, before any content. */
  position?: 'start';
  /** Deepest heading level (1–9) to list; omit for every level. */
  maxLevel?: number;
}

/** Rebuild the existing static table of contents from the current headings,
 *  keeping its position. Fails when the document has no TOC yet. */
interface UpdateTableOfContentsCommand {
  type: 'updateTableOfContents';
  /** Deepest heading level (1–9) to list; omit for every level. */
  maxLevel?: number;
}

interface SplitParagraphCommand {
  type: 'splitParagraph';
  blockId: string;
  start: number;
  count: number;
  expectedText: string;
  pageBreakBefore?: boolean;
  nextStyle?: string;
}

/** End the current section after `blockId`; the next paragraph starts a new one.
 * A section break is a paragraph-level property, so it can only fall between
 * paragraphs, never mid-paragraph like a page break. */
interface InsertSectionBreakCommand {
  type: 'insertSectionBreak';
  blockId: string;
  expectedText: string;
  breakType: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage';
}

type ParagraphRangeCommand = {
  ranges: { blockId: string; start: number; end: number; expectedText: string }[];
} & ({ type: 'deleteParagraphRange' } | { type: 'replaceParagraphRange'; text: string });

interface DeleteParagraphCommand {
  type: 'deleteParagraph';
  blockId: string;
}

type InsertTableCommand = {
  type: 'insertTable';
  afterBlockId?: string;
} & ({ rows: string[][] } | { rows: number; columns: number });

type WordInsertion = InsertParagraphCommand | InsertTableCommand;

/** Delete the whole Word table that contains `blockId` (a paragraph inside a
 *  table cell), including every row and cell. The body always keeps a
 *  paragraph, so the table's removal never leaves an empty body. */
interface DeleteTableCommand {
  type: 'deleteTable';
  blockId: string;
}

/** Insert a caption line under (or above) an anchor block. The number is a
 * static, document-order count of the same label so the reader sees "图 1"
 * immediately; Word itself would use a SEQ field, but this engine reads only
 * literal text, so a field would show nothing. */
interface InsertCaptionCommand {
  type: 'insertCaption';
  /** Insert after this block; omit to append before the trailing section. */
  afterBlockId?: string;
  /** Caption label such as 图 or 表; the count is per label. */
  label: string;
  /** Caption description after the number; may be empty. */
  text: string;
}

/** Bookmarks are invisible anchors: `start`/`count` address a native text range
 * and the bookmark spans exactly that range (or a caret point when count is 0). */
type SetBookmarkCommand = WordBookmarkCommand;

interface PageLayoutCommand {
  type: 'setPageLayout';
  pageLayout: {
    pageSize?: 'A4' | 'Letter';
    /** Explicit page width in points; requires heightPt and excludes pageSize. */
    widthPt?: number;
    /** Explicit page height in points; requires widthPt and excludes pageSize. */
    heightPt?: number;
    orientation?: 'portrait' | 'landscape';
    marginTopPt?: number;
    marginBottomPt?: number;
    marginLeftPt?: number;
    marginRightPt?: number;
    /** Distance from the page edge to the header in points (pgMar/@header). */
    headerDistancePt?: number;
    /** Distance from the page edge to the footer in points (pgMar/@footer). */
    footerDistancePt?: number;
    /** Binding allowance added to the inner margin in points; 0 clears it. */
    gutterPt?: number;
    /** Text columns across the section; 1 restores a single column. */
    columns?: number;
    /** Swap the left and right margins on facing pages (pgMar mirrorMargins). */
    mirrorMargins?: boolean;
    /** Use a different header and footer on the first page (titlePg). */
    differentFirstPage?: boolean;
    /** Line grid pitch in points (docGrid@linePitch); 0 removes the grid. */
    lineGridPt?: number;
    /** Space between text columns in points (w:cols/@w:space). */
    columnSpacePt?: number;
    /** PAGE field number format for the section. */
    pageNumberFormat?: 'decimal' | 'upperRoman' | 'lowerRoman' | 'upperLetter' | 'lowerLetter';
    /** First page number for the section (1–32767). */
    pageNumberStart?: number;
    /** Number every line of the section; false turns line numbering off. */
    lineNumbers?: boolean;
    /** Where line numbering restarts when lineNumbers is on. */
    lineNumberRestart?: 'newPage' | 'newSection' | 'continuous';
    /** Frame the whole page with a box border, or 'none' to remove it. */
    pageBorder?: 'box' | 'none';
    /** Vertical placement of the section's body text on the page. */
    pageVerticalAlign?: 'top' | 'center' | 'both' | 'bottom';
  };
}

type PageStoryCommand =
  | {
      type: 'insertPageNumber';
      /** Default header or footer story; both write a real PAGE field. */
      target: 'header' | 'footer';
    }
  | {
      type: 'removePageNumber';
      target: 'header' | 'footer';
    }
  | {
      /** Append one free-text paragraph to the default header/footer story. */
      type: 'insertHeaderFooter';
      target: 'header' | 'footer';
      text: string;
    }
  | {
      /** Insert an automatic PAGE field at a caret in a body paragraph. */
      type: 'insertPageField';
      blockId: string;
      /** Caret offset in Unicode scalars; omit for the paragraph end. */
      at?: number;
      /** Full paragraph text; checked before any change. */
      expectedText: string;
    };

/** Insert a footnote or endnote reference at a character offset of a body
 *  paragraph and store its text in the matching OOXML note part. */
interface InsertNoteCommand {
  type: 'insertFootnote' | 'insertEndnote';
  blockId: string;
  /** Scalar offset in the paragraph text where the reference sits; default end. */
  at?: number;
  text: string;
}

interface RunStyleFields {
  clearFormatting?: true;
  fontLatin?: string;
  fontEa?: string;
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean | UnderlineStyle;
  /** Underline colour as #RRGGBB; 'none' restores the automatic (text) colour. */
  underlineColor?: string;
  textColor?: string;
  strike?: boolean;
  /** Double strikethrough (`w:dstrike`); mutually exclusive with strike. */
  doubleStrike?: boolean;
  highlight?: string;
  verticalAlign?: 'baseline' | 'superscript' | 'subscript';
  /** Expanded (positive) or condensed (negative) character spacing in points. */
  charSpacingPt?: number;
  characterScale?: number;
  /** Character background fill as #RRGGBB; 'none' clears it. */
  shading?: string;
  /** A single-line box around the run; false clears it. */
  characterBorder?: boolean;
  /** 着重号 emphasis mark; false removes it. */
  emphasisMark?: boolean;
  /** Word character effects: outline (空心), shadow (阴影), emboss (阳文),
   *  imprint (阴文). */
  outline?: boolean;
  shadow?: boolean;
  emboss?: boolean;
  imprint?: boolean;
  /** Raised (positive) or lowered (negative) baseline offset in points; 0 clears it. */
  positionPt?: number;
  /** Hidden text (w:vanish), not shown in the document view. */
  hidden?: boolean;
  /** Kerning threshold in points: apply pair kerning to runs at or above this
   *  font size. 0 disables it. */
  kerningPt?: number;
  /** Skip proofing (spell/grammar check) for this run (noProof). */
  noProof?: boolean;
  /** Lay out this run right-to-left (rtl), for Arabic/Hebrew characters. */
  rtl?: boolean;
  /** Hide this run when the document is viewed on the web (webHidden). */
  webHidden?: boolean;
  /** Display all letters as capitals without changing the underlying text (caps). */
  caps?: boolean;
  /** Display lowercase letters as small capitals without changing the text (smallCaps). */
  smallCaps?: boolean;
  /** Hide this run in specialized views without removing the text (specVanish). */
  specVanish?: boolean;
  /** Treat this run as complex-script text so complex-script fonts/weights apply (cs). */
  complexScript?: boolean;
}

interface ParagraphStyleCommand extends RunStyleFields {
  type: 'setParagraphStyle';
  blockId: string;
  style?: string;
  align?: 'left' | 'center' | 'right' | 'justify' | 'distribute';
  lineSpacingPercent?: number;
  /** Fixed line spacing in points; combined with lineSpacingRule. Overrides lineSpacingPercent. */
  lineSpacingPt?: number;
  /** exact = fixed height, atLeast = minimum height. Requires lineSpacingPt. */
  lineSpacingRule?: 'exact' | 'atLeast';
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  firstLineChars?: number;
  /** Space before/after the paragraph measured in lines (beforeLines/afterLines);
   *  each in hundredths of a line is stored, exposed here in whole lines. */
  spaceBeforeLines?: number;
  spaceAfterLines?: number;
  /** Left indent in characters; 0 clears it. */
  leftChars?: number;
  /** Pagination: keep with the next paragraph, keep lines together, and orphan
   *  control (widowControl). */
  keepNext?: boolean;
  keepLines?: boolean;
  widowControl?: boolean;
  /** Start this paragraph on a new page (pageBreakBefore). */
  pageBreakBefore?: boolean;
  /** Suppress spacing between paragraphs of the same style. */
  contextualSpacing?: boolean;
  /** Align the paragraph to the document grid. */
  snapToGrid?: boolean;
  /** Auto-adjust spacing between East Asian and Latin text (autoSpaceDE) and
   *  between East Asian text and numbers (autoSpaceDN). */
  autoSpaceDE?: boolean;
  autoSpaceDN?: boolean;
  /** Hanging indent in characters: the first line is pulled left of the body
   *  by this many characters; 0 clears it. */
  hangingChars?: number;
  /** Right indent in characters; 0 clears it. */
  rightChars?: number;
  /** Paragraph border: 'horizontal' draws a bottom rule, 'box' frames all four
   *  edges, 'none' clears it. */
  border?: 'horizontal' | 'box' | 'none';
  /** Paragraph border colour as #RRGGBB; applies when border draws a rule. */
  borderColor?: string;
  /** Allow CJK punctuation to hang past the right margin (overflowPunct) and
   *  allow Latin words to break mid-word when no better line break exists
   *  (wordWrap). */
  overflowPunct?: boolean;
  wordWrap?: boolean;
  /** Lay out the paragraph right-to-left (bidi), as for Arabic or Hebrew text. */
  rightToLeft?: boolean;
  /** Suppress automatic hyphenation for this paragraph (suppressAutoHyphens). */
  suppressAutoHyphens?: boolean;
  /** Exclude this paragraph from document line numbering (suppressLineNumbers). */
  suppressLineNumbers?: boolean;
  /** Use East Asian line-breaking rules (kinsoku) for this paragraph. */
  kinsoku?: boolean;
  /** Allow leading punctuation to hang into the top line (topLinePunct). */
  topLinePunct?: boolean;
  /** Auto-adjust the right indent to fit the page grid (adjustRightInd). */
  adjustRightInd?: boolean;
  /** Vertical alignment of characters within a line (textAlignment). */
  textAlignment?: 'auto' | 'top' | 'center' | 'baseline' | 'bottom';
  /** Outline level (outlineLvl) 0–9; 9 means body text and clears the heading. */
  outlineLevel?: number;
  /** Paragraph background fill as #RRGGBB; 'none' clears it. */
  paragraphShading?: string;
  /** Mirror left/right indents for facing pages (mirrorIndents). */
  mirrorIndents?: boolean;
  /** Paragraph tab stops in points; replaces the paragraph's existing stops. An
   *  empty array clears them. */
  tabStops?: Array<{
    posPt: number;
    align: 'left' | 'right' | 'center' | 'decimal' | 'bar';
    leader?: 'dot' | 'hyphen' | 'underscore';
  }>;
}

interface RunStyleCommand extends RunStyleFields {
  type: 'setRunStyle';
  blockId: string;
  start?: number;
  count?: number;
  expectedText?: string;
}

/** Apply or remove a phonetic guide (ruby) over a paragraph text range. The
 *  range must fall inside a single run; `rubyText: null` unwraps the guide. */
interface SetRubyCommand {
  type: 'setRuby';
  blockId: string;
  start: number;
  count: number;
  expectedText?: string;
  rubyText: string | null;
}

/** List markers the reader can resolve; mirrors SUPPORTED_FORMATS in
 *  docx-numbering.ts so a written list always renders a label. */
type WordListFormat =
  | 'bullet'
  | 'decimal'
  | 'decimalZero'
  | 'lowerLetter'
  | 'upperLetter'
  | 'lowerRoman'
  | 'upperRoman'
  | 'chineseCounting'
  | 'chineseCountingThousand';

const WORD_LIST_FORMATS: readonly WordListFormat[] = [
  'bullet',
  'decimal',
  'decimalZero',
  'lowerLetter',
  'upperLetter',
  'lowerRoman',
  'upperRoman',
  'chineseCounting',
  'chineseCountingThousand'
];

/** Apply (or remove) a bullet/number list on a paragraph. `format: 'none'`
 *  removes the direct numbering so the paragraph falls back to its style. */
interface SetParagraphListCommand {
  type: 'setParagraphList';
  blockId: string;
  format: WordListFormat | 'none';
  /** List depth 0–8; defaults to 0. */
  level?: number;
  /** Start a fresh numbering sequence at 1 instead of continuing the previous
   *  list of the same format. Ignored for `format: 'none'`. */
  restart?: boolean;
}

/** Style the Word table cell that contains `blockId`. Both fields are
 *  optional; `background: 'none'` and `verticalAlign: 'top'`'s absence restore
 *  the cell's default. The block must be a paragraph directly inside a cell. */
interface SetTableCellStyleCommand {
  type: 'setTableCellStyle';
  blockId: string;
  /** Cell fill as #RRGGBB, or 'none' to clear the shading. */
  background?: string;
  /** Vertical anchor of the cell's text. */
  verticalAlign?: 'top' | 'center' | 'bottom';
  /** Hide the cell's end-of-cell mark (hideMark), e.g. for a merged banner row. */
  hideMark?: boolean;
  /** Shrink the cell text to fit its column width (tcFitText). */
  fitText?: boolean;
  /** Preferred cell width in points, written as tcPr/tcW (dxa). */
  widthPt?: number;
  /** True keeps the cell's text on one line, letting the column widen (tcPr noWrap). */
  noWrap?: boolean;
  /** Cell text inset in points, applied to all four edges (tcMar). */
  cellMarginPt?: number;
  /** Text flow direction inside the cell: horizontal, rotated clockwise
   *  (top-to-bottom), or rotated counter-clockwise (bottom-to-top). */
  textDirection?: 'lrTb' | 'tbRl' | 'btLr';
  /** Cell border: 'box' frames all four edges, 'none' clears them. */
  border?: 'box' | 'none';
  /** Horizontal alignment of the cell's text (tcPr@jc). */
  horizontalAlign?: 'left' | 'center' | 'right';
}

interface SetTableShadingCommand {
  type: 'setTableShading';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** Table fill as #RRGGBB, or 'none' to clear it. */
  background: string;
}

interface SetTableAutofitCommand {
  type: 'setTableAutofit';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** True lets Word size columns to their content; false fixes the grid. */
  autofit: boolean;
}

interface SetTableLayoutCommand {
  type: 'setTableLayout';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** Table alignment within the page margin (w:tblPr/w:jc). */
  align?: 'left' | 'center' | 'right';
  /** Table indent from the left margin in points; 0 clears it. */
  indentPt?: number;
}

interface SetTableColumnWidthCommand {
  type: 'setTableColumnWidth';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** Zero-based grid column whose width changes. */
  column: number;
  /** New column width in points (w:tblGrid/w:gridCol@w:w); positive. */
  widthPt: number;
}

interface SetTableRowStyleCommand {
  type: 'setTableRowStyle';
  blockId: string;
  /** Repeat this row as a header at the top of every page the table spans. */
  repeatHeader?: boolean;
  /** Keep the whole row on one page instead of letting it break. */
  cantSplit?: boolean;
  /** Fixed row height in points (w:trHeight); 0 clears it so the row sizes to its text. */
  rowHeightPt?: number;
  /** How the row height behaves: atLeast (grow to fit) or exact (clip to height). */
  heightRule?: 'auto' | 'atLeast' | 'exact';
}

/** Row/column structure edits on a regular (unmerged) Word table. `blockId` is
 *  any paragraph directly inside the table; merged or irregular grids are
 *  refused rather than corrupted. */
interface InsertTableRowCommand {
  type: 'insertTableRow';
  blockId: string;
  /** Insert the new row before this zero-based row; omit to append at the end. */
  atRow?: number;
}

interface DeleteTableRowCommand {
  type: 'deleteTableRow';
  blockId: string;
  /** Zero-based row to remove; a table always keeps at least one row. */
  row: number;
}

interface InsertTableColumnCommand {
  type: 'insertTableColumn';
  blockId: string;
  /** Insert the new column before this zero-based column; omit to append. */
  atColumn?: number;
}

interface DeleteTableColumnCommand {
  type: 'deleteTableColumn';
  blockId: string;
  /** Zero-based column to remove; a table always keeps at least one column. */
  column: number;
}

/** Split a table before the row that contains blockId, producing two sibling
 *  tables that keep the same grid and table properties. The blockId paragraph
 *  starts the second table; it must not already be the first row. */
interface SplitTableCommand {
  type: 'splitTable';
  /** Any paragraph inside the row where the second table starts. */
  blockId: string;
}

/** Apply a table style declared in styles.xml to the table that contains
 *  blockId, or clear it. The style id must name a table style in this file. */
interface SetTableStyleCommand {
  type: 'setTableStyle';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** A declared table style id, or '' to remove the table style (direct
   *  formatting such as borders and fills stays). */
  styleId: string;
}

/** Frame the Word table that owns `blockId`. `box` draws all six edges
 *  (outer + insideH/insideV), `outer` frames only the perimeter, `none`
 *  clears the direct borders so the table falls back to its style. A `color`
 *  recolours the edges it writes. */
interface SetTableBordersCommand {
  type: 'setTableBorders';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  border: 'box' | 'outer' | 'none';
  /** Edge colour as #RRGGBB; defaults to automatic (theme) colour. */
  color?: string;
}

/** Set the preferred width of the Word table that owns `blockId`. Exactly one
 *  of widthPt (fixed twips), percent (percent of the text column) or mode
 *  ('auto' sizes to content, 'full' spans the text column) is supplied. */
interface SetTableWidthCommand {
  type: 'setTableWidth';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** Fixed table width in points (w:tblW@type=dxa). */
  widthPt?: number;
  /** Percent of the text column, 1–100 (w:tblW@type=pct). */
  percent?: number;
  /** auto sizes to content; full spans the text column (w:tblW@type=pct w=5000). */
  mode?: 'auto' | 'full';
}

/** Set the default inner margin of every cell in the Word table that owns
 *  `blockId` (tblPr/tblCellMar). Supplied edges override the table default;
 *  omitted edges stay as they are. A cell-level tcMar still wins per cell. */
interface SetTableDefaultCellMarginCommand {
  type: 'setTableDefaultCellMargin';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
  /** Edge insets in points, 0–288; 0 clears that edge's direct margin. */
  topPt?: number;
  leftPt?: number;
  bottomPt?: number;
  rightPt?: number;
}

/** Set the whole document's page background fill (`w:background`). */
interface SetDocumentBackgroundCommand {
  type: 'setDocumentBackground';
  /** Background fill as #RRGGBB, or 'none' to remove the background. */
  color: string;
}

/** Convert a body-level Word table to plain paragraphs. Each row becomes one
 *  paragraph (cells joined by separator), or, with separator 'paragraph', each
 *  cell becomes its own paragraph. Merged cells, nested tables and embedded
 *  objects are refused so no structure is lost silently. */
interface ConvertTableToTextCommand {
  type: 'convertTableToText';
  /** Any paragraph inside the table to convert. */
  blockId: string;
  /** Field separator between cells in a row; 'paragraph' puts each cell on its
   *  own paragraph. Defaults to 'tab'. */
  separator?: 'tab' | 'comma' | 'paragraph';
}

/** Distribute a Word table's columns to equal widths. The command rewrites
 *  tblGrid/gridCol@w and each cell's tcW so every column gets the same share of
 *  the table's current total width. */
interface DistributeTableColumnsCommand {
  type: 'distributeTableColumns';
  /** Any paragraph inside the table; the command edits the owning table. */
  blockId: string;
}

type WordCommand =
  | WordLinkCommand
  | WordImageCommand
  | TextCommand
  | SegmentTextCommand
  | BulkCommand
  | InsertParagraphCommand
  | InsertColumnBreakCommand
  | SetTableCellStyleCommand
  | SetTableShadingCommand
  | SetTableAutofitCommand
  | SetTableLayoutCommand
  | SetTableColumnWidthCommand
  | SetTableRowStyleCommand
  | InsertTableRowCommand
  | DeleteTableRowCommand
  | InsertTableColumnCommand
  | DeleteTableColumnCommand
  | SplitTableCommand
  | SetTableStyleCommand
  | SetTableBordersCommand
  | SetTableWidthCommand
  | SetTableDefaultCellMarginCommand
  | SetTodoCommand
  | SetDocumentBackgroundCommand
  | ConvertTableToTextCommand
  | DistributeTableColumnsCommand
  | InsertShapeCommand
  | InsertTextBoxCommand
  | InsertTableOfContentsCommand
  | UpdateTableOfContentsCommand
  | SplitParagraphCommand
  | InsertSectionBreakCommand
  | DeleteParagraphCommand
  | ParagraphRangeCommand
  | InsertTableCommand
  | DeleteTableCommand
  | SetParagraphListCommand
  | InsertCaptionCommand
  | SetBookmarkCommand
  | PageLayoutCommand
  | PageStoryCommand
  | InsertNoteCommand
  | ParagraphStyleCommand
  | RunStyleCommand
  | SetRubyCommand;

function validParagraphId(value: unknown): value is string {
  return typeof value === 'string' && /^p[1-9]\d{0,9}$/.test(value);
}

/** Tab stops: a bounded array (0–64) of stops with a non-negative position in
 *  points, a known alignment and an optional known leader. */
function validTabStops(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > 64) return false;
  return value.every((stop) => {
    if (typeof stop !== 'object' || stop === null || Array.isArray(stop)) return false;
    const item = stop as Record<string, unknown>;
    return (
      typeof item['posPt'] === 'number' &&
      Number.isFinite(item['posPt']) &&
      item['posPt'] >= 0 &&
      item['posPt'] <= 22 * 72 &&
      ['left', 'right', 'center', 'decimal', 'bar'].includes(item['align'] as string) &&
      (item['leader'] === undefined ||
        ['dot', 'hyphen', 'underscore'].includes(item['leader'] as string)) &&
      Object.keys(item).every((key) => ['posPt', 'align', 'leader'].includes(key))
    );
  });
}

/** Deepest table-of-contents level; 1 is the top heading, 9 the deepest. */
function validTocLevel(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 9;
}

const HIGHLIGHT_COLORS = [
  'none',
  'black',
  'blue',
  'cyan',
  'green',
  'magenta',
  'red',
  'yellow',
  'white',
  'darkBlue',
  'darkCyan',
  'darkGreen',
  'darkMagenta',
  'darkRed',
  'darkYellow',
  'darkGray',
  'lightGray'
];

/** Character shading accepts one fill color or `none` to remove the fill. */
const SHADING_VALUES = /^(#[0-9a-fA-F]{6}|none)$/;

/** Text color accepts one color or `none` to restore the inherited color. */
const TEXT_COLOR_VALUES = /^(#[0-9a-fA-F]{6}|none)$/;

/** The `w:u w:val` line styles Word writes. `false` means no underline and
 *  `true` is the legacy alias for single, so `none` is not listed here. */
const UNDERLINE_STYLES = [
  'single',
  'double',
  'thick',
  'dotted',
  'dashed',
  'dotDash',
  'dotDotDash',
  'wave'
] as const;
type UnderlineStyle = (typeof UNDERLINE_STYLES)[number];
/** Convert a run underline value to its `w:u w:val` attribute. */
function underlineXmlValue(value: boolean | UnderlineStyle): string {
  return value === false ? 'none' : value === true ? 'single' : value;
}

const RUN_STYLE_FIELDS = [
  'fontLatin',
  'fontEa',
  'fontSizePt',
  'bold',
  'italic',
  'underline',
  'strike',
  'doubleStrike',
  'highlight',
  'verticalAlign',
  'textColor',
  'charSpacingPt',
  'characterScale',
  'shading',
  'underlineColor',
  'characterBorder',
  'emphasisMark',
  'outline',
  'shadow',
  'emboss',
  'imprint',
  'positionPt',
  'hidden',
  'kerningPt',
  'noProof',
  'rtl',
  'webHidden',
  'caps',
  'smallCaps',
  'specVanish',
  'complexScript'
] as const;

const RUN_STYLE_GUIDANCE =
  'DOCX setRunStyle accepts type, blockId and formatting fields directly. For an entire heading or paragraph OMIT start and count: {"type":"setRunStyle","blockId":"p2","fontSizePt":16,"bold":true} formats all characters including punctuation; do not manually count a whole paragraph. For a partial selection provide start, count and expectedText copied from that exact range. Offsets count Unicode scalars; images have zero text width. expectedText is checked before any change. Formatting fields: bold, italic, underline (true for single, false for none, or one of single/double/thick/dotted/dashed/dotDash/dotDotDash/wave), underlineColor (#RRGGBB, or none for the automatic colour), strike, doubleStrike (true for a double line-through, clears strike), highlight (OOXML named color or none), verticalAlign (baseline/superscript/subscript), textColor (#RRGGBB, or none to restore the inherited color), shading (#RRGGBB character background fill, or none to clear it), characterBorder (true boxes the run, false clears the box), emphasisMark (true underlines the run with 着重号, false removes it), outline/shadow/emboss/imprint (Word character effects: hollow, shadowed, raised, engraved), fontSizePt, fontLatin, fontEa, charSpacingPt, characterScale (1-600 percent), positionPt (raised positive / lowered negative baseline offset in points, 0 clears it), hidden (true marks the text as hidden/not displayed, false shows it), kerningPt (kerning threshold in points, 0 disables); or clearFormatting:true to restore inherited character formatting. Do not use match, segmentIndex, end, startCharacter, style or runIndex. To format text after a picture, add the length of text before it to the local text offset.';

const PARAGRAPH_STYLE_GUIDANCE =
  'DOCX setParagraphStyle puts fields directly on the command, never inside format/style objects: {"type":"setParagraphStyle","blockId":"p2","lineSpacingPercent":150,"spaceAfterPt":6}. lineSpacingPercent=150 means 1.5 lines; spacing is in points. style is an existing paragraph style name. border=horizontal adds a Word horizontal line (a bottom border), border=box frames all four edges, and border=none clears the bottom border. For whole-heading character formatting use setRunStyle without start/count.';

const RUBY_GUIDANCE =
  'DOCX setRuby applies a phonetic guide (ruby) over a text range: {"type":"setRuby","blockId":"p2","start":0,"count":2,"expectedText":"文字","rubyText":"wén zì"}. The range must fall inside one run of an editable paragraph; applying a guide makes that paragraph read-only. Use "rubyText":null to remove the guide and restore editing. Offsets count Unicode scalars.';

const COLUMN_BREAK_GUIDANCE =
  'DOCX insertColumnBreak adds a column break so following text starts in the next text column: {"type":"insertColumnBreak","afterBlockId":"p2"}. Omit afterBlockId to append before the trailing section. It only changes the layout when the section has more than one column (see setPageLayout columns). The break is a dedicated paragraph, so the text around it stays editable.';

const SECTION_BREAK_GUIDANCE =
  'DOCX insertSectionBreak ends the current section after blockId; the following paragraph starts the new section: {"type":"insertSectionBreak","blockId":"p2","expectedText":"full paragraph text","breakType":"continuous"}. A section break is a paragraph-level property, so it cannot fall mid-paragraph. breakType is nextPage (the default, starts on a new page), continuous (same page), evenPage or oddPage. expectedText is the full current paragraph text and is checked before any change. The paragraph must be a body paragraph (not inside a table, content control or text box) and must not already end a section. Page layout commands (setPageLayout, including columns) apply to the last section; use a section break to give an earlier part of the document its own layout.';

function validRunStyleFields(command: Record<string, unknown>): boolean {
  if (command['clearFormatting'] !== undefined)
    return (
      command['clearFormatting'] === true &&
      !RUN_STYLE_FIELDS.some((field) => command[field] !== undefined)
    );
  if (!RUN_STYLE_FIELDS.some((field) => command[field] !== undefined)) return false;
  for (const field of ['fontLatin', 'fontEa']) {
    const value = command[field];
    if (
      value !== undefined &&
      (typeof value !== 'string' || !/^[^"'<>\r\n\t]{1,64}$/u.test(value) || !validWordText(value))
    )
      return false;
  }
  for (const field of [
    'bold',
    'italic',
    'strike',
    'doubleStrike',
    'characterBorder',
    'emphasisMark',
    'outline',
    'shadow',
    'emboss',
    'imprint',
    'hidden',
    'noProof',
    'rtl',
    'webHidden',
    'caps',
    'smallCaps',
    'specVanish',
    'complexScript'
  ])
    if (command[field] !== undefined && typeof command[field] !== 'boolean') return false;
  const underline = command['underline'];
  if (
    underline !== undefined &&
    typeof underline !== 'boolean' &&
    !(typeof underline === 'string' && (UNDERLINE_STYLES as readonly string[]).includes(underline))
  )
    return false;
  const size = command['fontSizePt'];
  if (
    size !== undefined &&
    (typeof size !== 'number' ||
      !Number.isFinite(size) ||
      size < 1 ||
      size > 400 ||
      !Number.isInteger(size * 2))
  )
    return false;
  if (
    command['highlight'] !== undefined &&
    !HIGHLIGHT_COLORS.includes(command['highlight'] as string)
  )
    return false;
  const underlineColor = command['underlineColor'];
  if (
    underlineColor !== undefined &&
    !(typeof underlineColor === 'string' && TEXT_COLOR_VALUES.test(underlineColor))
  )
    return false;
  if (
    command['verticalAlign'] !== undefined &&
    !['baseline', 'superscript', 'subscript'].includes(command['verticalAlign'] as string)
  )
    return false;
  const color = command['textColor'];
  if (color !== undefined && !(typeof color === 'string' && TEXT_COLOR_VALUES.test(color)))
    return false;
  const shading = command['shading'];
  if (shading !== undefined && !(typeof shading === 'string' && SHADING_VALUES.test(shading)))
    return false;
  const charSpacing = command['charSpacingPt'];
  const validSpacing =
    charSpacing === undefined ||
    (typeof charSpacing === 'number' &&
      Number.isFinite(charSpacing) &&
      charSpacing >= -10 &&
      charSpacing <= 100);
  const scale = command['characterScale'];
  const position = command['positionPt'];
  const kerning = command['kerningPt'];
  return (
    validSpacing &&
    (scale === undefined ||
      (typeof scale === 'number' && Number.isInteger(scale) && scale >= 1 && scale <= 600)) &&
    (position === undefined ||
      (typeof position === 'number' && Number.isFinite(position) && Math.abs(position) <= 100)) &&
    (kerning === undefined ||
      (typeof kerning === 'number' && Number.isFinite(kerning) && kerning >= 0 && kerning <= 400))
  );
}

function textCommands(raw: unknown): WordCommand[] {
  assertOfficeControlBudget(raw);
  if (!Array.isArray(raw) || raw.length < 1)
    throw new OfficeError('operationInvalid', 'Word commands must be a bounded array.');
  const parsed: WordCommand[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new OfficeError('operationInvalid', 'Word command is invalid.');
    const command = item as Record<string, unknown>;
    if (command['type'] === 'replaceAllText') {
      const blockIds = command['blockIds'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'find', 'replacement', 'expectedMatches', 'blockIds'].includes(key)
        ) ||
        typeof command['find'] !== 'string' ||
        command['find'] === '' ||
        [...command['find']].length > 256 ||
        !validWordText(command['find']) ||
        typeof command['replacement'] !== 'string' ||
        !validWordText(command['replacement']) ||
        !Number.isSafeInteger(command['expectedMatches']) ||
        (command['expectedMatches'] as number) < 1 ||
        (blockIds !== undefined &&
          (!Array.isArray(blockIds) ||
            blockIds.some((id) => typeof id !== 'string' || !/^p[1-9]\d{0,9}$/.test(id)) ||
            new Set(blockIds).size !== blockIds.length))
      )
        throw new OfficeError('operationInvalid', 'Word bulk replacement has invalid fields.');
      parsed.push(command as unknown as BulkCommand);
      continue;
    }
    if (command['type'] === 'insertParagraph') {
      const border = command['border'];
      if (
        Object.keys(command).some(
          (key) =>
            !['type', 'afterBlockId', 'style', 'text', 'border', 'link', 'leftChars'].includes(key)
        ) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId'])) ||
        (command['style'] !== undefined &&
          (typeof command['style'] !== 'string' ||
            command['style'] === '' ||
            [...command['style']].length > 120 ||
            !validWordText(command['style']))) ||
        typeof command['text'] !== 'string' ||
        !validWordText(command['text']) ||
        (border !== undefined &&
          (border !== 'horizontal' ||
            typeof command['text'] !== 'string' ||
            command['text'].trim())) ||
        (command['link'] !== undefined &&
          (typeof command['link'] !== 'string' || !validWordLink(command['link']))) ||
        (command['leftChars'] !== undefined &&
          (typeof command['leftChars'] !== 'number' ||
            !Number.isInteger(command['leftChars']) ||
            command['leftChars'] < 0 ||
            command['leftChars'] > 16))
      )
        throw new OfficeError('operationInvalid', 'Word paragraph insertion is invalid.');
      parsed.push(command as unknown as InsertParagraphCommand);
      continue;
    }
    if (command['type'] === 'insertColumnBreak') {
      if (
        Object.keys(command).some((key) => !['type', 'afterBlockId'].includes(key)) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId']))
      )
        throw new OfficeError('operationInvalid', COLUMN_BREAK_GUIDANCE);
      parsed.push(command as unknown as InsertColumnBreakCommand);
      continue;
    }
    if (command['type'] === 'setTodo') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'present', 'checked'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        typeof command['present'] !== 'boolean' ||
        (command['checked'] !== undefined && typeof command['checked'] !== 'boolean')
      )
        throw new OfficeError(
          'operationInvalid',
          'Word todo command needs blockId and present (boolean), with optional checked (boolean).'
        );
      parsed.push(command as unknown as SetTodoCommand);
      continue;
    }
    if (command['type'] === 'setDocumentBackground') {
      const color = command['color'];
      if (
        Object.keys(command).some((key) => !['type', 'color'].includes(key)) ||
        typeof color !== 'string' ||
        !/^(#[0-9a-fA-F]{6}|none)$/.test(color)
      )
        throw new OfficeError(
          'operationInvalid',
          'Word document background needs color as #RRGGBB or none.'
        );
      parsed.push(command as unknown as SetDocumentBackgroundCommand);
      continue;
    }
    if (command['type'] === 'setTableCellStyle') {
      const background = command['background'];
      const verticalAlign = command['verticalAlign'];
      const hideMark = command['hideMark'];
      const fitText = command['fitText'];
      const widthPt = command['widthPt'];
      const noWrap = command['noWrap'];
      const cellMarginPt = command['cellMarginPt'];
      const textDirection = command['textDirection'];
      const border = command['border'];
      const horizontalAlign = command['horizontalAlign'];
      if (
        Object.keys(command).some(
          (key) =>
            ![
              'type',
              'blockId',
              'background',
              'verticalAlign',
              'hideMark',
              'fitText',
              'widthPt',
              'noWrap',
              'cellMarginPt',
              'textDirection',
              'border',
              'horizontalAlign'
            ].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        (background !== undefined &&
          !(typeof background === 'string' && SHADING_VALUES.test(background))) ||
        (verticalAlign !== undefined &&
          !['top', 'center', 'bottom'].includes(verticalAlign as string)) ||
        (hideMark !== undefined && typeof hideMark !== 'boolean') ||
        (fitText !== undefined && typeof fitText !== 'boolean') ||
        (widthPt !== undefined &&
          (typeof widthPt !== 'number' ||
            !Number.isFinite(widthPt) ||
            widthPt < 1 ||
            widthPt > 1584)) ||
        (noWrap !== undefined && typeof noWrap !== 'boolean') ||
        (cellMarginPt !== undefined &&
          (typeof cellMarginPt !== 'number' ||
            !Number.isFinite(cellMarginPt) ||
            cellMarginPt < 0 ||
            cellMarginPt > 288)) ||
        (textDirection !== undefined &&
          !['lrTb', 'tbRl', 'btLr'].includes(textDirection as string)) ||
        (border !== undefined && !['box', 'none'].includes(border as string)) ||
        (horizontalAlign !== undefined &&
          !['left', 'center', 'right'].includes(horizontalAlign as string)) ||
        (background === undefined &&
          verticalAlign === undefined &&
          hideMark === undefined &&
          fitText === undefined &&
          widthPt === undefined &&
          noWrap === undefined &&
          cellMarginPt === undefined &&
          textDirection === undefined &&
          border === undefined &&
          horizontalAlign === undefined)
      )
        throw new OfficeError(
          'operationInvalid',
          'Word cell style needs blockId plus background (#RRGGBB or none), verticalAlign (top/center/bottom), hideMark, fitText, widthPt (1–1584 points), noWrap (boolean), cellMarginPt (0-288), textDirection (lrTb/tbRl/btLr), border (box/none) and/or horizontalAlign (left/center/right).'
        );
      parsed.push(command as unknown as SetTableCellStyleCommand);
      continue;
    }
    if (command['type'] === 'setTableShading') {
      const background = command['background'];
      if (
        Object.keys(command).some((key) => !['type', 'blockId', 'background'].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        !(typeof background === 'string' && SHADING_VALUES.test(background))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table shading needs blockId and a background (#RRGGBB or none).'
        );
      parsed.push(command as unknown as SetTableShadingCommand);
      continue;
    }
    if (command['type'] === 'setTableAutofit') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId', 'autofit'].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        typeof command['autofit'] !== 'boolean'
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table autofit needs blockId and a boolean autofit.'
        );
      parsed.push(command as unknown as SetTableAutofitCommand);
      continue;
    }
    if (command['type'] === 'setTableLayout') {
      const align = command['align'];
      const indentPt = command['indentPt'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'align', 'indentPt'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        (align !== undefined && !['left', 'center', 'right'].includes(align as string)) ||
        (indentPt !== undefined &&
          (typeof indentPt !== 'number' ||
            !Number.isFinite(indentPt) ||
            indentPt < 0 ||
            indentPt > 3168)) ||
        (align === undefined && indentPt === undefined)
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table layout needs blockId plus align (left/center/right) and/or indentPt (0-3168).'
        );
      parsed.push(command as unknown as SetTableLayoutCommand);
      continue;
    }
    if (command['type'] === 'setTableColumnWidth') {
      const column = command['column'];
      const width = command['widthPt'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'column', 'widthPt'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        typeof column !== 'number' ||
        !Number.isInteger(column) ||
        column < 0 ||
        column > 1000 ||
        typeof width !== 'number' ||
        !Number.isFinite(width) ||
        width < 1 ||
        width > 3168
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table column width needs blockId, column (0-1000) and widthPt (1-3168).'
        );
      parsed.push(command as unknown as SetTableColumnWidthCommand);
      continue;
    }
    if (command['type'] === 'setTableRowStyle') {
      const height = command['rowHeightPt'];
      const rule = command['heightRule'];
      if (
        Object.keys(command).some(
          (key) =>
            !['type', 'blockId', 'repeatHeader', 'cantSplit', 'rowHeightPt', 'heightRule'].includes(
              key
            )
        ) ||
        !validParagraphId(command['blockId']) ||
        (command['repeatHeader'] !== undefined && typeof command['repeatHeader'] !== 'boolean') ||
        (command['cantSplit'] !== undefined && typeof command['cantSplit'] !== 'boolean') ||
        (height !== undefined &&
          (typeof height !== 'number' ||
            !Number.isFinite(height) ||
            height < 0 ||
            height > 1584)) ||
        (rule !== undefined && !['auto', 'atLeast', 'exact'].includes(rule as string)) ||
        (command['repeatHeader'] === undefined &&
          command['cantSplit'] === undefined &&
          height === undefined &&
          rule === undefined) ||
        (rule !== undefined && height === undefined)
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table row style needs blockId plus repeatHeader/cantSplit (booleans) and/or rowHeightPt (0-1584, with an optional heightRule auto/atLeast/exact).'
        );
      parsed.push(command as unknown as SetTableRowStyleCommand);
      continue;
    }
    if (
      command['type'] === 'insertTableRow' ||
      command['type'] === 'deleteTableRow' ||
      command['type'] === 'insertTableColumn' ||
      command['type'] === 'deleteTableColumn'
    ) {
      const insert =
        command['type'] === 'insertTableRow' || command['type'] === 'insertTableColumn';
      const axis =
        command['type'] === 'insertTableRow' || command['type'] === 'deleteTableRow'
          ? 'row'
          : 'column';
      const allowedKeys = insert
        ? ['type', 'blockId', `at${axis === 'row' ? 'Row' : 'Column'}`]
        : ['type', 'blockId', axis];
      const indexKey = insert ? (axis === 'row' ? 'atRow' : 'atColumn') : axis;
      const index = command[indexKey];
      const validIndex =
        typeof index === 'number' && Number.isInteger(index) && index >= 0 && index <= 1000;
      if (
        Object.keys(command).some((key) => !allowedKeys.includes(key)) ||
        !validParagraphId(command['blockId']) ||
        (insert ? index !== undefined && !validIndex : !validIndex)
      )
        throw new OfficeError(
          'operationInvalid',
          `Word table ${axis} edit needs blockId plus ${
            insert ? `${indexKey} (0–1000, optional)` : `${axis} (0–1000)`
          }.`
        );
      parsed.push(command as unknown as WordCommand);
      continue;
    }

    if (command['type'] === 'splitTable') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId'].includes(key)) ||
        !validParagraphId(command['blockId'])
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table split needs blockId (a paragraph in the row that starts the second table).'
        );
      parsed.push(command as unknown as SplitTableCommand);
      continue;
    }

    if (command['type'] === 'setTableStyle') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId', 'styleId'].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        typeof command['styleId'] !== 'string' ||
        (command['styleId'] !== '' &&
          (!/^[^"'<>\r\n\t]{1,255}$/u.test(command['styleId']) ||
            !validWordText(command['styleId'])))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table style needs blockId and styleId (a declared table style id, or an empty string to clear it).'
        );
      parsed.push(command as unknown as SetTableStyleCommand);
      continue;
    }
    if (command['type'] === 'setTableBorders') {
      const color = command['color'];
      if (
        Object.keys(command).some((key) => !['type', 'blockId', 'border', 'color'].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        !['box', 'outer', 'none'].includes(command['border'] as string) ||
        (color !== undefined && (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color))) ||
        (command['border'] === 'none' && color !== undefined)
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table borders need blockId and border (box/outer/none), with an optional #RRGGBB color when border is box or outer.'
        );
      parsed.push(command as unknown as SetTableBordersCommand);
      continue;
    }
    if (command['type'] === 'setTableWidth') {
      const widthPt = command['widthPt'];
      const percent = command['percent'];
      const mode = command['mode'];
      const supplied =
        (widthPt !== undefined ? 1 : 0) +
        (percent !== undefined ? 1 : 0) +
        (mode !== undefined ? 1 : 0);
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'widthPt', 'percent', 'mode'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        supplied !== 1 ||
        (widthPt !== undefined &&
          (typeof widthPt !== 'number' ||
            !Number.isFinite(widthPt) ||
            widthPt < 1 ||
            widthPt > 3168)) ||
        (percent !== undefined &&
          (typeof percent !== 'number' ||
            !Number.isInteger(percent) ||
            percent < 1 ||
            percent > 100)) ||
        (mode !== undefined && !['auto', 'full'].includes(mode as string))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table width needs blockId and exactly one of widthPt (1-3168), percent (1-100) or mode (auto/full).'
        );
      parsed.push(command as unknown as SetTableWidthCommand);
      continue;
    }
    if (command['type'] === 'setTableDefaultCellMargin') {
      const edges = ['topPt', 'leftPt', 'bottomPt', 'rightPt'] as const;
      const supplied = edges.filter((edge) => command[edge] !== undefined);
      const validEdge = (edge: (typeof edges)[number]) => {
        const value = command[edge];
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 288;
      };
      if (
        Object.keys(command).some((key) => !['type', 'blockId', ...edges].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        supplied.length === 0 ||
        !supplied.every(validEdge)
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table default cell margin needs blockId plus at least one of topPt/leftPt/bottomPt/rightPt (0-288 points).'
        );
      parsed.push(command as unknown as SetTableDefaultCellMarginCommand);
      continue;
    }
    if (command['type'] === 'convertTableToText') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId', 'separator'].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        (command['separator'] !== undefined &&
          !['tab', 'comma', 'paragraph'].includes(command['separator'] as string))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table-to-text needs blockId and an optional separator (tab/comma/paragraph).'
        );
      parsed.push(command as unknown as ConvertTableToTextCommand);
      continue;
    }
    if (command['type'] === 'distributeTableColumns') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId'].includes(key)) ||
        !validParagraphId(command['blockId'])
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table column distribution needs blockId (a paragraph inside the table).'
        );
      parsed.push(command as unknown as DistributeTableColumnsCommand);
      continue;
    }
    if (command['type'] === 'insertShape') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'afterBlockId', 'preset', 'widthPt', 'heightPt'].includes(key)
        ) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId'])) ||
        typeof command['preset'] !== 'string' ||
        !(DRAWING_KINDS as readonly string[]).includes(command['preset']) ||
        typeof command['widthPt'] !== 'number' ||
        !Number.isFinite(command['widthPt']) ||
        command['widthPt'] < 1 ||
        command['widthPt'] > 1440 ||
        typeof command['heightPt'] !== 'number' ||
        !Number.isFinite(command['heightPt']) ||
        command['heightPt'] < 1 ||
        command['heightPt'] > 1440
      )
        throw new OfficeError(
          'operationInvalid',
          'Word shape command needs a DRAWING_KINDS preset and width/height 1–1440 points.'
        );
      parsed.push(command as unknown as InsertShapeCommand);
      continue;
    }
    if (command['type'] === 'insertTextBox') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'afterBlockId', 'widthPt', 'heightPt', 'text'].includes(key)
        ) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId'])) ||
        typeof command['widthPt'] !== 'number' ||
        !Number.isFinite(command['widthPt']) ||
        command['widthPt'] < 1 ||
        command['widthPt'] > 1440 ||
        typeof command['heightPt'] !== 'number' ||
        !Number.isFinite(command['heightPt']) ||
        command['heightPt'] < 1 ||
        command['heightPt'] > 1440 ||
        typeof command['text'] !== 'string' ||
        [...command['text']].length < 1 ||
        [...command['text']].length > 1024
      )
        throw new OfficeError(
          'operationInvalid',
          'Word text box command needs width/height 1–1440 points and text of 1–1024 characters.'
        );
      parsed.push(command as unknown as InsertTextBoxCommand);
      continue;
    }
    if (command['type'] === 'insertTableOfContents') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'afterBlockId', 'position', 'maxLevel'].includes(key)
        ) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId'])) ||
        (command['position'] !== undefined && command['position'] !== 'start')
      )
        throw new OfficeError('operationInvalid', 'Word table of contents command is invalid.');
      if (command['maxLevel'] !== undefined && !validTocLevel(command['maxLevel']))
        throw new OfficeError('operationInvalid', 'Word table of contents level is invalid.');
      parsed.push(command as unknown as InsertTableOfContentsCommand);
      continue;
    }
    if (command['type'] === 'updateTableOfContents') {
      if (Object.keys(command).some((key) => key !== 'type' && key !== 'maxLevel'))
        throw new OfficeError(
          'operationInvalid',
          'Word update table of contents only accepts maxLevel.'
        );
      if (command['maxLevel'] !== undefined && !validTocLevel(command['maxLevel']))
        throw new OfficeError('operationInvalid', 'Word table of contents level is invalid.');
      parsed.push(command as unknown as UpdateTableOfContentsCommand);
      continue;
    }
    if (command['type'] === 'deleteParagraphRange' || command['type'] === 'replaceParagraphRange') {
      const ranges = command['ranges'];
      if (
        Object.keys(command).some(
          (key) =>
            !(
              command['type'] === 'replaceParagraphRange'
                ? ['type', 'ranges', 'text']
                : ['type', 'ranges']
            ).includes(key)
        ) ||
        (command['type'] === 'replaceParagraphRange' &&
          (typeof command['text'] !== 'string' || !validWordText(command['text']))) ||
        !Array.isArray(ranges) ||
        ranges.length < 2 ||
        ranges.some(
          (range) =>
            !range ||
            typeof range !== 'object' ||
            Object.keys(range).some(
              (key) => !['blockId', 'start', 'end', 'expectedText'].includes(key)
            ) ||
            !validParagraphId(range.blockId) ||
            !Number.isInteger(range.start) ||
            range.start < 0 ||
            !Number.isInteger(range.end) ||
            range.end < range.start ||
            typeof range.expectedText !== 'string' ||
            !validWordText(range.expectedText)
        ) ||
        new Set(ranges.map((range) => range.blockId)).size !== ranges.length
      )
        throw new OfficeError('operationInvalid', 'Word paragraph selection is invalid.');
      parsed.push(command as unknown as ParagraphRangeCommand);
      continue;
    }
    if (command['type'] === 'deleteParagraph') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId'].includes(key)) ||
        !validParagraphId(command['blockId'])
      )
        throw new OfficeError('operationInvalid', 'Word paragraph deletion is invalid.');
      parsed.push(command as unknown as DeleteParagraphCommand);
      continue;
    }
    if (command['type'] === 'insertTable') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'afterBlockId', 'rows', 'columns'].includes(key)
        ) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId']))
      )
        throw new OfficeError('operationInvalid', 'Word table size or anchor is invalid.');
      const rows = command['rows'];
      const columns = command['columns'];
      if (Array.isArray(rows)) {
        if ('columns' in command)
          throw new OfficeError(
            'operationInvalid',
            'Omit columns when supplying Word table cells.'
          );
        validateWordTableRows(rows);
      } else {
        if (
          typeof rows !== 'number' ||
          !Number.isSafeInteger(rows) ||
          rows < 1 ||
          typeof columns !== 'number' ||
          !Number.isSafeInteger(columns) ||
          columns < 1
        )
          throw new OfficeError(
            'operationInvalid',
            'Word table needs string rows or positive integer rows and columns.'
          );
        assertDocumentResources(rows * columns * 256, 'Word 表格创建');
      }
      parsed.push(command as unknown as InsertTableCommand);
      continue;
    }
    if (command['type'] === 'deleteTable') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId'].includes(key)) ||
        !validParagraphId(command['blockId'])
      )
        throw new OfficeError(
          'operationInvalid',
          'Word table deletion needs blockId (a paragraph inside the table).'
        );
      parsed.push(command as unknown as DeleteTableCommand);
      continue;
    }
    if (command['type'] === 'insertCaption') {
      const label = command['label'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'afterBlockId', 'label', 'text'].includes(key)
        ) ||
        (command['afterBlockId'] !== undefined &&
          command['afterBlockId'] !== '' &&
          !validParagraphId(command['afterBlockId'])) ||
        typeof label !== 'string' ||
        label.trim() === '' ||
        [...label].length > 32 ||
        !validWordText(label) ||
        typeof command['text'] !== 'string' ||
        [...command['text']].length > 1024 ||
        !validWordText(command['text'])
      )
        throw new OfficeError('operationInvalid', 'Word caption command is invalid.');
      parsed.push(command as unknown as InsertCaptionCommand);
      continue;
    }
    if (command['type'] === 'splitParagraph') {
      if (
        Object.keys(command).some(
          (key) =>
            ![
              'type',
              'blockId',
              'start',
              'count',
              'expectedText',
              'pageBreakBefore',
              'nextStyle'
            ].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        !Number.isSafeInteger(command['start']) ||
        (command['start'] as number) < 0 ||
        !Number.isSafeInteger(command['count']) ||
        (command['count'] as number) < 0 ||
        typeof command['expectedText'] !== 'string' ||
        !validWordText(command['expectedText']) ||
        (command['pageBreakBefore'] !== undefined &&
          typeof command['pageBreakBefore'] !== 'boolean') ||
        (command['nextStyle'] !== undefined &&
          (typeof command['nextStyle'] !== 'string' ||
            !command['nextStyle'] ||
            [...command['nextStyle']].length > 120 ||
            !validWordText(command['nextStyle'])))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word splitParagraph requires blockId, start/count scalar range and the full expectedText; optional pageBreakBefore and nextStyle apply to the new paragraph.'
        );
      parsed.push(command as unknown as SplitParagraphCommand);
      continue;
    }
    if (command['type'] === 'insertSectionBreak') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'expectedText', 'breakType'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        typeof command['expectedText'] !== 'string' ||
        !validWordText(command['expectedText']) ||
        !['nextPage', 'continuous', 'evenPage', 'oddPage'].includes(command['breakType'] as string)
      )
        throw new OfficeError('operationInvalid', SECTION_BREAK_GUIDANCE);
      parsed.push(command as unknown as InsertSectionBreakCommand);
      continue;
    }
    if (command['type'] === 'setHyperlink') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'start', 'count', 'expectedText', 'url'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        !Number.isSafeInteger(command['start']) ||
        (command['start'] as number) < 0 ||
        !Number.isSafeInteger(command['count']) ||
        (command['count'] as number) < 1 ||
        typeof command['expectedText'] !== 'string' ||
        !validWordText(command['expectedText']) ||
        [...command['expectedText']].length !== command['count'] ||
        (command['url'] !== null && !validWordLink(command['url']))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word hyperlink requires an exact scalar range, expectedText and an http(s), mailto or bookmark URL; null removes the link.'
        );
      parsed.push(command as unknown as WordLinkCommand);
      continue;
    }
    if (command['type'] === 'setBookmark') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'start', 'count', 'expectedText', 'name'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        !Number.isSafeInteger(command['start']) ||
        (command['start'] as number) < 0 ||
        !Number.isSafeInteger(command['count']) ||
        (command['count'] as number) < 0 ||
        typeof command['expectedText'] !== 'string' ||
        !validWordText(command['expectedText']) ||
        [...command['expectedText']].length !== command['count'] ||
        !validWordBookmarkName(command['name'])
      )
        throw new OfficeError(
          'operationInvalid',
          'Word bookmark requires blockId, a scalar start/count range matching expectedText, and a valid bookmark name.'
        );
      parsed.push(command as unknown as SetBookmarkCommand);
      continue;
    }
    if (command['type'] === 'setPageLayout') {
      const layout = command['pageLayout'];
      if (
        Object.keys(command).some((key) => !['type', 'pageLayout'].includes(key)) ||
        typeof layout !== 'object' ||
        layout === null ||
        Array.isArray(layout)
      )
        throw new OfficeError('operationInvalid', 'Word page layout is invalid.');
      const fields = layout as Record<string, unknown>;
      if (
        Object.keys(fields).some(
          (key) =>
            ![
              'pageSize',
              'widthPt',
              'heightPt',
              'orientation',
              'marginTopPt',
              'marginBottomPt',
              'marginLeftPt',
              'marginRightPt',
              'headerDistancePt',
              'footerDistancePt',
              'gutterPt',
              'columns',
              'mirrorMargins',
              'differentFirstPage',
              'lineGridPt',
              'columnSpacePt',
              'pageNumberFormat',
              'pageNumberStart',
              'lineNumbers',
              'lineNumberRestart',
              'pageBorder',
              'pageVerticalAlign'
            ].includes(key)
        ) ||
        (fields['pageSize'] !== undefined &&
          fields['pageSize'] !== 'A4' &&
          fields['pageSize'] !== 'Letter') ||
        (fields['widthPt'] !== undefined) !== (fields['heightPt'] !== undefined) ||
        (fields['pageSize'] !== undefined &&
          (fields['widthPt'] !== undefined || fields['heightPt'] !== undefined)) ||
        ['widthPt', 'heightPt'].some(
          (key) =>
            fields[key] !== undefined &&
            (typeof fields[key] !== 'number' ||
              !Number.isFinite(fields[key]) ||
              // Word accepts pages between 0.1 and 22 inches.
              (fields[key] as number) < 7.2 ||
              (fields[key] as number) > 1584)
        ) ||
        (fields['orientation'] !== undefined &&
          fields['orientation'] !== 'portrait' &&
          fields['orientation'] !== 'landscape') ||
        [
          'marginTopPt',
          'marginBottomPt',
          'marginLeftPt',
          'marginRightPt',
          'headerDistancePt',
          'footerDistancePt'
        ].some(
          (key) =>
            fields[key] !== undefined &&
            (typeof fields[key] !== 'number' ||
              !Number.isFinite(fields[key]) ||
              (fields[key] as number) < 0 ||
              (fields[key] as number) > 288)
        ) ||
        (fields['columns'] !== undefined &&
          (typeof fields['columns'] !== 'number' ||
            !Number.isInteger(fields['columns']) ||
            (fields['columns'] as number) < 1 ||
            (fields['columns'] as number) > 9)) ||
        (fields['mirrorMargins'] !== undefined && typeof fields['mirrorMargins'] !== 'boolean') ||
        (fields['differentFirstPage'] !== undefined &&
          typeof fields['differentFirstPage'] !== 'boolean') ||
        (fields['lineGridPt'] !== undefined &&
          (typeof fields['lineGridPt'] !== 'number' ||
            !Number.isFinite(fields['lineGridPt']) ||
            (fields['lineGridPt'] as number) < 0 ||
            (fields['lineGridPt'] as number) > 1584)) ||
        (fields['columnSpacePt'] !== undefined &&
          (typeof fields['columnSpacePt'] !== 'number' ||
            !Number.isFinite(fields['columnSpacePt']) ||
            (fields['columnSpacePt'] as number) < 0 ||
            (fields['columnSpacePt'] as number) > 3168)) ||
        (fields['gutterPt'] !== undefined &&
          (typeof fields['gutterPt'] !== 'number' ||
            !Number.isFinite(fields['gutterPt']) ||
            (fields['gutterPt'] as number) < 0 ||
            (fields['gutterPt'] as number) > 288)) ||
        (fields['pageNumberFormat'] !== undefined &&
          !['decimal', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter'].includes(
            fields['pageNumberFormat'] as string
          )) ||
        (fields['pageNumberStart'] !== undefined &&
          (typeof fields['pageNumberStart'] !== 'number' ||
            !Number.isInteger(fields['pageNumberStart']) ||
            (fields['pageNumberStart'] as number) < 1 ||
            (fields['pageNumberStart'] as number) > 32767)) ||
        (fields['lineNumbers'] !== undefined && typeof fields['lineNumbers'] !== 'boolean') ||
        (fields['lineNumberRestart'] !== undefined &&
          !['newPage', 'newSection', 'continuous'].includes(
            fields['lineNumberRestart'] as string
          )) ||
        (fields['pageBorder'] !== undefined &&
          fields['pageBorder'] !== 'box' &&
          fields['pageBorder'] !== 'none') ||
        (fields['pageVerticalAlign'] !== undefined &&
          !['top', 'center', 'both', 'bottom'].includes(fields['pageVerticalAlign'] as string))
      )
        throw new OfficeError('operationInvalid', 'Word page layout values are invalid.');
      parsed.push(command as unknown as PageLayoutCommand);
      continue;
    }
    if (command['type'] === 'insertPageNumber' || command['type'] === 'removePageNumber') {
      if (
        Object.keys(command).some((key) => !['type', 'target'].includes(key)) ||
        (command['target'] !== 'footer' && command['target'] !== 'header')
      )
        throw new OfficeError(
          'operationInvalid',
          'Word page number requires target "header" or "footer".'
        );
      parsed.push(command as unknown as PageStoryCommand);
      continue;
    }
    if (command['type'] === 'insertHeaderFooter') {
      if (
        Object.keys(command).some((key) => !['type', 'target', 'text'].includes(key)) ||
        (command['target'] !== 'footer' && command['target'] !== 'header') ||
        typeof command['text'] !== 'string' ||
        command['text'].length < 1 ||
        command['text'].length > 1024
      )
        throw new OfficeError(
          'operationInvalid',
          'Word header/footer text requires target "header" or "footer" and 1-1024 characters.'
        );
      parsed.push(command as unknown as PageStoryCommand);
      continue;
    }
    if (command['type'] === 'insertPageField') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'at', 'expectedText'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        typeof command['expectedText'] !== 'string' ||
        (command['at'] !== undefined &&
          (typeof command['at'] !== 'number' ||
            !Number.isSafeInteger(command['at']) ||
            command['at'] < 0))
      )
        throw new OfficeError(
          'operationInvalid',
          'Word page field requires a paragraph blockId, its full expectedText and an optional non-negative caret offset.'
        );
      parsed.push(command as unknown as PageStoryCommand);
      continue;
    }
    if (command['type'] === 'insertFootnote' || command['type'] === 'insertEndnote') {
      if (
        Object.keys(command).some((key) => !['type', 'blockId', 'at', 'text'].includes(key)) ||
        !validParagraphId(command['blockId']) ||
        (command['at'] !== undefined &&
          (!Number.isSafeInteger(command['at']) || (command['at'] as number) < 0)) ||
        typeof command['text'] !== 'string' ||
        !validWordText(command['text']) ||
        [...command['text']].length < 1 ||
        [...command['text']].length > 1024
      )
        throw new OfficeError(
          'operationInvalid',
          'Word note requires blockId, an optional non-negative offset and 1-1024 characters of text.'
        );
      parsed.push(command as unknown as InsertNoteCommand);
      continue;
    }
    if (command['type'] === 'setParagraphStyle' || command['type'] === 'setRunStyle') {
      const paragraph = command['type'] === 'setParagraphStyle';
      const extra = paragraph
        ? [
            'style',
            'align',
            'lineSpacingPercent',
            'lineSpacingPt',
            'lineSpacingRule',
            'spaceBeforePt',
            'spaceAfterPt',
            'spaceBeforeLines',
            'spaceAfterLines',
            'firstLineChars',
            'leftChars',
            'rightChars',
            'keepNext',
            'keepLines',
            'widowControl',
            'pageBreakBefore',
            'contextualSpacing',
            'snapToGrid',
            'autoSpaceDE',
            'autoSpaceDN',
            'overflowPunct',
            'wordWrap',
            'rightToLeft',
            'suppressAutoHyphens',
            'suppressLineNumbers',
            'kinsoku',
            'topLinePunct',
            'adjustRightInd',
            'textAlignment',
            'outlineLevel',
            'paragraphShading',
            'hangingChars',
            'mirrorIndents',
            'border',
            'borderColor',
            'tabStops'
          ]
        : ['start', 'count', 'fontLatin', 'fontEa'];
      const allowed = paragraph
        ? [
            'type',
            'blockId',
            ...RUN_STYLE_FIELDS.filter((field) => !['fontLatin', 'fontEa'].includes(field)),
            ...extra
          ]
        : [
            'type',
            'blockId',
            ...RUN_STYLE_FIELDS,
            'start',
            'count',
            'expectedText',
            'clearFormatting'
          ];
      if (
        Object.keys(command).some((key) => !allowed.includes(key)) ||
        !validParagraphId(command['blockId'])
      )
        throw new OfficeError(
          'operationInvalid',
          paragraph ? PARAGRAPH_STYLE_GUIDANCE : RUN_STYLE_GUIDANCE
        );
      if (paragraph) {
        const style = command['style'];
        const align = command['align'];
        if (
          (style !== undefined &&
            (typeof style !== 'string' ||
              style === '' ||
              [...style].length > 120 ||
              !validWordText(style))) ||
          (align !== undefined &&
            !['left', 'center', 'right', 'justify', 'distribute'].includes(align as string)) ||
          (command['lineSpacingPercent'] !== undefined &&
            (typeof command['lineSpacingPercent'] !== 'number' ||
              !Number.isFinite(command['lineSpacingPercent']) ||
              command['lineSpacingPercent'] < 10 ||
              command['lineSpacingPercent'] > 1000)) ||
          (command['lineSpacingPt'] !== undefined &&
            (typeof command['lineSpacingPt'] !== 'number' ||
              !Number.isFinite(command['lineSpacingPt']) ||
              command['lineSpacingPt'] < 1 ||
              command['lineSpacingPt'] > 1000)) ||
          (command['lineSpacingRule'] !== undefined &&
            !['exact', 'atLeast'].includes(command['lineSpacingRule'] as string)) ||
          ['spaceBeforePt', 'spaceAfterPt'].some((field) => {
            const value = command[field];
            return (
              value !== undefined &&
              (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 500)
            );
          }) ||
          ['spaceBeforeLines', 'spaceAfterLines'].some((field) => {
            const value = command[field];
            return (
              value !== undefined &&
              (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 50)
            );
          }) ||
          (command['firstLineChars'] !== undefined &&
            (!Number.isInteger(command['firstLineChars']) ||
              (command['firstLineChars'] as number) < 0 ||
              (command['firstLineChars'] as number) > 10)) ||
          (command['leftChars'] !== undefined &&
            (typeof command['leftChars'] !== 'number' ||
              !Number.isFinite(command['leftChars']) ||
              (command['leftChars'] as number) < 0 ||
              (command['leftChars'] as number) > 20)) ||
          (command['rightChars'] !== undefined &&
            (typeof command['rightChars'] !== 'number' ||
              !Number.isFinite(command['rightChars']) ||
              (command['rightChars'] as number) < 0 ||
              (command['rightChars'] as number) > 20)) ||
          [
            'keepNext',
            'keepLines',
            'widowControl',
            'pageBreakBefore',
            'contextualSpacing',
            'snapToGrid',
            'autoSpaceDE',
            'autoSpaceDN'
          ].some((field) => command[field] !== undefined && typeof command[field] !== 'boolean') ||
          (command['hangingChars'] !== undefined &&
            (typeof command['hangingChars'] !== 'number' ||
              !Number.isFinite(command['hangingChars']) ||
              (command['hangingChars'] as number) < 0 ||
              (command['hangingChars'] as number) > 20)) ||
          (command['border'] !== undefined &&
            !['horizontal', 'box', 'none'].includes(command['border'] as string)) ||
          (command['borderColor'] !== undefined &&
            !(
              typeof command['borderColor'] === 'string' &&
              /^#[0-9a-fA-F]{6}$/.test(command['borderColor'])
            )) ||
          ['overflowPunct', 'wordWrap', 'rightToLeft'].some(
            (field) => command[field] !== undefined && typeof command[field] !== 'boolean'
          ) ||
          (command['suppressAutoHyphens'] !== undefined &&
            typeof command['suppressAutoHyphens'] !== 'boolean') ||
          (command['suppressLineNumbers'] !== undefined &&
            typeof command['suppressLineNumbers'] !== 'boolean') ||
          (command['kinsoku'] !== undefined && typeof command['kinsoku'] !== 'boolean') ||
          (command['topLinePunct'] !== undefined && typeof command['topLinePunct'] !== 'boolean') ||
          (command['adjustRightInd'] !== undefined &&
            typeof command['adjustRightInd'] !== 'boolean') ||
          (command['textAlignment'] !== undefined &&
            !['auto', 'top', 'center', 'baseline', 'bottom'].includes(
              command['textAlignment'] as string
            )) ||
          (command['outlineLevel'] !== undefined &&
            (!Number.isInteger(command['outlineLevel']) ||
              (command['outlineLevel'] as number) < 0 ||
              (command['outlineLevel'] as number) > 9)) ||
          (command['paragraphShading'] !== undefined &&
            (typeof command['paragraphShading'] !== 'string' ||
              !/^(#[0-9a-fA-F]{6}|none)$/.test(command['paragraphShading'] as string))) ||
          (command['mirrorIndents'] !== undefined &&
            typeof command['mirrorIndents'] !== 'boolean') ||
          (command['tabStops'] !== undefined && !validTabStops(command['tabStops'])) ||
          ![
            'style',
            'align',
            'lineSpacingPercent',
            'lineSpacingPt',
            'lineSpacingRule',
            'spaceBeforePt',
            'spaceAfterPt',
            'spaceBeforeLines',
            'spaceAfterLines',
            'firstLineChars',
            'leftChars',
            'rightChars',
            'keepNext',
            'keepLines',
            'widowControl',
            'pageBreakBefore',
            'contextualSpacing',
            'snapToGrid',
            'autoSpaceDE',
            'autoSpaceDN',
            'overflowPunct',
            'wordWrap',
            'rightToLeft',
            'suppressAutoHyphens',
            'suppressLineNumbers',
            'kinsoku',
            'topLinePunct',
            'adjustRightInd',
            'textAlignment',
            'outlineLevel',
            'paragraphShading',
            'hangingChars',
            'mirrorIndents',
            'border',
            'tabStops',
            'fontSizePt',
            'bold',
            'italic',
            'underline',
            'strike',
            'doubleStrike',
            'highlight',
            'verticalAlign',
            'textColor',
            'shading',
            'underlineColor',
            'characterBorder',
            'emphasisMark',
            'outline',
            'shadow',
            'emboss',
            'imprint',
            'positionPt',
            'hidden',
            'kerningPt',
            'noProof',
            'rtl',
            'webHidden',
            'caps',
            'smallCaps',
            'specVanish',
            'complexScript'
          ].some((field) => command[field] !== undefined)
        )
          throw new OfficeError('operationInvalid', 'Word paragraph formatting is invalid.');
        if (
          RUN_STYLE_FIELDS.some((field) => command[field] !== undefined) &&
          !validRunStyleFields(command)
        )
          throw new OfficeError('operationInvalid', RUN_STYLE_GUIDANCE);
        parsed.push(command as unknown as ParagraphStyleCommand);
      } else {
        if (!validRunStyleFields(command))
          throw new OfficeError('operationInvalid', RUN_STYLE_GUIDANCE);
        const hasStart = command['start'] !== undefined;
        const hasCount = command['count'] !== undefined;
        if (
          hasStart !== hasCount ||
          (command['expectedText'] !== undefined &&
            (!hasStart ||
              typeof command['expectedText'] !== 'string' ||
              !validWordText(command['expectedText']))) ||
          (hasStart &&
            (!Number.isInteger(command['start']) ||
              !Number.isInteger(command['count']) ||
              (command['start'] as number) < 0 ||
              (command['count'] as number) <= 0))
        )
          throw new OfficeError('operationInvalid', RUN_STYLE_GUIDANCE);
        parsed.push(command as unknown as RunStyleCommand);
      }
      continue;
    }
    if (command['type'] === 'setParagraphList') {
      const format = command['format'];
      const level = command['level'];
      const restart = command['restart'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'format', 'level', 'restart'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        typeof format !== 'string' ||
        !(format === 'none' || WORD_LIST_FORMATS.includes(format as WordListFormat)) ||
        (level !== undefined &&
          (!Number.isInteger(level) || (level as number) < 0 || (level as number) > 8)) ||
        (restart !== undefined && typeof restart !== 'boolean')
      )
        throw new OfficeError(
          'operationInvalid',
          'Word list command needs blockId and format (bullet, decimal, lowerLetter, chineseCounting, … or none), with optional level 0–8 and restart.'
        );
      parsed.push(command as unknown as SetParagraphListCommand);
      continue;
    }
    if (command['type'] === 'setRuby') {
      const rubyText = command['rubyText'];
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'start', 'count', 'expectedText', 'rubyText'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        !Number.isInteger(command['start']) ||
        !Number.isInteger(command['count']) ||
        (command['start'] as number) < 0 ||
        (command['count'] as number) <= 0 ||
        (command['expectedText'] !== undefined &&
          (typeof command['expectedText'] !== 'string' ||
            !validWordText(command['expectedText']))) ||
        (rubyText !== null && (typeof rubyText !== 'string' || !validRubyText(rubyText)))
      )
        throw new OfficeError('operationInvalid', RUBY_GUIDANCE);
      parsed.push(command as unknown as SetRubyCommand);
      continue;
    }
    const imageCommand = parseWordImageCommand(command);
    if (imageCommand) {
      parsed.push(imageCommand);
      continue;
    }
    if (command['type'] === 'setTextSegment') {
      if (
        Object.keys(command).some(
          (key) => !['type', 'blockId', 'segmentIndex', 'text'].includes(key)
        ) ||
        !validParagraphId(command['blockId']) ||
        !Number.isInteger(command['segmentIndex']) ||
        (command['segmentIndex'] as number) < 0 ||
        typeof command['text'] !== 'string' ||
        !validWordText(command['text'])
      )
        throw new OfficeError('operationInvalid', 'Word text segment command is invalid.');
      parsed.push(command as unknown as SegmentTextCommand);
      continue;
    }
    if (command['type'] !== 'setTextBody' && command['type'] !== 'replaceTextRange')
      throw new OfficeError('operationUnsupported', 'Word command is not implemented yet.');
    const allowed =
      command['type'] === 'setTextBody'
        ? ['type', 'blockId', 'text']
        : ['type', 'blockId', 'start', 'count', 'text'];
    if (
      Object.keys(command).some((key) => !allowed.includes(key)) ||
      typeof command['blockId'] !== 'string' ||
      !validParagraphId(command['blockId']) ||
      typeof command['text'] !== 'string' ||
      !validWordText(command['text'])
    )
      throw new OfficeError('operationInvalid', 'Word text command has invalid fields.');
    if (
      command['type'] === 'replaceTextRange' &&
      (!Number.isInteger(command['start']) ||
        !Number.isInteger(command['count']) ||
        (command['start'] as number) < 0 ||
        (command['count'] as number) < 0)
    )
      throw new OfficeError('operationInvalid', 'Word text range is invalid.');
    parsed.push(command as unknown as TextCommand);
  }
  return parsed;
}

export function rebaseWordCommands(base: Uint8Array, head: Uint8Array, raw: unknown[]) {
  const original = stableWordParagraphs(base);
  const current = stableWordParagraphs(head);
  const rebased: WordCommand[] = [];
  const rewritten = new Set<string>();
  for (const command of textCommands(raw)) {
    if (command.type === 'insertParagraph' || command.type === 'insertTable') {
      const anchor = command.afterBlockId;
      if (anchor && (!original.has(anchor) || !current.has(anchor))) return;
      rebased.push(command);
      continue;
    }
    if (
      command.type !== 'setTextBody' &&
      command.type !== 'replaceTextRange' &&
      command.type !== 'setRunStyle' &&
      command.type !== 'setParagraphStyle' &&
      command.type !== 'deleteParagraph'
    )
      return;
    const { blockId } = command;
    const before = original.get(blockId);
    const now = current.get(blockId);
    if (!before || !now) return;
    if (equalOfficeBytes(before.xml, now.xml)) {
      rebased.push(command);
      continue;
    }
    // Subsequent commands on an already rebased paragraph use the model's intermediate coordinates.
    if (
      !before.editable ||
      !now.editable ||
      rewritten.has(blockId) ||
      (command.type !== 'setTextBody' && command.type !== 'replaceTextRange')
    )
      return;
    rewritten.add(blockId);
    if (
      command.type === 'replaceTextRange' &&
      command.start! + command.count! > Array.from(before.text).length
    )
      return;
    const changes = rebaseWordEdits(
      before.text,
      command.type === 'setTextBody'
        ? command.text
        : { start: command.start!, count: command.count!, text: command.text },
      now.text
    );
    if (!changes || changes.length > 64) return;
    for (const change of changes.reverse())
      rebased.push({ type: 'replaceTextRange', blockId, ...change });
  }
  return rebased;
}

function bulkReplace(documentPart: Uint8Array, command: BulkCommand): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const selected = command.blockIds?.length ? new Set(command.blockIds) : undefined;
  if (selected) {
    const known = new Set(ids.values());
    for (const blockId of selected)
      if (!known.has(blockId))
        throw new OfficeError('targetMissing', `Word paragraph ${blockId} is missing.`);
  }
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  let matches = 0;
  for (const [paragraph, blockId] of ids) {
    if (selected && !selected.has(blockId)) continue;
    const source = wordText(paragraph);
    const boundaries = new Set<number>([0, source.length]);
    for (const segment of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(source))
      boundaries.add(segment.index);
    const editable = editableParagraph(paragraph);
    let cursor = 0;
    let updated = '';
    let changed = false;
    while (cursor < source.length) {
      const start = source.indexOf(command.find, cursor);
      if (start < 0) break;
      const end = start + command.find.length;
      if (
        !editable ||
        !boundaries.has(start) ||
        !boundaries.has(end) ||
        !rangeRegion(
          paragraphRegions(paragraph),
          [...source.slice(0, start)].length,
          [...command.find].length
        )
      )
        throw new OfficeError('unsupportedFeature', 'Word match is not safely editable.');
      matches += 1;

      updated += source.slice(cursor, start) + command.replacement;
      changed = true;
      cursor = end;
    }
    if (changed) {
      updated += source.slice(cursor);
      if (!validWordText(updated))
        throw new OfficeError(
          'operationInvalid',
          'Word 替换结果含有 XML 不支持的控制字符或无效 Unicode，文档未保存。'
        );
      for (const region of paragraphRegions(paragraph)) {
        const value = region.segments.map((segment) => segment.text).join('');
        patches.push(
          ...regionTextPatches(
            documentPart,
            region,
            value.replaceAll(command.find, command.replacement)
          )
        );
      }
    }
  }
  if (matches !== command.expectedMatches)
    throw new OfficeError('textPreconditionFailed', 'Word match count changed.', {
      expectedMatches: command.expectedMatches,
      actualMatches: matches
    });
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

function insertionOffset(part: Uint8Array, element: XmlElement): number {
  return part[element.openEnd - 2] === 47 ? element.openEnd - 2 : element.openEnd - 1;
}

function ensureParagraphIDs(documentPart: Uint8Array): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const namespace = root.attrs.find((item) => item.rawName === 'xmlns:w14');
  const wordNamespace = root.attrs.find((item) => item.rawName === 'xmlns:w');
  if (namespace && namespace.value !== WORD14)
    throw new OfficeError('packageInvalid', 'Word w14 prefix is bound to another namespace.');
  if (wordNamespace && wordNamespace.value !== WORD)
    throw new OfficeError('packageInvalid', 'Word w prefix is bound to another namespace.');
  if (!namespace || !wordNamespace) {
    const offset = insertionOffset(documentPart, root);
    patches.push({
      start: offset,
      end: offset,
      bytes: encode(
        `${wordNamespace ? '' : ` xmlns:w="${WORD}"`}${namespace ? '' : ` xmlns:w14="${WORD14}"`}`
      )
    });
  }
  for (const paragraph of ids.keys()) {
    const desired = Number(ids.get(paragraph)!.slice(1))
      .toString(16)
      .padStart(8, '0')
      .toUpperCase();
    const existing = paragraph.attrs.find(
      (item) => item.localName === 'paraId' && item.ns === WORD14
    );
    if (existing?.value.toUpperCase() === desired) continue;
    if (existing)
      patches.push({ start: existing.valueStart, end: existing.valueEnd, bytes: encode(desired) });
    else {
      const offset = insertionOffset(documentPart, paragraph);
      patches.push({ start: offset, end: offset, bytes: encode(` w14:paraId="${desired}"`) });
    }
  }
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

function paragraphIdAllocator(
  ids: Map<XmlElement, string> & { allocatedThrough?: number }
): () => number {
  const used = new Set<number>();
  let maximum = ids.allocatedThrough ?? 0;
  for (const id of ids.values()) {
    const number = Number(id.slice(1));
    used.add(number);
    maximum = Math.max(maximum, number);
  }
  let candidate = maximum + 1;
  return () => {
    if (candidate > 0xffffffff) candidate = 1;
    while (used.has(candidate)) candidate += 1;
    if (candidate > 0xffffffff)
      throw new OfficeError('operationInvalid', 'Word paragraph IDs are exhausted.');
    const allocated = candidate;
    used.add(allocated);
    candidate += 1;
    return allocated;
  };
}

function xmlName(prefix: string, local: string): string {
  return prefix ? `${prefix}:${local}` : local;
}

function insertedParagraph(
  text: string,
  style: string,
  id: number,
  prefix: string,
  border?: 'horizontal',
  link?: string,
  leftChars?: number
): string {
  const name = (local: string): string => xmlName(prefix, local);
  const styleValue = escapeXmlText(style).replaceAll('"', '&quot;');
  // TOC entries carry the Hyperlink character style so they read as links.
  const runProps = link
    ? `<${name('rPr')}><${name('rStyle')} w:val="Hyperlink"/></${name('rPr')}>`
    : '';
  const run = text ? `<${name('r')}>${runProps}${textParts(text, prefix)}</${name('r')}>` : '';
  // Wrap the run in an internal `#bookmark` hyperlink for TOC entries.
  const content = link
    ? `<${name('hyperlink')} xmlns:wl="${WORD}" wl:anchor="${escapeXmlText(link.replace(/^#/, '')).replaceAll('"', '&quot;')}">${run}</${name('hyperlink')}>`
    : run;
  // pStyle precedes pBdr precedes spacing precedes ind in the CT_PPr sequence.
  const props = [
    style ? `<${name('pStyle')} w:val="${styleValue}"/>` : '',
    border === 'horizontal'
      ? `<${name('pBdr')}><${name('bottom')} w:val="single" w:sz="6" w:space="1" w:color="auto"/></${name('pBdr')}>`
      : '',
    leftChars !== undefined ? `<${name('ind')} w:leftChars="${leftChars * 100}"/>` : ''
  ].join('');
  const pPr = props ? `<${name('pPr')}>${props}</${name('pPr')}>` : '';
  return `<${name('p')} w14:paraId="${id.toString(16).padStart(8, '0').toUpperCase()}">${pPr}${content}</${name('p')}>`;
}

function parentOf(root: XmlElement, target: XmlElement): XmlElement | undefined {
  for (const childNode of root.children) {
    if (childNode.kind !== 'element') continue;
    if (childNode === target) return root;
    const nested = parentOf(childNode, target);
    if (nested) return nested;
  }
  return undefined;
}

function insertAt(
  documentPart: Uint8Array,
  body: XmlElement,
  anchor: XmlElement | undefined,
  markup: string
): Uint8Array {
  const encoded = new TextEncoder().encode(markup);
  if (anchor)
    return applyBytePatches(documentPart, [{ start: anchor.end, end: anchor.end, bytes: encoded }]);
  const section = child(body, 'sectPr');
  const offset = section?.start ?? body.closeStart;
  if (documentPart[body.openEnd - 2] !== 47)
    return applyBytePatches(documentPart, [{ start: offset, end: offset, bytes: encoded }]);
  return applyBytePatches(documentPart, [
    {
      start: body.openEnd - 2,
      end: body.openEnd,
      bytes: new TextEncoder().encode(`>${markup}</${body.rawName}>`)
    }
  ]);
}

/** Insert a column break as its own paragraph. Keeping it out of the text runs
 * is what preserves editability: a `w:br w:type="column"` inside a paragraph's
 * runs marks that whole paragraph as non-editable. */
function applyColumnBreak(documentPart: Uint8Array, command: InsertColumnBreakCommand): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const named = new Map([...ids].map(([paragraph, id]) => [id, paragraph]));
  const afterBlockId = command.afterBlockId ?? '';
  const anchor = afterBlockId ? named.get(afterBlockId) : undefined;
  if (afterBlockId && !anchor)
    throw new OfficeError('targetMissing', `Word paragraph ${afterBlockId} is missing.`);
  if (anchor && parentOf(body, anchor) !== body)
    throw new OfficeError(
      'operationUnsupported',
      'Word column breaks must be inserted in the body, not inside a table.'
    );
  const name = (local: string): string => xmlName(body.prefix, local);
  const id = paragraphIdAllocator(ids)();
  const markup =
    `<${name('p')} w14:paraId="${id.toString(16).padStart(8, '0').toUpperCase()}">` +
    `<${name('r')}><${name('br')} w:type="column"/></${name('r')}></${name('p')}>`;
  return insertAt(documentPart, body, anchor, markup);
}

function nextDrawingId(root: XmlElement): number {
  let highest = 0;
  walkElements(root, (node) => {
    if (node.ns === WORD_DRAWING && node.localName === 'docPr')
      highest = Math.max(highest, Number(attr(node, 'id')) || 0);
  });
  if (!Number.isSafeInteger(highest) || highest >= 4294967295)
    throw new OfficeError('operationUnsupported', 'Word drawing identifiers are exhausted.');
  return highest + 1;
}

/** Insert a preset shape as its own object paragraph. The `wps:wsp` sits in an
 *  inline `w:drawing` and carries no text, so the paragraph reads as an object
 *  boundary: surrounding text keeps its offsets and stays editable, and the
 *  client renders the shape read-only from `block.shapes`. */
function applyShape(documentPart: Uint8Array, command: InsertShapeCommand): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const named = new Map([...ids].map(([paragraph, id]) => [id, paragraph]));
  const afterBlockId = command.afterBlockId ?? '';
  const anchor = afterBlockId ? named.get(afterBlockId) : undefined;
  if (afterBlockId && !anchor)
    throw new OfficeError('targetMissing', `Word paragraph ${afterBlockId} is missing.`);
  if (anchor && parentOf(body, anchor) !== body)
    throw new OfficeError('operationInvalid', 'Word shapes must be inserted in the body.');
  const name = (local: string): string => xmlName(body.prefix, local);
  const cx = Math.round(command.widthPt * 12700);
  const cy = Math.round(command.heightPt * 12700);
  const id = paragraphIdAllocator(ids)();
  const docPrId = nextDrawingId(root);
  const preset = escapeXmlText(command.preset).replaceAll('"', '&quot;');
  const shape =
    `<${name('drawing')} xmlns:wp="${WORD_DRAWING}" xmlns:a="${DRAWINGML}" xmlns:wps="${WORD_SHAPE}">` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:docPr id="${docPrId}" name="Shape ${docPrId}"/>` +
    `<wp:cNvGraphicFramePr/>` +
    `<a:graphic><a:graphicData uri="${WORD_SHAPE}">` +
    `<wps:wsp><wps:cNvSpPr/><wps:spPr>` +
    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom>` +
    `</wps:spPr><wps:bodyPr/></wps:wsp>` +
    `</a:graphicData></a:graphic>` +
    `</wp:inline></${name('drawing')}>`;
  const markup =
    `<${name('p')} w14:paraId="${id.toString(16).padStart(8, '0').toUpperCase()}">` +
    `<${name('r')}>${shape}</${name('r')}></${name('p')}>`;
  return insertAt(documentPart, body, anchor, markup);
}

/** Insert a text box as its own object paragraph. The `wps:wsp` carries a nested
 *  `w:txbxContent` story holding the text; `wordText` skips that story, so the
 *  body's offsets and the surrounding paragraphs stay untouched. The client
 *  reads the box's text from `block.textBoxes` and renders it read-only. */
function applyTextBox(documentPart: Uint8Array, command: InsertTextBoxCommand): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const named = new Map([...ids].map(([paragraph, id]) => [id, paragraph]));
  const afterBlockId = command.afterBlockId ?? '';
  const anchor = afterBlockId ? named.get(afterBlockId) : undefined;
  if (afterBlockId && !anchor)
    throw new OfficeError('targetMissing', `Word paragraph ${afterBlockId} is missing.`);
  if (anchor && parentOf(body, anchor) !== body)
    throw new OfficeError('operationInvalid', 'Word text boxes must be inserted in the body.');
  const name = (local: string): string => xmlName(body.prefix, local);
  const cx = Math.round(command.widthPt * 12700);
  const cy = Math.round(command.heightPt * 12700);
  const id = paragraphIdAllocator(ids)();
  const docPrId = nextDrawingId(root);
  // The text box's own paragraphs live in the nested story's `w:` namespace; they
  // are prefixed like the body so the part stays well-formed.
  const text = textParts(command.text, body.prefix);
  const box =
    `<${name('drawing')} xmlns:wp="${WORD_DRAWING}" xmlns:a="${DRAWINGML}" xmlns:wps="${WORD_SHAPE}">` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:docPr id="${docPrId}" name="Text Box ${docPrId}"/>` +
    `<wp:cNvGraphicFramePr/>` +
    `<a:graphic><a:graphicData uri="${WORD_SHAPE}">` +
    `<wps:wsp><wps:cNvSpPr/><wps:spPr>` +
    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    `<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>` +
    `<a:ln><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>` +
    `</wps:spPr>` +
    `<wps:txbx><${name('txbxContent')}><${name('p')}><${name('r')}>${text}</${name('r')}></${name('p')}></${name('txbxContent')}></wps:txbx>` +
    `<wps:bodyPr wrap="square" anchor="t"/>` +
    `</wps:wsp>` +
    `</a:graphicData></a:graphic>` +
    `</wp:inline></${name('drawing')}>`;
  const markup =
    `<${name('p')} w14:paraId="${id.toString(16).padStart(8, '0').toUpperCase()}">` +
    `<${name('r')}>${box}</${name('r')}></${name('p')}>`;
  return insertAt(documentPart, body, anchor, markup);
}

/** One body-level heading that a table of contents lists. */
interface TocHeading {
  paragraph: XmlElement;
  level: number;
  text: string;
  blockId: string;
}

/** Keep only headings at or above the requested depth. The heading level is
 *  0-based (Heading 1 is level 0), while `maxLevel` is 1-based, so a heading
 *  qualifies when `level + 1 <= maxLevel`. */
function tocHeadingsWithinLevel(headings: TocHeading[], maxLevel?: number): TocHeading[] {
  if (maxLevel === undefined) return headings;
  return headings.filter((heading) => heading.level + 1 <= maxLevel);
}

/** Headings and existing entries of a static table of contents. Word lists
 *  body-level headings only, so text inside table cells never becomes an entry. */
function tocState(
  archive: OoxmlPackage,
  root: XmlElement,
  body: XmlElement,
  ids: Map<XmlElement, string>
): { headings: TocHeading[]; existingRun: XmlElement[] } {
  const styleLevels = styleOutlineLevels(archive);
  const bodyParagraphs: XmlElement[] = [];
  const collectBodyParagraphs = (container: XmlElement): void => {
    for (const node of container.children) {
      if (node.kind !== 'element' || node.ns !== WORD) continue;
      if (node.localName === 'p') bodyParagraphs.push(node);
      else if (['sdt', 'sdtContent', 'customXml'].includes(node.localName))
        collectBodyParagraphs(node);
    }
  };
  collectBodyParagraphs(body);
  const headings: TocHeading[] = [];
  for (const paragraph of bodyParagraphs) {
    if (!editableParagraph(paragraph)) continue;
    const level = paragraphHeadingLevel(paragraph, styleLevels);
    if (level === undefined) continue;
    const text = wordText(paragraph).trim();
    if (!text) continue;
    const blockId = ids.get(paragraph);
    if (!blockId) continue;
    headings.push({ paragraph, level, text, blockId });
  }
  const headingSet = new Set(headings.map((heading) => heading.paragraph));
  // A TOC entry is a paragraph carrying a `TOC<n>` style or a whole paragraph
  // that is only an internal hyperlink. The style identifies a single entry,
  // so a one-level TOC (one entry) is still recognised; a plain hyperlink
  // paragraph can be ordinary content, so unstyled entries must come in a run
  // of at least two — which is how older revisions wrote them.
  const entryKind = (paragraph: XmlElement): 'styled' | 'linked' | undefined => {
    if (headingSet.has(paragraph)) return undefined;
    const style = child(paragraph, 'pPr') && child(child(paragraph, 'pPr')!, 'pStyle');
    if (style && /^TOC[1-9]$/i.test(attribute(style, 'val') ?? '')) return 'styled';
    const links = directChildren(paragraph, WORD, 'hyperlink');
    return links.length > 0 &&
      links.every((link) => attr(link, 'anchor', WORD) !== undefined) &&
      directChildren(paragraph, WORD, 'r').length === 0
      ? 'linked'
      : undefined;
  };
  // Keep the longest contiguous run of entry paragraphs so replacing it in
  // place rewrites the whole TOC and never leaves a stale entry behind.
  let current: XmlElement[] = [];
  let currentStyled = false;
  let existingRun: XmlElement[] = [];
  for (const paragraph of bodyParagraphs) {
    const kind = entryKind(paragraph);
    if (!kind) {
      current = [];
      currentStyled = false;
      continue;
    }
    current = [...current, paragraph];
    currentStyled ||= kind === 'styled';
    if ((currentStyled || current.length >= 2) && current.length >= existingRun.length)
      existingRun = current;
  }
  return { headings, existingRun };
}

/** Attach a `_Toc_<n>` bookmark to every heading that lacks a usable anchor.
 * A reused bookmark must be a valid `#name` anchor target, or the entry link
 * would be unreadable, so only reuse names that pass the link grammar. */
function tocBookmarkNames(
  root: XmlElement,
  documentPart: Uint8Array,
  headings: TocHeading[]
): { document: Uint8Array; names: string[] } {
  const usedNames = new Set<string>();
  const usedIds = new Set<number>();
  walkElements(root, (node) => {
    if (node.ns !== WORD || node.localName !== 'bookmarkStart') return;
    const name = attr(node, 'name', WORD);
    if (name) usedNames.add(name.toLowerCase());
    const id = Number(attr(node, 'id', WORD));
    if (Number.isSafeInteger(id)) usedIds.add(id);
  });
  let nextId = 0;
  const allocateId = (): number => {
    while (usedIds.has(nextId)) nextId += 1;
    const id = nextId;
    usedIds.add(id);
    nextId += 1;
    return id;
  };
  let document = documentPart;
  const names: string[] = [];
  for (const [index, heading] of headings.entries()) {
    const existing = wordParagraphBookmarks(heading.paragraph, wordText)[0]?.name;
    if (existing && validWordLink(`#${existing}`)) {
      names.push(existing);
      continue;
    }
    let name = `_Toc_${index + 1}`;
    while (usedNames.has(name.toLowerCase())) name = `_${name}`;
    usedNames.add(name.toLowerCase());
    const id = allocateId();
    const startName = heading.paragraph.prefix
      ? `${heading.paragraph.prefix}:bookmarkStart`
      : 'bookmarkStart';
    const endName = heading.paragraph.prefix
      ? `${heading.paragraph.prefix}:bookmarkEnd`
      : 'bookmarkEnd';
    const safe = escapeXmlText(name).replaceAll('"', '&quot;');
    const markers = `<${startName} w:id="${id}" w:name="${safe}"/><${endName} w:id="${id}"/>`;
    const { paragraph } = paragraphById(document, heading.blockId);
    document = applyBytePatches(document, [
      {
        start: paragraph.closeStart,
        end: paragraph.closeStart,
        bytes: new TextEncoder().encode(markers)
      }
    ]);
    names.push(name);
  }
  return { document, names };
}

/** One hyperlinked, level-indented entry paragraph per heading. */
function tocEntriesMarkup(
  headings: TocHeading[],
  names: string[],
  prefix: string,
  allocate: () => number
): string {
  return headings
    .map((heading, index) =>
      insertedParagraph(
        heading.text,
        `TOC${Math.min(heading.level, 8) + 1}`,
        allocate(),
        prefix,
        undefined,
        `#${names[index]}`,
        Math.min(heading.level, 8)
      )
    )
    .join('');
}

/** Bookmark every heading and insert a matching table-of-contents entry for it.
 * Each entry is a paragraph of the heading text wrapped in an internal
 * `#bookmark` hyperlink, indented by its heading level. Bookmark names are
 * `_Toc_<n>` and are unique per document; a heading that already carries any
 * bookmark is reused instead of re-bookmarked. */
function applyTableOfContents(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  command: InsertTableOfContentsCommand
): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const named = new Map([...ids].map(([paragraph, id]) => [id, paragraph]));
  const afterBlockId = command.afterBlockId ?? '';
  if (afterBlockId && !named.has(afterBlockId))
    throw new OfficeError('targetMissing', `Word paragraph ${afterBlockId} is missing.`);
  const { headings: allHeadings, existingRun } = tocState(archive, root, body, ids);
  const headings = tocHeadingsWithinLevel(allHeadings, command.maxLevel);
  if (!allHeadings.length)
    throw new OfficeError(
      'operationInvalid',
      'The document has no headings; set paragraphs to a heading style before inserting a table of contents.'
    );
  if (!headings.length)
    throw new OfficeError(
      'operationInvalid',
      'No headings are within the selected table of contents levels.'
    );
  // A second insertion would append a whole second TOC: the entries carry no
  // marker of their own, so nothing downstream can tell the two apart. Refuse
  // instead of silently stacking duplicates the user cannot remove as a unit.
  if (existingRun.length)
    throw new OfficeError(
      'operationInvalid',
      'The document already has a table of contents; update it instead of inserting another.'
    );
  const { document, names } = tocBookmarkNames(root, documentPart, headings);
  // Re-read the body once bookmarks shifted byte offsets, then insert the entries.
  const updatedRoot = parseXml(document);
  const updatedBody = child(updatedRoot, 'body')!;
  const updatedIds = paragraphIDs(updatedRoot, updatedBody, document);
  const updatedNamed = new Map([...updatedIds].map(([paragraph, id]) => [id, paragraph]));
  const updatedAnchor = afterBlockId ? updatedNamed.get(afterBlockId) : undefined;
  const entries = tocEntriesMarkup(
    headings,
    names,
    updatedBody.prefix,
    paragraphIdAllocator(updatedIds)
  );
  // `position: 'start'` inserts the entries before any body content, so a
  // document whose first paragraph is a heading still gets its TOC at the top.
  if (command.position === 'start')
    return applyBytePatches(document, [
      {
        start: updatedBody.openEnd,
        end: updatedBody.openEnd,
        bytes: new TextEncoder().encode(entries)
      }
    ]);
  return insertAt(document, updatedBody, updatedAnchor, entries);
}

/** Rebuild the existing static table of contents from the current headings.
 * Heading bookmarks are reused (or added), and the entry paragraphs are
 * replaced in place, so the TOC keeps its position in the document. */
function applyUpdateTableOfContents(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  command: UpdateTableOfContentsCommand
): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const { headings: allHeadings, existingRun } = tocState(archive, root, body, ids);
  if (!allHeadings.length)
    throw new OfficeError(
      'operationInvalid',
      'The document has no headings; set paragraphs to a heading style before updating the table of contents.'
    );
  const headings = tocHeadingsWithinLevel(allHeadings, command.maxLevel);
  if (!headings.length)
    throw new OfficeError(
      'operationInvalid',
      'No headings are within the selected table of contents levels.'
    );
  if (!existingRun.length)
    throw new OfficeError(
      'operationInvalid',
      'The document has no table of contents to update; insert one first.'
    );
  const { document, names } = tocBookmarkNames(root, documentPart, headings);
  // Bookmark markers shift the entry offsets, so re-read before replacing them.
  const updatedRoot = parseXml(document);
  const updatedBody = child(updatedRoot, 'body')!;
  const updatedIds = paragraphIDs(updatedRoot, updatedBody, document);
  const updated = tocState(archive, updatedRoot, updatedBody, updatedIds);
  const run = updated.existingRun;
  if (!run.length)
    throw new OfficeError(
      'operationInvalid',
      'The table of contents entries could not be located after updating heading bookmarks.'
    );
  const entries = tocEntriesMarkup(
    tocHeadingsWithinLevel(updated.headings, command.maxLevel),
    names,
    updatedBody.prefix,
    paragraphIdAllocator(updatedIds)
  );
  return applyBytePatches(document, [
    {
      start: run[0]!.start,
      end: run.at(-1)!.end,
      bytes: new TextEncoder().encode(entries)
    }
  ]);
}

/** Merge only a contiguous plain-text selection, retaining both unselected run fragments.
 * Paragraph/object boundaries are validated natively, never inferred from caller IDs. */
function replaceParagraphRange(
  archive: OoxmlPackage,
  bytes: Uint8Array,
  command: ParagraphRangeCommand
): Uint8Array {
  const root = parseXml(bytes);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, bytes);
  const children = body.children.filter((node): node is XmlElement => node.kind === 'element');
  const startIndex = children.findIndex((node) => ids.get(node) === command.ranges[0]!.blockId);
  const selected = children.slice(startIndex, startIndex + command.ranges.length);
  if (
    startIndex < 0 ||
    selected.length !== command.ranges.length ||
    selected.some(
      (paragraph, index) =>
        paragraph.ns !== WORD ||
        paragraph.localName !== 'p' ||
        ids.get(paragraph) !== command.ranges[index]!.blockId ||
        !editableParagraph(paragraph) ||
        paragraph.attrs.some(
          (item) => item.rawName === 'xmlns' || item.rawName.startsWith('xmlns:')
        ) ||
        child(child(paragraph, 'pPr') ?? paragraph, 'sectPr') ||
        paragraph.children.some(
          (node) => node.kind === 'element' && !['pPr', 'r'].includes(node.localName)
        ) ||
        directChildren(paragraph, WORD, 'r').some((run) => !rangeRunCanSplit(run))
    )
  )
    throw new OfficeError(
      'operationUnsupported',
      'Cross-paragraph replacement requires consecutive text paragraphs without tables, pictures, fields, bookmarks or section breaks.'
    );
  selected.forEach((paragraph, index) => {
    const range = command.ranges[index]!;
    const text = wordText(paragraph),
      length = [...text].length;
    if (
      text !== range.expectedText ||
      range.end > length ||
      (index > 0 && range.start !== 0) ||
      (index < selected.length - 1 && range.end !== length)
    )
      throw new OfficeError(
        'operationInvalid',
        'Word paragraph selection no longer matches the current text.'
      );
  });
  const first = command.ranges[0]!,
    last = command.ranges.at(-1)!;
  const lines = (command.type === 'replaceParagraphRange' ? command.text! : '').split('\n');
  const prefixText = [...first.expectedText].slice(0, first.start).join('');
  const suffixText = [...last.expectedText].slice(last.end).join('');
  if (
    lines.some(
      (line, index) =>
        !validWordText(
          (index === 0 ? prefixText : '') + line + (index === lines.length - 1 ? suffixText : '')
        )
    )
  )
    throw new OfficeError(
      'operationInvalid',
      'Word 替换后的段落含有 XML 不支持的字符，文档未保存。'
    );
  const decode = new TextDecoder();
  const raw = (node?: XmlElement) => (node ? decode.decode(bytes.slice(node.start, node.end)) : '');
  const paragraphProperties = raw(child(selected[0]!, 'pPr'));
  let cursor = 0;
  const runs = directChildren(selected[0]!, WORD, 'r');
  const insertionRun =
    runs.find((run) => {
      cursor += [...wordText(run)].length;
      return cursor > first.start;
    }) ?? runs.at(-1);
  const insertionProperties = insertionRun ? raw(child(insertionRun, 'rPr')) : '';
  const allocate = paragraphIdAllocator(ids);
  // Materialize the tail's supported inherited character style before moving its
  // runs under the first paragraph's layout. Direct run XML remains intact.
  const views = selected.map((paragraph, index) =>
    paragraphView(paragraph, command.ranges[index]!.blockId, 'paragraph')
  );
  styleViews(archive, views);
  const tailBase = views.at(-1)!['textBaseFormat'] as RunStyleFields;
  const tail = selected.at(-1)!;
  const inheritance = directChildren(tail, WORD, 'r').flatMap((run) => {
    const props = child(run, 'rPr');
    const format = {
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      highlight: 'none',
      verticalAlign: 'baseline' as const,
      ...tailBase,
      ...runFormat(run)
    };
    if (props && child(props, 'shd')) delete format.shading;
    return propertyContainerPatches(
      bytes,
      run,
      'rPr',
      runStyleProperties(format, { stripOverrides: false }),
      RUN_PROPERTY_ORDER,
      root
    );
  });
  if (inheritance.length) bytes = applyBytePatches(bytes, inheritance);
  bytes = editParagraph(bytes, first.blockId, prefixText + lines[0]!, {
    type: 'replaceTextRange',
    blockId: first.blockId,
    start: first.start,
    count: first.end - first.start,
    text: lines[0]!
  });
  bytes = editParagraph(bytes, last.blockId, [...last.expectedText].slice(last.end).join(''), {
    type: 'replaceTextRange',
    blockId: last.blockId,
    start: 0,
    count: last.end,
    text: ''
  });
  const end = paragraphById(bytes, last.blockId).paragraph;
  const tailRuns = directChildren(end, WORD, 'r')
    .map((run) => decode.decode(bytes.slice(run.start, run.end)))
    .join('');
  const patches = command.ranges.slice(1).map((range) => {
    const paragraph = paragraphById(bytes, range.blockId).paragraph;
    return { start: paragraph.start, end: paragraph.end, bytes: new Uint8Array() };
  });
  bytes = applyBytePatches(bytes, patches);
  const head = paragraphById(bytes, first.blockId).paragraph;
  if (lines.length === 1) return tailRuns ? appendXmlChild(bytes, head, tailRuns) : bytes;
  const name = (local: string) => xmlName(head.prefix, local);
  const markup = lines
    .slice(1)
    .map((line, index) => {
      const run = line
        ? `<${name('r')}>${insertionProperties}${textParts(line, head.prefix)}</${name('r')}>`
        : '';
      return `<${name('p')} w14:paraId="${allocate().toString(16).padStart(8, '0').toUpperCase()}">${paragraphProperties}${run}${index === lines.length - 2 ? tailRuns : ''}</${name('p')}>`;
    })
    .join('');
  const updatedBody = child(parseXml(bytes), 'body')!;
  return insertAt(bytes, updatedBody, head, markup);
}

/** Split native runs instead of round-tripping the tail through plain text.
 * A page boundary belongs to the new paragraph; an existing boundary remains
 * on the original paragraph. Section-ending properties stay with the tail. */
function splitParagraph(documentPart: Uint8Array, command: SplitParagraphCommand): Uint8Array {
  const root = parseXml(documentPart),
    body = child(root, 'body')!;
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const paragraph = [...ids.entries()].find(([, id]) => id === command.blockId)?.[0];
  if (!paragraph)
    throw new OfficeError('targetMissing', `Word paragraph ${command.blockId} is missing.`);
  const value = wordText(paragraph),
    chars = [...value],
    end = command.start + command.count;
  if (value !== command.expectedText || end > chars.length)
    throw new OfficeError(
      'textPreconditionFailed',
      'Word split selection no longer matches its paragraph.'
    );
  if (
    !editableParagraph(paragraph) ||
    paragraphRegions(paragraph).length > 1 ||
    paragraph.children.some(
      (node) =>
        node.kind === 'element' &&
        !['pPr', 'r', 'hyperlink', 'bookmarkStart', 'bookmarkEnd'].includes(node.localName) &&
        !isCheckboxControl(node)
    ) ||
    (command.pageBreakBefore && parentOf(body, paragraph)?.localName === 'tc')
  )
    throw new OfficeError(
      'operationUnsupported',
      'Word splitting requires editable text; page breaks are not supported inside table cells. Pictures and protected fields must remain intact.'
    );
  const boundaries = new Set([
    0,
    value.length,
    ...[...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(value)].map(
      (s) => s.index
    )
  ]);
  if (![command.start, end].every((at) => boundaries.has(chars.slice(0, at).join('').length)))
    throw new OfficeError('operationUnsupported', 'Word paragraph split would divide a grapheme.');
  const encode = (text: string) => new TextEncoder().encode(text);
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const raw = (node: XmlElement) => decode(documentPart.subarray(node.start, node.end));
  const props = child(paragraph, 'pPr');
  const properties = (tail: boolean) => {
    if (!props) return '';
    const removed = directChildren(props, WORD, tail ? 'pageBreakBefore' : 'sectPr');
    // A horizontal divider belongs to the original paragraph, never the new line.
    if (tail && paragraphFormat(props)['border'] === 'horizontal') {
      const bottom = child(child(props, 'pBdr')!, 'bottom');
      if (bottom) removed.push(bottom);
    }
    if (!removed.length) return raw(props);
    return decode(
      applyBytePatches(
        documentPart.subarray(props.start, props.end),
        removed.map((node) => ({
          start: node.start - props.start,
          end: node.end - props.start,
          bytes: new Uint8Array()
        }))
      )
    );
  };
  let offset = 0;
  const split = (node: XmlElement): [string, string] => {
    if (node.localName === 'hyperlink') {
      const sides = directChildren(node, WORD, 'r').map(split);
      const wrap = (content: string) =>
        content
          ? decode(documentPart.subarray(node.start, node.openEnd)) +
            content +
            decode(documentPart.subarray(node.closeStart, node.end))
          : '';
      return [wrap(sides.map((s) => s[0]).join('')), wrap(sides.map((s) => s[1]).join(''))];
    }
    if (node.localName !== 'r') return offset <= command.start ? [raw(node), ''] : ['', raw(node)];
    const text = [...wordText(node)],
      from = offset;
    offset += text.length;
    if (offset <= command.start) return [raw(node), ''];
    if (from >= end) return ['', raw(node)];
    if (!rangeRunCanSplit(node))
      throw new OfficeError(
        'operationUnsupported',
        'Word run cannot be split without losing native content.'
      );
    const runProps = child(node, 'rPr');
    const fragment = (text: string) =>
      text
        ? decode(documentPart.subarray(node.start, node.openEnd)) +
          (runProps ? raw(runProps) : '') +
          textParts(text, node.prefix) +
          decode(documentPart.subarray(node.closeStart, node.end))
        : '';
    return [
      fragment(text.slice(0, Math.max(0, command.start - from)).join('')),
      fragment(text.slice(Math.max(0, end - from)).join(''))
    ];
  };
  const content = paragraph.children
    .filter((node): node is XmlElement => node.kind === 'element' && node !== props)
    .map(split);
  const id = paragraphIdAllocator(ids)();
  const newId = id.toString(16).padStart(8, '0').toUpperCase();
  const esc = (value: string) => escapeXmlText(value).replace(/"/g, '&quot;');
  const open = (tail: boolean) =>
    `<${paragraph.rawName}${paragraph.attrs
      .filter((a) => !tail || a.rawName !== 'xml:id')
      .map(
        (a) =>
          ` ${a.rawName}="${esc(tail && a.ns === WORD14 && ['paraId', 'textId'].includes(a.localName) ? newId : a.value)}"`
      )
      .join('')}>`;
  const close = `</${paragraph.rawName}>`;
  let tailContent = content.map((s) => s[1]).join('');
  if (!tailContent) {
    let cursor = 0;
    const runs = wordParagraphRuns(paragraph);
    const source =
      runs.find((run) => {
        cursor += [...wordText(run)].length;
        return cursor > command.start;
      }) ?? runs.at(-1);
    const sourceProps = source && child(source, 'rPr');
    if (sourceProps && source) {
      const link = directChildren(paragraph, WORD, 'hyperlink').find((node) =>
        node.children.includes(source)
      );
      const namespaces =
        link?.attrs
          .filter(
            (a) =>
              (a.rawName === 'xmlns' || a.rawName.startsWith('xmlns:')) &&
              !source.attrs.some((b) => b.rawName === a.rawName)
          )
          .map((a) => ` ${a.rawName}="${esc(a.value)}"`)
          .join('') ?? '';
      const opening = decode(documentPart.subarray(source.start, source.openEnd));
      tailContent =
        opening.slice(0, -1) +
        namespaces +
        '>' +
        raw(sourceProps) +
        textParts('', source.prefix) +
        `</${source.rawName}>`;
    }
  }
  const markup =
    open(false) +
    properties(false) +
    content.map((s) => s[0]).join('') +
    close +
    open(true) +
    properties(true) +
    tailContent +
    close;
  let updated = applyBytePatches(documentPart, [
    { start: paragraph.start, end: paragraph.end, bytes: encode(markup) }
  ]);
  const targetId = `p${id}`;
  if (command.pageBreakBefore) {
    const { root: targetRoot, paragraph: target } = paragraphById(updated, targetId);
    updated = applyBytePatches(
      updated,
      propertyContainerPatches(
        updated,
        target,
        'pPr',
        [{ localName: 'pageBreakBefore', values: { val: '1' } }],
        PARAGRAPH_PROPERTY_ORDER,
        targetRoot
      )
    );
  }
  if (command.nextStyle)
    updated = applyParagraphFormatting(updated, {
      type: 'setParagraphStyle',
      blockId: targetId,
      style: command.nextStyle
    });
  return updated;
}

interface WordDraftDesign {
  tableStyle?: string;
  textStyle?: string;
  headerStyle?: string;
  editorial?: XmlElement;
}

function wordDraftDesign(archive: OoxmlPackage): WordDraftDesign {
  const part = stylePart(archive);
  if (!part) return {};
  const styles = directChildren(parseXml(archive.part(part)), WORD, 'style');
  const find = (id: string, type: string) =>
    styles.find((style) => attribute(style, 'styleId') === id && attribute(style, 'type') === type);
  const table = find('ThemeTable', 'table');
  return {
    ...(table ? { tableStyle: 'ThemeTable' } : {}),
    ...(find('TableText', 'paragraph') ? { textStyle: 'TableText' } : {}),
    ...(find('TableHeader', 'paragraph') ? { headerStyle: 'TableHeader' } : {}),
    ...(table && find(figureStyle, 'paragraph') ? { editorial: table } : {})
  };
}

function authoredTableWidths(
  body: XmlElement,
  columns: number,
  available: number,
  design: WordDraftDesign
): number[] {
  // Reuse the document's existing table proportions, never its content or merged-cell structure.
  const sample = design.tableStyle
    ? directChildren(body, WORD, 'tbl').find((table) => {
        const properties = child(table, 'tblPr');
        const grid = child(table, 'tblGrid');
        const tableStyle = properties && child(properties, 'tblStyle');
        return (
          tableStyle &&
          grid &&
          attribute(tableStyle, 'val') === design.tableStyle &&
          directChildren(grid, WORD, 'gridCol').length === columns
        );
      })
    : undefined;
  const grid = sample && child(sample, 'tblGrid');
  const original = grid
    ? directChildren(grid, WORD, 'gridCol').map((col) => Number(attribute(col, 'w')))
    : [];
  const weights =
    original.length === columns && original.every((width) => Number.isFinite(width) && width > 0)
      ? original
      : Array.from({ length: columns }, () => 1);
  const total = weights.reduce((sum, width) => sum + width, 0);
  const widths = weights.map((width) => Math.floor((Math.round(available) * width) / total));
  widths[widths.length - 1]! +=
    Math.round(available) - widths.reduce((sum, width) => sum + width, 0);
  return widths;
}

function applyDeleteParagraph(documentPart: Uint8Array, blockId: string): Uint8Array {
  const { body, paragraph } = paragraphById(documentPart, blockId);
  const parent = parentOf(body, paragraph);
  if (
    parent?.ns === WORD &&
    parent.localName === 'tc' &&
    directChildren(parent, WORD, 'p').length <= 1
  )
    throw new OfficeError('operationInvalid', 'Word table cell must retain a paragraph.');
  return applyBytePatches(documentPart, [
    { start: paragraph.start, end: paragraph.end, bytes: new Uint8Array() }
  ]);
}

type InsertedBlock = { blockId: string; table: boolean };

function applyInsertions(
  documentPart: Uint8Array,
  archive: OoxmlPackage,
  commands: WordInsertion[],
  lastAfter: Map<string, InsertedBlock>
): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const afterBlockId = commands[0]!.afterBlockId ?? '';
  const previous = lastAfter.get(afterBlockId);
  const targetId = previous?.blockId ?? afterBlockId;
  const target = targetId ? [...ids].find(([, id]) => id === targetId)?.[0] : undefined;
  // Tables have no persistent ID. Resume after the table containing its last inserted cell.
  const anchor =
    previous?.table && target
      ? directChildren(body, WORD, 'tbl').find(
          (table) => table.start < target.start && table.end > target.end
        )
      : target;
  if (targetId && !anchor)
    throw new OfficeError('targetMissing', `Word paragraph ${targetId} is missing.`);
  const parent = anchor ? parentOf(body, anchor)! : body;
  const following =
    anchor &&
    parent.children.some(
      (node) =>
        node.kind === 'element' &&
        node.start >= anchor.end &&
        node.ns === WORD &&
        ['p', 'tbl'].includes(node.localName)
    );
  const allocate = paragraphIdAllocator(ids);
  let last = 0;
  const nextId = () => (last = allocate());
  const prefix = body.prefix;
  let design: WordDraftDesign | undefined;
  const markup: string[] = [];
  for (const command of commands) {
    if (command.type === 'insertParagraph') {
      if (command.style) command.style = paragraphStyleId(archive, command.style);
      markup.push(
        insertedParagraph(
          command.text,
          command.style ?? '',
          nextId(),
          prefix,
          command.border,
          command.link,
          command.leftChars
        )
      );
      if (command.border === 'horizontal' && !following)
        markup.push(insertedParagraph('', '', nextId(), prefix));
      continue;
    }
    if (parent !== body)
      throw new OfficeError('operationInvalid', 'Word tables must be inserted in the body.');
    design ??= wordDraftDesign(archive);
    const geometry = pageLayout(body);
    const available =
      ((geometry['widthPt'] as number) -
        (geometry['marginLeftPt'] as number) -
        (geometry['marginRightPt'] as number)) *
      20;
    const empty = 'columns' in command;
    const rows = empty
      ? Array.from({ length: command.rows }, () =>
          Array.from({ length: command.columns }, () => '')
        )
      : command.rows;
    markup.push(
      composedTable(
        rows,
        nextId,
        prefix,
        authoredTableWidths(body, rows[0]!.length, available, design),
        design,
        !empty || Boolean(design.tableStyle)
      )
    );
  }
  if (afterBlockId)
    lastAfter.set(afterBlockId, {
      blockId: `p${last}`,
      table: commands.at(-1)!.type === 'insertTable'
    });
  return insertAt(documentPart, body, anchor, markup.join(''));
}

/** Count existing captions that share a label and insert the next one as a
 * Caption-styled paragraph. The count is the document-order position among
 * paragraphs already starting with `<label> <n>`, so inserting a caption twice
 * yields 图 1 and 图 2 without a Word field. */
function applyCaption(documentPart: Uint8Array, command: InsertCaptionCommand): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const named = new Map([...ids].map(([paragraph, id]) => [id, paragraph]));
  const afterBlockId = command.afterBlockId ?? '';
  const anchor = afterBlockId ? named.get(afterBlockId) : undefined;
  if (afterBlockId && !anchor)
    throw new OfficeError('targetMissing', `Word paragraph ${afterBlockId} is missing.`);
  if (anchor && parentOf(body, anchor) !== body)
    throw new OfficeError('operationInvalid', 'Word captions must be inserted in the body.');
  const prefix = body.prefix;
  const label = command.label.trim();
  // Count only paragraphs that are actually captions of this label: the text
  // must be `<label> <number>`, not just start with `<label> `, so a body
  // paragraph that happens to open with "图 " (e.g. "图 书馆…") is not counted.
  const marker = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\d+`);
  let count = 0;
  for (const paragraph of ids.keys()) if (marker.test(wordText(paragraph))) count += 1;
  const text = `${label} ${count + 1}${command.text ? ` ${command.text}` : ''}`;
  return insertAt(
    documentPart,
    body,
    anchor,
    insertedParagraph(text, 'Caption', paragraphIdAllocator(ids)(), prefix)
  );
}

function pageAttributePatches(
  documentPart: Uint8Array,
  element: XmlElement,
  values: Record<string, string>
): Array<{ start: number; end: number; bytes: Uint8Array }> {
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  let additions = '';
  for (const [name, value] of Object.entries(values)) {
    const existing = element.attrs.find((item) => item.ns === WORD && item.localName === name);
    if (existing) {
      if (existing.value !== value)
        patches.push({ start: existing.valueStart, end: existing.valueEnd, bytes: encode(value) });
    } else additions += ` w:${name}="${value}"`;
  }
  if (additions) {
    const offset = insertionOffset(documentPart, element);
    patches.push({ start: offset, end: offset, bytes: encode(additions) });
  }
  return patches;
}

function applyPageLayout(documentPart: Uint8Array, command: PageLayoutCommand): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const original = pageLayout(body);
  const layout = command.pageLayout;
  let width =
    layout.pageSize === 'A4'
      ? 595.3
      : layout.pageSize === 'Letter'
        ? 612
        : (layout.widthPt ?? (original['widthPt'] as number));
  let height =
    layout.pageSize === 'A4'
      ? 841.9
      : layout.pageSize === 'Letter'
        ? 792
        : (layout.heightPt ?? (original['heightPt'] as number));
  const orientation = layout.orientation ?? (original['orientation'] as string);
  if (
    (orientation === 'landscape' && width < height) ||
    (orientation === 'portrait' && width > height)
  )
    [width, height] = [height, width];
  const margins = {
    top: layout.marginTopPt ?? (original['marginTopPt'] as number),
    bottom: layout.marginBottomPt ?? (original['marginBottomPt'] as number),
    left: layout.marginLeftPt ?? (original['marginLeftPt'] as number),
    right: layout.marginRightPt ?? (original['marginRightPt'] as number)
  };
  const wTwips = Math.round(width * 20);
  const hTwips = Math.round(height * 20);
  const mTwips = {
    top: Math.round(margins.top * 20),
    bottom: Math.round(margins.bottom * 20),
    left: Math.round(margins.left * 20),
    right: Math.round(margins.right * 20)
  };
  if (mTwips.left + mTwips.right >= wTwips - 720 || mTwips.top + mTwips.bottom >= hTwips - 720)
    throw new OfficeError('operationInvalid', 'Word page margins leave too little content area.');
  const sizeValues = {
    w: String(wTwips),
    h: String(hTwips),
    orient: orientation
  };
  const marginValues: Record<string, string> = Object.fromEntries(
    Object.entries(mTwips).map(([name, value]) => [name, String(value)])
  );
  // Header/footer distances ride on pgMar too, but only when the command sets
  // them; a margin-only edit must leave the existing distances untouched.
  if (layout.headerDistancePt !== undefined)
    marginValues['header'] = String(Math.round(layout.headerDistancePt * 20));
  if (layout.footerDistancePt !== undefined)
    marginValues['footer'] = String(Math.round(layout.footerDistancePt * 20));
  // A gutter is the binding allowance; only rewrite it when the command sets it
  // so a plain margin edit keeps whatever the file already stores.
  if (layout.gutterPt !== undefined)
    marginValues['gutter'] = String(Math.round(layout.gutterPt * 20));
  const section = child(body, 'sectPr');
  const prefix = section?.prefix ?? body.prefix;
  const name = (local: string): string => xmlName(prefix, local);
  const sizeXml = `<${name('pgSz')} w:w="${sizeValues.w}" w:h="${sizeValues.h}" w:orient="${sizeValues.orient}"/>`;
  const gutterXml =
    marginValues['gutter'] !== undefined ? ` w:gutter="${marginValues['gutter']}"` : '';
  const headerXml =
    marginValues['header'] !== undefined ? ` w:header="${marginValues['header']}"` : '';
  const footerXml =
    marginValues['footer'] !== undefined ? ` w:footer="${marginValues['footer']}"` : '';
  const mirrorAttr = layout.mirrorMargins ? ' w:mirrorMargins="1"' : '';
  const marginXml = `<${name('pgMar')} w:top="${marginValues['top']}" w:bottom="${marginValues['bottom']}" w:left="${marginValues['left']}" w:right="${marginValues['right']}"${headerXml}${footerXml}${gutterXml}${mirrorAttr}/>`;
  const numTypeXml =
    layout.pageNumberFormat !== undefined || layout.pageNumberStart !== undefined
      ? `<${name('pgNumType')}${
          layout.pageNumberFormat !== undefined ? ` w:fmt="${layout.pageNumberFormat}"` : ''
        }${layout.pageNumberStart !== undefined ? ` w:start="${layout.pageNumberStart}"` : ''}/>`
      : '';
  const lineXml =
    layout.lineNumbers === true
      ? `<${name('lnNumType')} w:countBy="1" w:restart="${layout.lineNumberRestart ?? 'newPage'}" w:distance="360"/>`
      : '';
  const borderXml =
    layout.pageBorder === 'box'
      ? `<${name('pgBorders')} w:offsetFrom="page">${['top', 'left', 'bottom', 'right']
          .map((edge) => `<${name(edge)} w:val="single" w:sz="4" w:space="24" w:color="auto"/>`)
          .join('')}</${name('pgBorders')}>`
      : '';
  const vAlignXml =
    layout.pageVerticalAlign && layout.pageVerticalAlign !== 'top'
      ? `<${name('vAlign')} w:val="${layout.pageVerticalAlign}"/>`
      : '';
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const colsXml =
    layout.columns !== undefined || layout.columnSpacePt !== undefined
      ? `<${name('cols')}${layout.columns !== undefined ? ` w:num="${layout.columns}"` : ''}${layout.columnSpacePt !== undefined ? ` w:space="${Math.round(layout.columnSpacePt * 20)}"` : ''}/>`
      : '';
  // docGrid follows cols in CT_SectPr. A freshly built section carries the line
  // grid here; the guarded block below only edits an existing (non self-closing)
  // section, so the build paths must include it or the grid is silently lost.
  const docGridXml =
    layout.lineGridPt !== undefined && layout.lineGridPt > 0
      ? `<${name('docGrid')} w:type="lines" w:linePitch="${Math.round(layout.lineGridPt * 20)}"/>`
      : '';
  if (!section)
    return insertAt(
      documentPart,
      body,
      undefined,
      `<${name('sectPr')}>${layout.differentFirstPage ? `<${name('titlePg')}/>` : ''}${sizeXml}${marginXml}${numTypeXml}${lineXml}${borderXml}${colsXml}${docGridXml}${vAlignXml}</${name('sectPr')}>`
    );
  const size = child(section, 'pgSz');
  const margin = child(section, 'pgMar');
  const patches = [
    ...(size ? pageAttributePatches(documentPart, size, sizeValues) : []),
    ...(margin ? pageAttributePatches(documentPart, margin, marginValues) : [])
  ];
  const titlePgXml = layout.differentFirstPage ? `<${name('titlePg')}/>` : '';
  if (documentPart[section.openEnd - 2] === 47) {
    patches.push({
      start: section.openEnd - 2,
      end: section.openEnd,
      bytes: encode(
        `>${titlePgXml}${sizeXml}${marginXml}${numTypeXml}${lineXml}${borderXml}${colsXml}${docGridXml}${vAlignXml}</${section.rawName}>`
      )
    });
  } else {
    if (!size) {
      const offset = margin?.start ?? section.closeStart;
      patches.push({ start: offset, end: offset, bytes: encode(sizeXml) });
    }
    if (!margin) {
      const offset = size?.end ?? section.closeStart;
      patches.push({ start: offset, end: offset, bytes: encode(marginXml) });
    }
  }
  if (layout.differentFirstPage !== undefined && documentPart[section.openEnd - 2] !== 47) {
    const titlePg = child(section, 'titlePg');
    if (layout.differentFirstPage && !titlePg) {
      // titlePg precedes pgSz in CT_SectPr; insert it right before the page size.
      const offset = size?.start ?? margin?.start ?? section.closeStart;
      patches.push({ start: offset, end: offset, bytes: encode(`<${name('titlePg')}/>`) });
    } else if (!layout.differentFirstPage && titlePg) {
      patches.push({ start: titlePg.start, end: titlePg.end, bytes: encode('') });
    }
  }
  if (
    (layout.pageNumberFormat !== undefined || layout.pageNumberStart !== undefined) &&
    documentPart[section.openEnd - 2] !== 47
  ) {
    const existing = directChildren(section, WORD, 'pgNumType');
    if (existing.length > 1)
      throw new OfficeError('packageInvalid', 'Word section has multiple page number types.');
    const current = existing[0];
    if (current) {
      // Preserve the attribute the command did not set (format or start).
      const fmt = layout.pageNumberFormat ?? attribute(current, 'fmt') ?? '';
      const start = layout.pageNumberStart ?? Number(attribute(current, 'start'));
      const merged = `<${current.rawName}${fmt ? ` w:fmt="${fmt}"` : ''}${
        Number.isInteger(start) && start >= 1 ? ` w:start="${start}"` : ''
      }/>`;
      patches.push({ start: current.start, end: current.end, bytes: encode(merged) });
    } else {
      // CT_SectPr order: pgNumType follows pgMar and precedes cols.
      const offset = child(section, 'cols')?.start ?? section.closeStart;
      patches.push({ start: offset, end: offset, bytes: encode(numTypeXml) });
    }
  }
  if (layout.pageBorder !== undefined && documentPart[section.openEnd - 2] !== 47) {
    const borders = directChildren(section, WORD, 'pgBorders');
    if (borders.length > 1)
      throw new OfficeError('packageInvalid', 'Word section has multiple page borders.');
    const current = borders[0];
    if (layout.pageBorder === 'none') {
      if (current) patches.push({ start: current.start, end: current.end, bytes: encode('') });
    } else if (current) {
      // Rewrite every edge to a single rule in case one was cleared.
      patches.push({ start: current.start, end: current.end, bytes: encode(borderXml) });
    } else {
      // CT_SectPr: pgBorders follows pgMar and precedes cols.
      const offset = child(section, 'cols')?.start ?? section.closeStart;
      patches.push({ start: offset, end: offset, bytes: encode(borderXml) });
    }
  }
  if (
    (layout.columns !== undefined || layout.columnSpacePt !== undefined) &&
    documentPart[section.openEnd - 2] !== 47
  ) {
    const cols = child(section, 'cols');
    if (!cols)
      patches.push({
        start: section.closeStart,
        end: section.closeStart,
        bytes: encode(colsXml)
      });
    else {
      const values: Record<string, string> = {};
      if (layout.columns !== undefined) values['num'] = String(layout.columns);
      if (layout.columnSpacePt !== undefined)
        values['space'] = String(Math.round(layout.columnSpacePt * 20));
      patches.push(...pageAttributePatches(documentPart, cols, values));
      // CT_Cols: `num` counts the columns while each `w:col` pins one column's
      // width. A themed section ships a single `w:col` sized to the whole text
      // width; raising `num` to 2 would leave column 1 taking all of it and
      // column 2 zero-wide, so the two-column command would look like it did
      // nothing. Drop the explicit widths whenever they no longer match the
      // requested count and let Word divide the text width evenly.
      const widths = directChildren(cols, WORD, 'col');
      if (layout.columns !== undefined && widths.length !== layout.columns)
        patches.push(
          ...widths.map((width) => ({ start: width.start, end: width.end, bytes: encode('') }))
        );
    }
  }
  if (layout.mirrorMargins !== undefined && documentPart[section.openEnd - 2] !== 47 && margin) {
    const mirror = margin.attrs.find(
      (item) => item.ns === WORD && item.localName === 'mirrorMargins'
    );
    if (layout.mirrorMargins) {
      if (!mirror) {
        const offset = insertionOffset(documentPart, margin);
        patches.push({ start: offset, end: offset, bytes: encode(' w:mirrorMargins="1"') });
      } else if (mirror.value !== '1') {
        patches.push({ start: mirror.valueStart, end: mirror.valueEnd, bytes: encode('1') });
      }
    } else if (mirror) {
      // Drop the whole attribute, including the leading whitespace.
      const start = documentPart.subarray(margin.start, mirror.valueStart).lastIndexOf(0x20);
      const attributeStart = start >= 0 ? margin.start + start : mirror.valueStart;
      const attributeEnd =
        documentPart[mirror.valueEnd] === 0x22 ? mirror.valueEnd + 1 : mirror.valueEnd;
      patches.push({ start: attributeStart, end: attributeEnd, bytes: encode('') });
    }
  }
  // docGrid follows cols in CT_SectPr. lineGridPt 0 removes the grid; a
  // positive pitch writes a line grid of that spacing.
  if (layout.lineGridPt !== undefined && documentPart[section.openEnd - 2] !== 47) {
    const grid = child(section, 'docGrid');
    if (layout.lineGridPt === 0) {
      if (grid) patches.push({ start: grid.start, end: grid.end, bytes: encode('') });
    } else {
      const pitch = String(Math.round(layout.lineGridPt * 20));
      if (grid) patches.push(...pageAttributePatches(documentPart, grid, { linePitch: pitch }));
      else
        patches.push({
          start: section.closeStart,
          end: section.closeStart,
          bytes: encode(`<${name('docGrid')} w:type="lines" w:linePitch="${pitch}"/>`)
        });
    }
  }
  if (layout.lineNumbers !== undefined && documentPart[section.openEnd - 2] !== 47) {
    const existing = directChildren(section, WORD, 'lnNumType');
    if (existing.length > 1)
      throw new OfficeError('packageInvalid', 'Word section has multiple line numbering settings.');
    const current = existing[0];
    if (layout.lineNumbers === false) {
      if (current) patches.push({ start: current.start, end: current.end, bytes: encode('') });
    } else if (current) {
      patches.push({ start: current.start, end: current.end, bytes: encode(lineXml) });
    } else {
      // CT_SectPr order: lnNumType follows pgMar and precedes cols.
      const offset = child(section, 'cols')?.start ?? section.closeStart;
      patches.push({ start: offset, end: offset, bytes: encode(lineXml) });
    }
  }
  if (layout.pageVerticalAlign !== undefined && documentPart[section.openEnd - 2] !== 47) {
    const existing = directChildren(section, WORD, 'vAlign');
    if (existing.length > 1)
      throw new OfficeError('packageInvalid', 'Word section has multiple vertical alignments.');
    const current = existing[0];
    if (layout.pageVerticalAlign === 'top') {
      // `top` is the default; drop the element so the section stays clean.
      if (current) patches.push({ start: current.start, end: current.end, bytes: encode('') });
    } else {
      const markup = `<${name('vAlign')} w:val="${layout.pageVerticalAlign}"/>`;
      if (current) patches.push({ start: current.start, end: current.end, bytes: encode(markup) });
      // CT_SectPr: vAlign is the last property, before the closing tag.
      else
        patches.push({ start: section.closeStart, end: section.closeStart, bytes: encode(markup) });
    }
  }
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** End the section after `command.blockId` and start a new one there.
 *
 * Word splits a section by moving the *preceding* section's `sectPr` into the
 * last paragraph of that section (as the final child of its `pPr`). The next
 * section retains the original section's ending location. Its `w:type` sets
 * how it begins, while the copy preserves how the preceding section began. */
function applySectionBreak(
  documentPart: Uint8Array,
  command: InsertSectionBreakCommand
): Uint8Array {
  const { body, paragraph } = paragraphById(documentPart, command.blockId);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  if (wordText(paragraph) !== command.expectedText)
    throw new OfficeError(
      'textPreconditionFailed',
      'Word section break selection no longer matches its paragraph.'
    );
  // A `sectPr` inside a paragraph is only meaningful for a body-level
  // paragraph. A table cell, content control or text box cannot carry one, so
  // reject those rather than writing a section Word cannot read.
  if (parentOf(body, paragraph) !== body)
    throw new OfficeError(
      'operationUnsupported',
      'Word section breaks must be applied to a body paragraph, not inside a table, content control or text box.'
    );
  const props = child(paragraph, 'pPr');
  if (props && child(props, 'sectPr'))
    throw new OfficeError(
      'operationUnsupported',
      'Word paragraph already ends a section; choose a later paragraph.'
    );
  const prefix = body.prefix;
  const name = (local: string): string => xmlName(prefix, local);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  // A section ends at the first subsequent body paragraph with sectPr, or at
  // the body's trailing sectPr. Never use the last section for an earlier one.
  const section =
    directChildren(body, WORD, 'p')
      .filter((candidate) => candidate.start > paragraph.start)
      .map((candidate) => {
        const properties = child(candidate, 'pPr');
        return properties ? child(properties, 'sectPr') : undefined;
      })
      .find((candidate) => candidate !== undefined) ?? child(body, 'sectPr');
  // Default geometry mirrors packDocx so a document without a section still
  // gains a valid one before it is split.
  const defaultSection =
    `<${name('pgSz')} w:w="11906" w:h="16838"/>` +
    `<${name('pgMar')} w:top="1440" w:right="1800" w:bottom="1440" w:left="1800"/>`;
  // Copy all properties, including the original start type and story references.
  // Updating the original sectPr below then changes only the new boundary.
  const preceding = section
    ? decode(documentPart.subarray(section.start, section.end))
    : `<${name('sectPr')}>${defaultSection}</${name('sectPr')}>`;
  // A self-closing `<w:p/>` has no inner content to hold a `pPr`; expand it into
  // an open/close pair first. Its `openEnd` equals `end`, so appending there
  // would leave the `pPr` dangling outside the paragraph.
  const paragraphSelfClosing = documentPart[paragraph.openEnd - 2] === 47;
  if (paragraphSelfClosing)
    patches.push({
      start: paragraph.openEnd - 2,
      end: paragraph.openEnd,
      bytes: encode(`><${name('pPr')}>${preceding}</${name('pPr')}></${paragraph.rawName}>`)
    });
  // Otherwise `pPr` must be the paragraph's first child, so a new one is opened
  // right after the paragraph's start tag; `sectPr` is last in CT_PPr. A
  // self-closing `<w:pPr/>` is expanded before the section is appended.
  else if (!props)
    patches.push({
      start: paragraph.openEnd,
      end: paragraph.openEnd,
      bytes: encode(`<${name('pPr')}>${preceding}</${name('pPr')}>`)
    });
  else if (documentPart[props.openEnd - 2] === 47)
    patches.push({
      start: props.openEnd - 2,
      end: props.openEnd,
      bytes: encode(`>${preceding}</${props.rawName}>`)
    });
  else patches.push({ start: props.closeStart, end: props.closeStart, bytes: encode(preceding) });
  // The following section describes how the new section begins. `nextPage` is
  // the default, so it is written as the absence of a `w:type` child.
  const typeMarkup =
    command.breakType === 'nextPage' ? '' : `<${name('type')} w:val="${command.breakType}"/>`;
  if (section) {
    const type = child(section, 'type');
    if (type) {
      patches.push(
        ...(typeMarkup
          ? pageAttributePatches(documentPart, type, { val: command.breakType })
          : [{ start: type.start, end: type.end, bytes: encode('') }])
      );
    } else if (typeMarkup) {
      // CT_SectPr puts type after story references and note properties, before
      // page geometry. Expand a self-closing sectPr when necessary.
      if (documentPart[section.openEnd - 2] === 47)
        patches.push({
          start: section.openEnd - 2,
          end: section.openEnd,
          bytes: encode(`>${typeMarkup}</${section.rawName}>`)
        });
      else {
        const beforeType = section.children.filter(
          (node): node is XmlElement =>
            node.kind === 'element' &&
            node.ns === WORD &&
            ['headerReference', 'footerReference', 'footnotePr', 'endnotePr'].includes(
              node.localName
            )
        );
        const offset = beforeType.at(-1)?.end ?? section.openEnd;
        patches.push({ start: offset, end: offset, bytes: encode(typeMarkup) });
      }
    }
  } else {
    patches.push({
      start: body.closeStart,
      end: body.closeStart,
      bytes: encode(`<${name('sectPr')}>${typeMarkup}${defaultSection}</${name('sectPr')}>`)
    });
  }
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** A standalone header/footer story wrapping the supplied paragraph markup. */
function storyXml(story: 'header' | 'footer', paragraphXml: string): string {
  // The story is a standalone part, so it declares its own `w` prefix rather
  // than inheriting the document's; this keeps it valid even for a document
  // that uses a default (unprefixed) Word namespace.
  const n = (local: string): string => `w:${local}`;
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<${n(story === 'footer' ? 'ftr' : 'hdr')} xmlns:w="${WORD}">` +
    paragraphXml +
    `</${n(story === 'footer' ? 'ftr' : 'hdr')}>`
  );
}

function pageNumberParagraphXml(): string {
  // Declare the prefix locally so appending to externally authored stories
  // also works when their Word namespace uses another prefix or a default.
  return (
    `<w:p xmlns:w="${WORD}"><w:pPr><w:jc w:val="center"/></w:pPr>` +
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
    '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
  );
}

function textParagraphXml(text: string): string {
  // Single-line free text centered in the story. Runs carry their own `w:`
  // prefix declaration so appending to externally authored stories works.
  return (
    `<w:p xmlns:w="${WORD}"><w:pPr><w:jc w:val="center"/></w:pPr>` +
    `<w:r><w:t xml:space="preserve">${escapeXmlText(text)}</w:t></w:r></w:p>`
  );
}

/** Append one free-text paragraph to the default header or footer story. */
function applyHeaderFooterText(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  target: 'header' | 'footer',
  text: string
): { document: Uint8Array; parts: Record<string, Uint8Array> } {
  return applyStoryParagraph(archive, documentPart, target, {
    paragraphXml: textParagraphXml(text),
    // Free text always appends (the user may add several header lines).
    alreadyPresent: () => false
  });
}

/** True when the header/footer part already renders an automatic page number. */
const PAGE_FIELD_RUNS =
  '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>';

/** Insert an automatic PAGE field at a caret inside a body paragraph. A caret
 *  inside a run splits it, and the field runs copy that run's rPr so the page
 *  number matches the surrounding text. */
function applyPageField(
  documentPart: Uint8Array,
  command: { blockId: string; at?: number; expectedText: string }
): Uint8Array {
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const { paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has fields, links or embedded objects.');
  const chars = [...wordText(paragraph)];
  if (chars.join('') !== command.expectedText)
    throw new OfficeError(
      'operationInvalid',
      'Word page field position no longer matches expectedText. Inspect the exact paragraph first.'
    );
  const at = command.at ?? chars.length;
  if (at > chars.length)
    throw new OfficeError('operationInvalid', 'Word page field position exceeds its paragraph.');
  let offset = 0;
  for (const node of paragraph.children) {
    if (node.kind !== 'element' || node.ns !== WORD || node.localName !== 'r') continue;
    const runChars = [...wordText(node)];
    const from = offset;
    offset = from + runChars.length;
    if (at < from || at > offset) continue;
    if (!rangeRunCanSplit(node))
      throw new OfficeError(
        'operationUnsupported',
        'The page field position splits a picture or unsupported run content.'
      );
    const open = decode(documentPart.subarray(node.start, node.openEnd));
    const close = decode(documentPart.subarray(node.closeStart, node.end));
    const props = directChildren(node, WORD, 'rPr')[0];
    const rPr = props ? decode(documentPart.subarray(props.start, props.end)) : '';
    const local = at - from;
    // An empty half emits nothing rather than an empty run.
    const half = (slice: string): string =>
      slice === '' ? '' : open + rPr + textParts(slice, node.prefix) + close;
    const markup =
      local === 0
        ? PAGE_FIELD_RUNS + half(runChars.join(''))
        : local === runChars.length
          ? half(runChars.join('')) + PAGE_FIELD_RUNS
          : half(runChars.slice(0, local).join('')) +
            PAGE_FIELD_RUNS +
            half(runChars.slice(local).join(''));
    return applyBytePatches(documentPart, [
      { start: node.start, end: node.end, bytes: encode(markup) }
    ]);
  }
  // No run carried the caret: an empty paragraph, or a caret at the very end
  // after trailing markers. Append before </w:p>.
  return applyBytePatches(documentPart, [
    { start: paragraph.closeStart, end: paragraph.closeStart, bytes: encode(PAGE_FIELD_RUNS) }
  ]);
}

function pageFieldNodes(root: XmlElement): XmlElement[] {
  const result: XmlElement[] = [];
  const stack: Array<{ instruction: string; nodes: XmlElement[] }> = [];
  const isPage = (value: string) => /^\s*PAGE(?:\s|$)/i.test(value);
  const visit = (node: XmlElement): void => {
    if (node.ns === WORD && node.localName === 'fldSimple' && isPage(attribute(node, 'instr'))) {
      result.push(node);
      return;
    }
    if (node.ns === WORD && node.localName === 'fldChar') {
      const type = attribute(node, 'fldCharType');
      if (type === 'begin') stack.push({ instruction: '', nodes: [] });
      for (const field of stack) field.nodes.push(node);
      if (type === 'end') {
        const field = stack.pop();
        if (field && isPage(field.instruction)) result.push(...field.nodes);
      }
      return;
    }
    if (node.ns === WORD && node.localName === 'rPr') return;
    if (node.ns === WORD && node.localName === 'instrText') {
      const field = stack.at(-1);
      if (field) field.instruction += nodeText(node);
    }
    // Record run payloads as whole nodes, preserving their run wrappers and
    // any text before/after the field, including text in the same run.
    if (
      node.ns === WORD &&
      ['instrText', 't', 'tab', 'br', 'cr', 'drawing', 'pict'].includes(node.localName)
    ) {
      for (const field of stack) field.nodes.push(node);
      return;
    }
    for (const item of node.children) if (item.kind === 'element') visit(item);
  };
  visit(root);
  return result.filter(
    (node, index) =>
      !result.some(
        (other, otherIndex) =>
          otherIndex !== index &&
          other.start <= node.start &&
          other.end >= node.end &&
          (other.start !== node.start || other.end !== node.end || otherIndex < index)
      )
  );
}

function storyHasPageField(archive: OoxmlPackage, part: string): boolean {
  return pageFieldNodes(parseXml(archive.part(part))).length > 0;
}

function defaultStoryReference(section: XmlElement, target: 'header' | 'footer') {
  return directChildren(section, WORD, `${target}Reference`).find(
    (reference) => (attribute(reference, 'type') || 'default') === 'default'
  );
}

function finalDefaultStoryReference(body: XmlElement, target: 'header' | 'footer') {
  return wordSections(body)
    .map((section) => defaultStoryReference(section, target))
    .findLast((reference) => reference !== undefined);
}

function removeDefaultPageNumber(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  target: 'header' | 'footer'
) {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const reference = finalDefaultStoryReference(body, target);
  const parts: Record<string, Uint8Array> = {};
  if (!reference) return { document: documentPart, parts };
  const part = relatedWordPart(archive, attr(reference, 'id', WORD_REL) ?? '');
  if (!part) throw new OfficeError('packageInvalid', 'Word header/footer relationship is missing.');
  const content = archive.part(part);
  const story = parseXml(content);
  if (story.ns !== WORD || story.localName !== (target === 'header' ? 'hdr' : 'ftr'))
    throw new OfficeError('packageInvalid', 'Word header/footer root is invalid.');
  let nodes = pageFieldNodes(story);
  const removed = new Set(nodes);
  const hasOtherContent = (node: XmlElement): boolean => {
    if (removed.has(node)) return false;
    if (node.ns !== WORD) return true;
    if (['pPr', 'rPr'].includes(node.localName)) return false;
    if (['p', 'r'].includes(node.localName))
      return node.children.some((item) => item.kind === 'element' && hasOtherContent(item));
    return true;
  };
  walkElements(story, (node) => {
    if (
      node.ns === WORD &&
      node.localName === 'p' &&
      nodes.some((item) => item.start >= node.start && item.end <= node.end) &&
      !hasOtherContent(node)
    ) {
      nodes = nodes.filter((item) => item.start < node.start || item.end > node.end);
      nodes.push(node);
    }
  });
  if (nodes.length)
    parts[part] = applyBytePatches(
      content,
      nodes.map((node) => ({
        start: node.start,
        end: node.end,
        bytes: new Uint8Array()
      }))
    );
  return { document: documentPart, parts };
}

/** Insert a real `PAGE` field into the default header or footer story. Never
 *  overwrites existing content: append a separate centered paragraph to an
 *  existing story, or return unchanged when it already has a PAGE field. */
function applyDefaultPageNumber(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  target: 'header' | 'footer'
): { document: Uint8Array; parts: Record<string, Uint8Array> } {
  return applyStoryParagraph(archive, documentPart, target, {
    paragraphXml: pageNumberParagraphXml(),
    // A story that already renders a page number is left untouched.
    alreadyPresent: (part) => storyHasPageField(archive, part)
  });
}

/** Append one paragraph to the default header/footer story, creating the story,
 *  its sectPr reference, content-type override and relationship when absent.
 *  Shared shell for page numbers and free-text header/footer content; the caller
 *  supplies the paragraph markup and an `alreadyPresent` predicate so a repeated
 *  insert is a no-op. */
function applyStoryParagraph(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  target: 'header' | 'footer',
  insert: { paragraphXml: string; alreadyPresent: (part: string) => boolean }
): { document: Uint8Array; parts: Record<string, Uint8Array> } {
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const prefix = body.prefix;
  const name = (local: string): string => xmlName(prefix, local);
  // Attribute qualifier: a document using the default Word namespace has an
  // empty prefix, so its attributes must be unqualified as well.
  const q = prefix ? `${prefix}:` : '';
  const referenceLocal = target === 'footer' ? 'footerReference' : 'headerReference';
  const section = child(body, 'sectPr');
  const existing = finalDefaultStoryReference(body, target);
  if (existing) {
    const part = relatedWordPart(archive, attr(existing, 'id', WORD_REL) ?? '');
    if (!part)
      throw new OfficeError('packageInvalid', 'Word header/footer relationship is missing.');
    const content = archive.part(part);
    const story = parseXml(content);
    if (story.ns !== WORD || story.localName !== (target === 'header' ? 'hdr' : 'ftr'))
      throw new OfficeError('packageInvalid', 'Word header/footer root is invalid.');
    if (insert.alreadyPresent(part)) return { document: documentPart, parts: {} };
    return {
      document: documentPart,
      parts: { [part]: appendXmlChild(content, story, insert.paragraphXml) }
    };
  }
  const existingRelations = archive.has('word/_rels/document.xml.rels')
    ? new TextDecoder().decode(archive.part('word/_rels/document.xml.rels'))
    : '';
  // Part name and relationship id each pick their own free number: a footer and
  // a header inserted in sequence must not collide on either.
  let partIndex = 1;
  while (archive.has(`word/${target}${partIndex}.xml`)) partIndex += 1;
  let relationIndex = 1;
  while (existingRelations.includes(`Id="rIdOfficePageNumber${relationIndex}"`)) relationIndex += 1;
  const partName = `word/${target}${partIndex}.xml`;
  const relationshipId = `rIdOfficePageNumber${relationIndex}`;
  // `type` is a Word attribute; `id` is a relationship id, so it uses the `r`
  // prefix the document root now declares.
  const storyReference = `<${name(referenceLocal)} ${q}type="default" r:id="${relationshipId}"/>`;
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  // Declare the relationship namespace when the root lacks it; a bare `r:id`
  // would otherwise resolve to nothing and Word reports a corrupt document.
  if (!root.attrs.some((item) => item.rawName === 'xmlns:r'))
    patches.push({
      start: root.start + 1 + root.rawName.length,
      end: root.start + 1 + root.rawName.length,
      bytes: encode(` xmlns:r="${WORD_REL}"`)
    });
  if (!section) {
    // Mirror applyPageLayout's no-section branch: build a section from scratch.
    const markup =
      `<${name('sectPr')}>${storyReference}` +
      `<${name('pgSz')} ${q}w="11906" ${q}h="16838"/>` +
      `<${name('pgMar')} ${q}top="1440" ${q}right="1800" ${q}bottom="1440" ${q}left="1800"/>` +
      `</${name('sectPr')}>`;
    if (documentPart[body.openEnd - 2] === 47) {
      patches.push({
        start: body.openEnd - 2,
        end: body.openEnd,
        bytes: encode(`>${markup}</${body.rawName}>`)
      });
    } else {
      patches.push({ start: body.closeStart, end: body.closeStart, bytes: encode(markup) });
    }
  } else if (documentPart[section.openEnd - 2] === 47) {
    patches.push({
      start: section.openEnd - 2,
      end: section.openEnd,
      bytes: encode(`>${storyReference}</${section.rawName}>`)
    });
  } else {
    // CT_SectPr groups every header/footer reference before footnotePr and
    // pgSz, so append right after the last reference (or at the very start).
    const references = section.children.filter(
      (node): node is XmlElement =>
        node.kind === 'element' &&
        node.ns === WORD &&
        (node.localName === 'headerReference' || node.localName === 'footerReference')
    );
    const offset = references.at(-1)?.end ?? section.openEnd;
    patches.push({ start: offset, end: offset, bytes: encode(storyReference) });
  }
  const updatedDocument =
    patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
  // Register the part in [Content_Types].xml and the document relationships.
  const types = parseXml(archive.part('[Content_Types].xml'));
  if (types.ns !== CONTENT_TYPES || types.localName !== 'Types')
    throw new OfficeError('packageInvalid', 'Word content types root is invalid.');
  const hasOverride = directChildren(types, CONTENT_TYPES, 'Override').some(
    (override) => attr(override, 'PartName') === `/${partName}`
  );
  const contentType = target === 'footer' ? FOOTER_CONTENT_TYPE : HEADER_CONTENT_TYPE;
  const contentTypes = hasOverride
    ? archive.part('[Content_Types].xml')
    : appendXmlChild(
        archive.part('[Content_Types].xml'),
        types,
        `<${xmlName(types.prefix, 'Override')} PartName="/${partName}" ContentType="${contentType}"/>`
      );
  const relationsPart = archive.has('word/_rels/document.xml.rels')
    ? archive.part('word/_rels/document.xml.rels')
    : encode(`<Relationships xmlns="${PACKAGE_REL}"/>`);
  const relations = parseXml(relationsPart);
  const hasRelation = directChildren(relations, PACKAGE_REL, 'Relationship').some(
    (relation) => attr(relation, 'Id') === relationshipId
  );
  const relationshipType = target === 'footer' ? FOOTER_REL : HEADER_REL;
  const updatedRelations = hasRelation
    ? relationsPart
    : appendXmlChild(
        relationsPart,
        relations,
        `<${xmlName(relations.prefix, 'Relationship')} Id="${relationshipId}" Type="${relationshipType}" Target="${posix.relative('word', partName)}"/>`
      );
  return {
    document: updatedDocument,
    parts: {
      [partName]: encode(storyXml(target, insert.paragraphXml)),
      '[Content_Types].xml': contentTypes,
      'word/_rels/document.xml.rels': updatedRelations
    }
  };
}

/** The standalone OOXML note part holding the separator/continuation entries Word
 *  requires plus every footnote or endnote's text, keyed by id. */
function notePartName(kind: 'footnote' | 'endnote'): string {
  return `word/${kind}s.xml`;
}

function noteRootName(kind: 'footnote' | 'endnote'): string {
  return kind === 'footnote' ? 'footnotes' : 'endnotes';
}

/** A fresh note part with the two mandatory separator entries (ids -1 and 0). */
function emptyNotePartXml(kind: 'footnote' | 'endnote'): string {
  const n = (local: string): string => `w:${local}`;
  const root = noteRootName(kind);
  const entry = (type: string, id: number) =>
    `<${n(kind)} ${n('type')}="${type}" ${n('id')}="${id}">` +
    `<${n('p')}><${n('r')}><${n('separator')}/></${n('r')}></${n('p')}></${n(kind)}>`;
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<${n(root)} xmlns:w="${WORD}">` +
    entry('separator', -1) +
    entry('continuationSeparator', 0) +
    `</${n(root)}>`
  );
}

/** Insert a footnote or endnote reference at a paragraph offset and append its
 *  text to word/footnotes.xml (or endnotes.xml), creating that part, its
 *  relationship and content-type override when absent. */
function applyInsertNote(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  command: InsertNoteCommand
): { document: Uint8Array; parts: Record<string, Uint8Array> } {
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const kind = command.type === 'insertFootnote' ? 'footnote' : 'endnote';
  const { paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has protected fields or objects.');
  const partName = notePartName(kind);
  // Read or initialize the note part.
  const existing = archive.has(partName) ? new TextDecoder().decode(archive.part(partName)) : '';
  const noteXml = existing || emptyNotePartXml(kind);
  const noteRoot = parseXml(encode(noteXml));
  const entries = directChildren(noteRoot, WORD, kind);
  // Collect the used ids so a new reference never reuses one (separators use -1/0).
  const usedIds = new Set<number>();
  for (const entry of entries) {
    const id = Number(attr(entry, 'id', WORD));
    if (Number.isSafeInteger(id)) usedIds.add(id);
  }
  let id = 1;
  while (usedIds.has(id)) id += 1;
  const text = command.text;
  // The note body lives in the note part, so its runs use that part's prefix;
  // the reference run lives in the body, so it uses the document's prefix.
  // A document authored with a non-"w" (or default) Word namespace stays valid.
  const notePrefix = (local: string): string => xmlName(noteRoot.prefix, local);
  const noteAttr = noteRoot.prefix ? `${noteRoot.prefix}:` : '';
  const entryMarkup =
    `<${notePrefix(kind)} ${notePrefix('id')}="${id}">` +
    `<${notePrefix('p')}><${notePrefix('pPr')}><${notePrefix('pStyle')} ${noteAttr}val="FootnoteText"/></${notePrefix('pPr')}>` +
    `<${notePrefix('r')}><${notePrefix('rPr')}><${notePrefix('rStyle')} ${noteAttr}val="FootnoteReference"/></${notePrefix('rPr')}><${notePrefix(`${kind}Ref`)}/></${notePrefix('r')}>` +
    `<${notePrefix('r')}><${notePrefix('t')} xml:space="preserve">${escapeXmlText(text)}</${notePrefix('t')}></${notePrefix('r')}></${notePrefix('p')}>` +
    `</${notePrefix(kind)}>`;
  const updatedNotes = appendXmlChild(encode(noteXml), noteRoot, entryMarkup);
  // Place the reference run in the body paragraph at the requested offset.
  const bodyPrefix = (local: string): string => xmlName(paragraph.prefix, local);
  const bodyAttr = paragraph.prefix ? `${paragraph.prefix}:` : '';
  const referenceMarkup =
    `<${bodyPrefix('r')}><${bodyPrefix('rPr')}><${bodyPrefix('rStyle')} ${bodyAttr}val="FootnoteReference"/></${bodyPrefix('rPr')}>` +
    `<${bodyPrefix(`${kind}Reference`)} ${bodyAttr}id="${id}"/></${bodyPrefix('r')}>`;
  const chars = [...wordText(paragraph)].length;
  const at = command.at === undefined ? chars : command.at;
  const updatedDocument = insertWordRunAt(documentPart, paragraph, at, referenceMarkup, (node) =>
    wordText(node)
  );
  // Register the part once (content-type override + relationship).
  const parts: Record<string, Uint8Array> = { [partName]: updatedNotes };
  if (!existing) {
    const types = parseXml(archive.part('[Content_Types].xml'));
    if (types.ns !== CONTENT_TYPES || types.localName !== 'Types')
      throw new OfficeError('packageInvalid', 'Word content types root is invalid.');
    const contentType = kind === 'footnote' ? FOOTNOTE_CONTENT_TYPE : ENDNOTE_CONTENT_TYPE;
    const hasOverride = directChildren(types, CONTENT_TYPES, 'Override').some(
      (override) => attr(override, 'PartName') === `/${partName}`
    );
    if (!hasOverride)
      parts['[Content_Types].xml'] = appendXmlChild(
        archive.part('[Content_Types].xml'),
        types,
        `<${xmlName(types.prefix, 'Override')} PartName="/${partName}" ContentType="${contentType}"/>`
      );
    const existingRelations = archive.has('word/_rels/document.xml.rels')
      ? new TextDecoder().decode(archive.part('word/_rels/document.xml.rels'))
      : '';
    const relationshipId = kind === 'footnote' ? 'rIdOfficeFootnotes' : 'rIdOfficeEndnotes';
    const relationsPart = existingRelations
      ? archive.part('word/_rels/document.xml.rels')
      : encode(`<Relationships xmlns="${PACKAGE_REL}"/>`);
    const relations = parseXml(relationsPart);
    const hasRelation = directChildren(relations, PACKAGE_REL, 'Relationship').some(
      (relation) => attr(relation, 'Id') === relationshipId
    );
    if (!hasRelation)
      parts['word/_rels/document.xml.rels'] = appendXmlChild(
        relationsPart,
        relations,
        `<${xmlName(relations.prefix, 'Relationship')} Id="${relationshipId}" Type="${kind === 'footnote' ? FOOTNOTE_REL : ENDNOTE_REL}" Target="${posix.relative('word', partName)}"/>`
      );
  }
  return { document: updatedDocument, parts };
}

interface WordProperty {
  ns?: string;
  localName: string;
  values?: Record<string, string>;
  remove?: true;
  clearAttrs?: string[];
  /** Nested child properties, such as a paragraph bottom border. */
  children?: WordProperty[];
}

const PARAGRAPH_PROPERTY_ORDER = [
  'pStyle',
  'keepNext',
  'keepLines',
  'pageBreakBefore',
  'widowControl',
  'numPr',
  'pBdr',
  'snapToGrid',
  'wordWrap',
  'overflowPunct',
  'bidi',
  'shd',
  'tabs',
  'spacing',
  'contextualSpacing',
  'ind',
  'mirrorIndents',
  'suppressAutoHyphens',
  'suppressLineNumbers',
  'kinsoku',
  'topLinePunct',
  'adjustRightInd',
  'textAlignment',
  'autoSpaceDE',
  'autoSpaceDN',
  'jc',
  'outlineLvl',
  'rPr',
  'sectPr'
];

const RUN_PROPERTY_ORDER = [
  'rStyle',
  'rFonts',
  'b',
  'bCs',
  'i',
  'iCs',
  'caps',
  'smallCaps',
  'strike',
  'outline',
  'shadow',
  'emboss',
  'imprint',
  'vanish',
  'cs',
  'color',
  'spacing',
  'w',
  'kern',
  'position',
  'sz',
  'szCs',
  'highlight',
  'u',
  'bdr',
  'vertAlign',
  'em',
  'noProof',
  'rtl',
  'webHidden',
  'lang'
];

function escapedWordAttribute(value: string): string {
  return escapeXmlText(value).replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function xmlAncestors(root: XmlElement, target: XmlElement): XmlElement[] {
  const path: XmlElement[] = [root];
  let current = root;
  while (current !== target) {
    const next = current.children.find(
      (node): node is XmlElement =>
        node.kind === 'element' && node.start <= target.start && target.end <= node.end
    );
    if (!next) break;
    path.push(next);
    current = next;
  }
  return path;
}

function resolveWordAttrPrefix(
  ancestors: XmlElement[],
  existing?: XmlElement
): { prefix: string; xmlns?: string } {
  const qualified = existing?.attrs.find((item) => item.ns === WORD && item.rawName.includes(':'));
  if (qualified) return { prefix: qualified.rawName.slice(0, qualified.rawName.indexOf(':')) };
  if (existing?.prefix) return { prefix: existing.prefix };
  const bindings = new Map<string, string>();
  const used = new Set<string>();
  const scope = existing ? [...ancestors, existing] : ancestors;
  for (const element of scope) {
    for (const item of element.attrs) {
      if (item.rawName.startsWith('xmlns:')) bindings.set(item.rawName.slice(6), item.value);
    }
  }
  const container = ancestors.at(-1);
  for (const element of existing
    ? container
      ? [container, existing]
      : [existing]
    : container
      ? [container]
      : []) {
    for (const item of element.attrs) {
      if (!item.rawName.startsWith('xmlns:') && item.rawName.includes(':'))
        used.add(item.rawName.slice(0, item.rawName.indexOf(':')));
    }
  }
  for (const [prefix, uri] of bindings) if (uri === WORD) return { prefix };
  if (container?.prefix && !bindings.has(container.prefix)) return { prefix: container.prefix };
  if (!bindings.has('w') && !used.has('w')) return { prefix: 'w' };
  for (let index = 0; ; index++) {
    const candidate = `w${index}`;
    if (!bindings.has(candidate) && !used.has(candidate))
      return { prefix: candidate, xmlns: candidate };
  }
}

function wordPropertyMarkup(
  prefix: string,
  property: WordProperty,
  attrBinding: { prefix: string; xmlns?: string } = { prefix: prefix || 'w' }
): string {
  if (property.remove || !property.values) return '';
  const name = xmlName(prefix, property.localName);
  const xmlnsDecl = attrBinding.xmlns ? ` xmlns:${attrBinding.xmlns}="${WORD}"` : '';
  const values = Object.entries(property.values)
    .map(([key, value]) => ` ${attrBinding.prefix}:${key}="${escapedWordAttribute(value)}"`)
    .join('');
  if (property.children?.length)
    return `<${name}${xmlnsDecl}${values}>${property.children
      .map((child) => wordPropertyMarkup(prefix, child, { prefix: attrBinding.prefix }))
      .join('')}</${name}>`;
  return `<${name}${xmlnsDecl}${values}/>`;
}

function wordPropertyPatches(
  documentPart: Uint8Array,
  container: XmlElement,
  properties: WordProperty[],
  order: string[],
  ancestors: XmlElement[] = [container]
): Array<{ start: number; end: number; bytes: Uint8Array }> {
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const missing = new Map<number, WordProperty[]>();
  const children = container.children.filter((node): node is XmlElement => node.kind === 'element');
  const containerBinding = resolveWordAttrPrefix(ancestors);
  const rank = (name: string): number => {
    const index = order.indexOf(name);
    return index < 0 ? order.length : index;
  };
  const removedNodes = new Set<XmlElement>();
  for (const property of properties) {
    if (!property.remove) continue;
    for (const node of directChildren(container, property.ns ?? WORD, property.localName)) {
      removedNodes.add(node);
      patches.push({ start: node.start, end: node.end, bytes: new Uint8Array() });
    }
  }
  const remainingChildren = children.filter((node) => !removedNodes.has(node));
  for (const property of properties) {
    if (property.remove) continue;
    const values = property.values ?? {};
    const existing = directChildren(container, property.ns ?? WORD, property.localName)[0];
    if (existing && property.children) {
      // Update only the requested children, preserving other borders and extensions.
      patches.push(
        ...wordPropertyPatches(
          documentPart,
          existing,
          property.children,
          ['top', 'left', 'bottom', 'right', 'between', 'bar'],
          [...ancestors, existing]
        )
      );
    }
    if (existing) {
      const existingBinding = resolveWordAttrPrefix(ancestors, existing);
      const hasClearedAttr =
        property.clearAttrs?.some((name) =>
          existing.attrs.some((item) => item.ns === WORD && item.localName === name)
        ) ?? false;
      if (hasClearedAttr) {
        const cleared = new Set(property.clearAttrs);
        const retained = existing.attrs.filter(
          (item) => !(item.ns === WORD && (cleared.has(item.localName) || item.localName in values))
        );
        const retainedAttrs = retained
          .map((item) => ` ${item.rawName}="${escapedWordAttribute(item.value)}"`)
          .join('');
        const xmlnsDecl = existingBinding.xmlns ? ` xmlns:${existingBinding.xmlns}="${WORD}"` : '';
        const valueAttrs = Object.entries(values)
          .map(
            ([key, value]) => ` ${existingBinding.prefix}:${key}="${escapedWordAttribute(value)}"`
          )
          .join('');
        // Start after `<rawName` so missing-property inserts at `existing.start` never overlap.
        const tagStart = existing.start + 1 + existing.rawName.length;
        const tagClose = documentPart[existing.openEnd - 2] === 47 ? '/>' : '>';
        patches.push({
          start: tagStart,
          end: existing.openEnd,
          bytes: encode(`${retainedAttrs}${xmlnsDecl}${valueAttrs}${tagClose}`)
        });
        continue;
      }
      let additions = existingBinding.xmlns ? ` xmlns:${existingBinding.xmlns}="${WORD}"` : '';
      for (const [key, value] of Object.entries(values)) {
        const attribute = existing.attrs.find((item) => item.ns === WORD && item.localName === key);
        if (attribute) {
          if (attribute.value !== value)
            patches.push({
              start: attribute.valueStart,
              end: attribute.valueEnd,
              bytes: encode(escapedWordAttribute(value))
            });
        } else additions += ` ${existingBinding.prefix}:${key}="${escapedWordAttribute(value)}"`;
      }
      if (
        additions &&
        additions !== (existingBinding.xmlns ? ` xmlns:${existingBinding.xmlns}="${WORD}"` : '')
      ) {
        const offset = insertionOffset(documentPart, existing);
        patches.push({ start: offset, end: offset, bytes: encode(additions) });
      }
    } else {
      const next = remainingChildren.find(
        (node) => node.ns !== WORD || rank(node.localName) > rank(property.localName)
      );
      const offset = next?.start ?? container.closeStart;
      missing.set(offset, [...(missing.get(offset) ?? []), property]);
    }
  }
  if (missing.size === 0) return patches;
  if (documentPart[container.openEnd - 2] === 47) {
    const markup = [...missing.values()]
      .flat()
      .sort((left, right) => rank(left.localName) - rank(right.localName))
      .map((property) => wordPropertyMarkup(container.prefix, property, containerBinding))
      .join('');
    patches.push({
      start: container.openEnd - 2,
      end: container.openEnd,
      bytes: encode(`>${markup}</${container.rawName}>`)
    });
    return patches;
  }
  for (const [offset, entries] of missing) {
    const markup = entries
      .sort((left, right) => rank(left.localName) - rank(right.localName))
      .map((property) => wordPropertyMarkup(container.prefix, property, containerBinding))
      .join('');
    patches.push({ start: offset, end: offset, bytes: encode(markup) });
  }
  return patches;
}

function propertyContainerPatches(
  documentPart: Uint8Array,
  owner: XmlElement,
  containerName: 'pPr' | 'rPr' | 'tcPr' | 'tblPr' | 'trPr',
  properties: WordProperty[],
  order: string[],
  root?: XmlElement
): Array<{ start: number; end: number; bytes: Uint8Array }> {
  if (properties.length === 0) return [];
  const ownerAncestors = root ? xmlAncestors(root, owner) : [owner];
  const existing = child(owner, containerName);
  if (existing)
    return wordPropertyPatches(documentPart, existing, properties, order, [
      ...ownerAncestors,
      existing
    ]);
  const additions = properties.filter((property) => !property.remove);
  if (additions.length === 0) return [];
  const prefix = owner.prefix;
  const container = xmlName(prefix, containerName);
  const rank = (name: string): number => {
    const index = order.indexOf(name);
    return index < 0 ? order.length : index;
  };
  const attrBinding = resolveWordAttrPrefix(ownerAncestors);
  const markup = `<${container}>${[...additions]
    .sort((left, right) => rank(left.localName) - rank(right.localName))
    .map((property) => wordPropertyMarkup(prefix, property, attrBinding))
    .join('')}</${container}>`;
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (documentPart[owner.openEnd - 2] === 47)
    return [
      {
        start: owner.openEnd - 2,
        end: owner.openEnd,
        bytes: encode(`>${markup}</${owner.rawName}>`)
      }
    ];
  return [{ start: owner.openEnd, end: owner.openEnd, bytes: encode(markup) }];
}

function runStyleProperties(
  command: RunStyleFields,
  { stripOverrides = true }: { stripOverrides?: boolean } = {}
): WordProperty[] {
  const properties: WordProperty[] = [];
  const fonts: Record<string, string> = {};
  if (command.fontLatin !== undefined) {
    fonts['ascii'] = command.fontLatin;
    fonts['hAnsi'] = command.fontLatin;
  }
  if (command.fontEa !== undefined) fonts['eastAsia'] = command.fontEa;
  if (Object.keys(fonts).length > 0) properties.push({ localName: 'rFonts', values: fonts });
  for (const [key, name] of [
    ['bold', 'b'],
    ['italic', 'i'],
    ['underline', 'u'],
    ['strike', 'strike']
  ] as const) {
    const value = command[key];
    if (value !== undefined) {
      const values: Record<string, string> = {
        val:
          key === 'underline'
            ? underlineXmlValue(value as boolean | UnderlineStyle)
            : value
              ? '1'
              : '0'
      };
      // The underline colour shares the `w:u` element; `none` restores `auto`.
      if (key === 'underline' && command.underlineColor !== undefined)
        values.color =
          command.underlineColor === 'none'
            ? 'auto'
            : command.underlineColor.slice(1).toUpperCase();
      properties.push({ localName: name, values });
    }
  }
  // A colour set without an explicit underline style keeps the current line and
  // only recolours it; `w:u` defaults its val to single when omitted.
  if (command.underlineColor !== undefined && command.underline === undefined)
    properties.push({
      localName: 'u',
      values: {
        color:
          command.underlineColor === 'none' ? 'auto' : command.underlineColor.slice(1).toUpperCase()
      }
    });
  if (command.strike !== undefined) properties.push({ localName: 'dstrike', values: { val: '0' } });
  if (command.doubleStrike !== undefined) {
    // Single and double strikethrough are mutually exclusive: turning double on
    // clears the single strike, turning it off only removes the double.
    if (command.doubleStrike) properties.push({ localName: 'strike', values: { val: '0' } });
    properties.push({ localName: 'dstrike', values: { val: command.doubleStrike ? '1' : '0' } });
  }
  for (const [key, name] of [
    ['outline', 'outline'],
    ['shadow', 'shadow'],
    ['emboss', 'emboss'],
    ['imprint', 'imprint']
  ] as const) {
    const value = command[key];
    if (value !== undefined)
      properties.push({ localName: name, values: { val: value ? '1' : '0' } });
  }
  if (command.hidden !== undefined)
    properties.push({ localName: 'vanish', values: { val: command.hidden ? '1' : '0' } });
  if (command.noProof !== undefined)
    properties.push({ localName: 'noProof', values: { val: command.noProof ? '1' : '0' } });
  if (command.rtl !== undefined)
    properties.push({ localName: 'rtl', values: { val: command.rtl ? '1' : '0' } });
  if (command.webHidden !== undefined)
    properties.push({ localName: 'webHidden', values: { val: command.webHidden ? '1' : '0' } });
  if (command.caps !== undefined)
    properties.push({ localName: 'caps', values: { val: command.caps ? '1' : '0' } });
  if (command.smallCaps !== undefined)
    properties.push({ localName: 'smallCaps', values: { val: command.smallCaps ? '1' : '0' } });
  if (command.specVanish !== undefined)
    properties.push({ localName: 'specVanish', values: { val: command.specVanish ? '1' : '0' } });
  if (command.complexScript !== undefined)
    properties.push({ localName: 'cs', values: { val: command.complexScript ? '1' : '0' } });
  if (command.highlight !== undefined)
    properties.push({ localName: 'highlight', values: { val: command.highlight } });
  if (command.verticalAlign !== undefined)
    properties.push({ localName: 'vertAlign', values: { val: command.verticalAlign } });
  if (command.emphasisMark !== undefined)
    properties.push({ localName: 'em', values: { val: command.emphasisMark ? 'dot' : 'none' } });
  if (command.fontSizePt !== undefined) {
    const size = String(command.fontSizePt * 2);
    properties.push({ localName: 'sz', values: { val: size } });
    properties.push({ localName: 'szCs', values: { val: size } });
  }
  if (command.textColor !== undefined) {
    // `none` deletes direct `w:color` so the run inherits its style color;
    // explicit formatting edits also strip stale theme overrides and `w14:textFill`.
    if (command.textColor === 'none') properties.push({ localName: 'color', remove: true });
    else
      properties.push({
        localName: 'color',
        values: { val: command.textColor.slice(1) },
        ...(stripOverrides ? { clearAttrs: ['themeColor', 'themeTint', 'themeShade'] } : {})
      });
    if (stripOverrides) properties.push({ ns: WORD14, localName: 'textFill', remove: true });
  }
  if (command.charSpacingPt !== undefined)
    properties.push({
      localName: 'spacing',
      values: { val: String(Math.round(command.charSpacingPt * 20)) }
    });
  if (command.characterScale !== undefined)
    properties.push({ localName: 'w', values: { val: String(command.characterScale) } });
  if (command.positionPt !== undefined)
    properties.push({
      localName: 'position',
      values: { val: String(Math.round(command.positionPt * 2)) }
    });
  if (command.kerningPt !== undefined)
    properties.push({
      localName: 'kern',
      values: { val: String(Math.round(command.kerningPt * 2)) }
    });
  if (command.shading !== undefined) {
    // Word writes character shading as a solid fill with no pattern; `none`
    // clears it by writing an explicit `auto` fill, matching Word's own XML.
    const fill = command.shading === 'none' ? 'auto' : command.shading.slice(1).toUpperCase();
    properties.push({
      localName: 'shd',
      values: { val: 'clear', color: 'auto', fill },
      ...(stripOverrides
        ? {
            clearAttrs: [
              'themeFill',
              'themeFillTint',
              'themeFillShade',
              'themeColor',
              'themeTint',
              'themeShade'
            ]
          }
        : {})
    });
  }
  if (command.characterBorder !== undefined) {
    // A single-line box; false writes `w:val="nil"`, matching Word's own
    // removal, so the run keeps an explicit cleared border instead of none.
    properties.push({
      localName: 'bdr',
      values: command.characterBorder
        ? { val: 'single', sz: '4', space: '1', color: 'auto' }
        : { val: 'nil' }
    });
  }
  return properties;
}

/** A paragraph border element. `horizontal` draws the Word horizontal line as a
 *  single bottom border and `none` clears that bottom border; both leave any
 *  other edges untouched. `box` frames all four edges with a single rule. */
function paragraphBorderProperty(
  border: 'horizontal' | 'box' | 'none',
  color?: string
): WordProperty {
  const rule = {
    val: 'single',
    sz: '6',
    space: '1',
    color: color ? color.replace(/^#/, '').toUpperCase() : 'auto'
  };
  const cleared = { val: 'none', sz: '0', space: '0', color: 'auto' };
  if (border === 'box')
    return {
      localName: 'pBdr',
      values: {},
      children: (['top', 'left', 'bottom', 'right'] as const).map((edge) => ({
        localName: edge,
        values: rule
      }))
    };
  return {
    localName: 'pBdr',
    values: {},
    children: [
      {
        localName: 'bottom',
        values: border === 'horizontal' ? rule : cleared
      }
    ]
  };
}

function paragraphStyleProperties(command: ParagraphStyleCommand): WordProperty[] {
  const properties: WordProperty[] = [];
  if (command.style !== undefined)
    properties.push({ localName: 'pStyle', values: { val: command.style } });
  for (const [key, name] of [
    ['keepNext', 'keepNext'],
    ['keepLines', 'keepLines'],
    ['widowControl', 'widowControl'],
    ['pageBreakBefore', 'pageBreakBefore'],
    ['autoSpaceDE', 'autoSpaceDE'],
    ['autoSpaceDN', 'autoSpaceDN']
  ] as const) {
    const value = command[key];
    if (value !== undefined)
      properties.push({ localName: name, values: { val: value ? '1' : '0' } });
  }
  if (command.contextualSpacing !== undefined)
    properties.push({
      localName: 'contextualSpacing',
      values: { val: command.contextualSpacing ? '1' : '0' }
    });
  if (command.snapToGrid !== undefined)
    properties.push({ localName: 'snapToGrid', values: { val: command.snapToGrid ? '1' : '0' } });
  if (command.border !== undefined)
    properties.push(paragraphBorderProperty(command.border, command.borderColor));
  for (const [key, name] of [
    ['overflowPunct', 'overflowPunct'],
    ['wordWrap', 'wordWrap']
  ] as const) {
    const value = command[key];
    if (value !== undefined)
      properties.push({ localName: name, values: { val: value ? '1' : '0' } });
  }
  if (command.rightToLeft !== undefined)
    properties.push({ localName: 'bidi', values: { val: command.rightToLeft ? '1' : '0' } });
  if (command.paragraphShading !== undefined) {
    const fill =
      command.paragraphShading === 'none'
        ? 'auto'
        : command.paragraphShading.slice(1).toUpperCase();
    properties.push({
      localName: 'shd',
      values: { val: 'clear', color: 'auto', fill }
    });
  }
  if (command.tabStops !== undefined) {
    if (command.tabStops.length === 0) properties.push({ localName: 'tabs', remove: true });
    else
      properties.push({
        localName: 'tabs',
        values: {},
        children: command.tabStops.map((stop) => ({
          localName: 'tab',
          values: {
            val: stop.align,
            pos: String(Math.round(stop.posPt * 20)),
            ...(stop.leader ? { leader: stop.leader } : {})
          }
        }))
      });
  }
  const spacing: Record<string, string> = {};
  if (command.lineSpacingPt !== undefined && command.lineSpacingRule !== undefined) {
    // Fixed spacing uses twips with an exact/atLeast rule; it wins over percent.
    spacing['line'] = String(Math.round(command.lineSpacingPt * 20));
    spacing['lineRule'] = command.lineSpacingRule;
  } else if (command.lineSpacingPercent !== undefined) {
    spacing['line'] = String(Math.trunc(command.lineSpacingPercent * 2.4));
    spacing['lineRule'] = 'auto';
  }
  if (command.spaceBeforePt !== undefined)
    spacing['before'] = String(Math.trunc(command.spaceBeforePt * 20));
  if (command.spaceAfterPt !== undefined)
    spacing['after'] = String(Math.trunc(command.spaceAfterPt * 20));
  // Line-based spacing takes precedence over the twip equivalents in Word, so
  // drop the point attribute whenever the caller switches to lines.
  const clearSpacing: string[] = [];
  if (command.spaceBeforeLines !== undefined) {
    spacing['beforeLines'] = String(Math.round(command.spaceBeforeLines * 100));
    clearSpacing.push('before');
  }
  if (command.spaceAfterLines !== undefined) {
    spacing['afterLines'] = String(Math.round(command.spaceAfterLines * 100));
    clearSpacing.push('after');
  }
  if (Object.keys(spacing).length > 0)
    properties.push({
      localName: 'spacing',
      values: spacing,
      ...(clearSpacing.length ? { clearAttrs: clearSpacing } : {})
    });
  if (
    command.firstLineChars !== undefined ||
    command.leftChars !== undefined ||
    command.rightChars !== undefined ||
    command.hangingChars !== undefined
  ) {
    // firstLineChars and hangingChars are mutually exclusive in OOXML: setting
    // one clears the other so the paragraph keeps a single indent kind.
    const clearAttrs =
      command.hangingChars !== undefined
        ? ['firstLineChars']
        : command.firstLineChars !== undefined
          ? ['hangingChars']
          : undefined;
    properties.push({
      localName: 'ind',
      values: {
        ...(command.firstLineChars !== undefined
          ? { firstLineChars: String(command.firstLineChars * 100) }
          : {}),
        ...(command.hangingChars !== undefined
          ? { hangingChars: String(Math.round(command.hangingChars * 100)) }
          : {}),
        ...(command.leftChars !== undefined
          ? { leftChars: String(Math.round(command.leftChars * 100)) }
          : {}),
        ...(command.rightChars !== undefined
          ? { rightChars: String(Math.round(command.rightChars * 100)) }
          : {})
      },
      ...(clearAttrs ? { clearAttrs } : {})
    });
  }
  if (command.mirrorIndents !== undefined)
    properties.push({
      localName: 'mirrorIndents',
      values: { val: command.mirrorIndents ? '1' : '0' }
    });
  if (command.suppressAutoHyphens !== undefined)
    properties.push({
      localName: 'suppressAutoHyphens',
      values: { val: command.suppressAutoHyphens ? '1' : '0' }
    });
  if (command.suppressLineNumbers !== undefined)
    properties.push({
      localName: 'suppressLineNumbers',
      values: { val: command.suppressLineNumbers ? '1' : '0' }
    });
  if (command.kinsoku !== undefined)
    properties.push({
      localName: 'kinsoku',
      values: { val: command.kinsoku ? '1' : '0' }
    });
  if (command.topLinePunct !== undefined)
    properties.push({
      localName: 'topLinePunct',
      values: { val: command.topLinePunct ? '1' : '0' }
    });
  if (command.adjustRightInd !== undefined)
    properties.push({
      localName: 'adjustRightInd',
      values: { val: command.adjustRightInd ? '1' : '0' }
    });
  if (command.textAlignment !== undefined)
    properties.push({ localName: 'textAlignment', values: { val: command.textAlignment } });
  if (command.outlineLevel !== undefined)
    properties.push({ localName: 'outlineLvl', values: { val: String(command.outlineLevel) } });
  if (command.align !== undefined)
    properties.push({
      localName: 'jc',
      values: { val: command.align === 'justify' ? 'both' : command.align }
    });
  return properties;
}

function paragraphById(
  documentPart: Uint8Array,
  blockId: string
): { root: XmlElement; paragraph: XmlElement; body: XmlElement } {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const paragraph = [...ids.entries()].find(([, id]) => id === blockId)?.[0];
  if (!paragraph) throw new OfficeError('targetMissing', `Word paragraph ${blockId} is missing.`);
  return { root, paragraph, body };
}

// Preserve language/proofing, revision metadata and unknown extensions. Only
// direct visual character properties are cleared; paragraph and drawing XML stay intact.
const CLEAR_RUN_PROPERTIES = new Set([
  'rStyle',
  'rFonts',
  'b',
  'bCs',
  'i',
  'iCs',
  'caps',
  'smallCaps',
  'strike',
  'dstrike',
  'outline',
  'shadow',
  'emboss',
  'imprint',
  'vanish',
  'webHidden',
  'cs',
  'color',
  'spacing',
  'w',
  'kern',
  'position',
  'sz',
  'szCs',
  'highlight',
  'u',
  'effect',
  'bdr',
  'shd',
  'fitText',
  'vertAlign',
  'em'
]);
function clearRunPropertyPatches(properties: XmlElement) {
  return properties.children.flatMap((node) =>
    node.kind === 'element' &&
    ((node.ns === WORD && CLEAR_RUN_PROPERTIES.has(node.localName)) ||
      (node.ns === WORD14 && node.localName === 'textFill'))
      ? [{ start: node.start, end: node.end, bytes: new Uint8Array() }]
      : []
  );
}
function clearRunPatches(run: XmlElement) {
  const props = child(run, 'rPr');
  return props ? clearRunPropertyPatches(props) : [];
}

function applyWholeRunStyle(
  documentPart: Uint8Array,
  blockId: string,
  fields: RunStyleFields
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has fields, links or embedded objects.');
  const properties = runStyleProperties(fields);
  const runs = wordParagraphRuns(paragraph);
  if (fields.clearFormatting) {
    const patches = runs.filter((run) => wordText(run).length > 0).flatMap(clearRunPatches);
    return patches.length ? applyBytePatches(documentPart, patches) : documentPart;
  }
  if (runs.length === 0) {
    const additions = properties.filter((property) => !property.remove);
    if (additions.length === 0) return documentPart;
    const attrBinding = resolveWordAttrPrefix(xmlAncestors(root, paragraph));
    const run = xmlName(paragraph.prefix, 'r');
    const props = xmlName(paragraph.prefix, 'rPr');
    const text = xmlName(paragraph.prefix, 't');
    const markup = `<${run}><${props}>${additions
      .sort(
        (left, right) =>
          RUN_PROPERTY_ORDER.indexOf(left.localName) - RUN_PROPERTY_ORDER.indexOf(right.localName)
      )
      .map((property) => wordPropertyMarkup(paragraph.prefix, property, attrBinding))
      .join('')}</${props}><${text}/></${run}>`;
    const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
    if (documentPart[paragraph.openEnd - 2] === 47)
      return applyBytePatches(documentPart, [
        {
          start: paragraph.openEnd - 2,
          end: paragraph.openEnd,
          bytes: encode(`>${markup}</${paragraph.rawName}>`)
        }
      ]);
    return applyBytePatches(documentPart, [
      { start: paragraph.closeStart, end: paragraph.closeStart, bytes: encode(markup) }
    ]);
  }
  const patches = runs.flatMap((run) =>
    propertyContainerPatches(documentPart, run, 'rPr', properties, RUN_PROPERTY_ORDER, root)
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

function rangeRunCanSplit(run: XmlElement): boolean {
  return run.children.every((node) => {
    if (node.kind === 'text') return node.text.trim() === '';
    if (node.kind !== 'element') return false;
    if (node.ns !== WORD) return false;
    if (node.localName === 'rPr') return true;
    if (node.localName === 't') return node.attrs.every((item) => item.rawName === 'xml:space');
    if (node.localName === 'tab') return node.attrs.length === 0;
    if (node.localName === 'br')
      return node.attrs.every(
        (item) => item.ns === WORD && item.localName === 'type' && item.value === 'textWrapping'
      );
    return false;
  });
}

/** Apply (rubyText string) or remove (rubyText null) a phonetic guide over a
 *  single run of an editable paragraph. A range that does not cover exactly one
 *  whole run, or that overlaps an existing guide, is rejected rather than
 *  risked — a partial rewrite could corrupt the base text. */
function applyRuby(documentPart: Uint8Array, command: SetRubyCommand): Uint8Array {
  if (command.rubyText === null) return applyRemoveRuby(documentPart, command);
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError(
      'operationUnsupported',
      'Paragraph has fields, links, embedded objects or an existing phonetic guide.'
    );
  const value = wordText(paragraph);
  const scalars = [...value];
  const start = command.start;
  const end = start + command.count;
  if (
    command.expectedText !== undefined &&
    scalars.slice(start, end).join('') !== command.expectedText
  )
    throw new OfficeError(
      'operationInvalid',
      'Word phonetic range does not match expectedText. Inspect the exact range before applying.'
    );
  if (end > scalars.length)
    throw new OfficeError('operationInvalid', 'Word phonetic range exceeds its paragraph.');
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const attributes = resolveWordAttrPrefix(xmlAncestors(root, paragraph));
  const name = (local: string): string => xmlName(paragraph.prefix, local);
  const attr = (key: string, value: string): string =>
    ` ${attributes.prefix}:${key}="${escapedWordAttribute(value)}"`;
  // Find the one run whose scalar span is exactly the requested range.
  let cursor = 0;
  let target: XmlElement | undefined;
  for (const run of wordParagraphRuns(paragraph)) {
    const runScalars = [...wordText(run)];
    const from = cursor;
    cursor += runScalars.length;
    if (runScalars.length === 0) continue;
    if (cursor === end && from === start) {
      target = run;
      break;
    }
    if (cursor > start) break;
  }
  if (!target)
    throw new OfficeError(
      'unsupportedFeature',
      'Word phonetic guides must cover exactly one run; select a range inside a single text run.'
    );
  // Keep the run's own properties; rubyBase wraps the original run verbatim.
  const original = decode(documentPart.subarray(target.start, target.end));
  const baseSize = Math.round(Number(runFormat(target)['fontSizePt'] ?? 11) * 2);
  const properties =
    `<${name('rubyAlign')}${attr('val', 'center')}/>` +
    `<${name('hps')}${attr('val', String(Math.max(2, Math.round(baseSize / 2))))}/>` +
    `<${name('hpsRaise')}${attr('val', String(baseSize))}/>` +
    `<${name('hpsBaseText')}${attr('val', String(baseSize))}/>` +
    `<${name('lid')}${attr('val', 'zh-CN')}/>`;
  // The guide must sit inside a run: Word discards a paragraph-level `w:ruby`.
  const markup =
    `<${name('r')} xmlns:${attributes.prefix}="${WORD}"><${name('ruby')}>` +
    `<${name('rubyPr')}>${properties}</${name('rubyPr')}>` +
    `<${name('rt')}><${name('r')}>${textParts(command.rubyText, paragraph.prefix)}</${name('r')}></${name('rt')}>` +
    `<${name('rubyBase')}>${original}</${name('rubyBase')}>` +
    `</${name('ruby')}></${name('r')}>`;
  return applyBytePatches(documentPart, [
    { start: target.start, end: target.end, bytes: encode(markup) }
  ]);
}

/** Unwrap the phonetic guide whose base covers the requested range back to its
 *  base run, restoring editability. Used by the remove path (a ruby paragraph is
 *  not editable, so it cannot rely on editableParagraph). */
function applyRemoveRuby(documentPart: Uint8Array, command: SetRubyCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  const guide = paragraphRuby(paragraph).find(
    ({ start, baseText }) => start === command.start && [...baseText].length === command.count
  );
  if (!guide)
    throw new OfficeError(
      'targetMissing',
      'Word phonetic guide does not cover the requested range.'
    );
  if (command.expectedText !== undefined && guide.baseText !== command.expectedText)
    throw new OfficeError('operationInvalid', 'Word phonetic range does not match expectedText.');
  const { node, parent, base } = guide;
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  // Unwrapped base runs must retain bindings declared on the removed ruby/run containers.
  const bindings = new Map<string, string>();
  for (const element of xmlAncestors(root, base))
    for (const item of element.attrs)
      if (item.rawName === 'xmlns' || item.rawName.startsWith('xmlns:'))
        bindings.set(item.rawName, item.value);
  // Apply insertions locally so byte offsets in the original document remain authoritative.
  const baseBytes = documentPart.subarray(base.openEnd, base.closeStart);
  const localPatches = base.children.flatMap((part) => {
    if (part.kind !== 'element') return [];
    const declarations = [...bindings]
      .filter(([name]) => !part.attrs.some((item) => item.rawName === name))
      .map(([name, value]) => ` ${name}="${escapedWordAttribute(value)}"`)
      .join('');
    const tag = decode(documentPart.subarray(part.start, part.openEnd)).match(/^<[^\s/>]+/)![0];
    const at = part.start - base.openEnd + encode(tag).length;
    return [{ start: at, end: at, bytes: encode(declarations) }];
  });
  const baseMarkup = decode(applyBytePatches(baseBytes, localPatches));
  if (parent.ns === WORD && parent.localName === 'r') {
    const open = decode(documentPart.subarray(parent.start, parent.openEnd));
    const props = child(parent, 'rPr');
    const properties = props ? decode(documentPart.subarray(props.start, props.end)) : '';
    const close = `</${xmlName(parent.prefix, 'r')}>`;
    return applyBytePatches(documentPart, [
      { start: node.start, end: node.end, bytes: encode(close + baseMarkup + open + properties) }
    ]);
  }
  return applyBytePatches(documentPart, [
    { start: node.start, end: node.end, bytes: encode(baseMarkup) }
  ]);
}

function applyRangeRunStyle(documentPart: Uint8Array, command: RunStyleCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has fields, links or embedded objects.');
  const value = wordText(paragraph);
  const scalars = [...value];
  const start = command.start!;
  const end = start + command.count!;
  if (
    command.expectedText !== undefined &&
    scalars.slice(start, end).join('') !== command.expectedText
  )
    throw new OfficeError(
      'operationInvalid',
      'Word formatting range does not match expectedText. Inspect the exact range; for a whole paragraph omit start, count and expectedText.'
    );
  if (end > scalars.length)
    throw new OfficeError('operationInvalid', 'Word run range exceeds its paragraph.');
  const codeUnitStart = scalars.slice(0, start).join('').length;
  const codeUnitEnd = scalars.slice(0, end).join('').length;
  const boundaries = new Set<number>([0, value.length]);
  for (const segment of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(value))
    boundaries.add(segment.index);
  if (!boundaries.has(codeUnitStart) || !boundaries.has(codeUnitEnd))
    throw new OfficeError('unsupportedFeature', 'Word run range splits a grapheme.');
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
  const properties = runStyleProperties(command);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  let cursor = 0;
  let matched = false;
  for (const run of wordParagraphRuns(paragraph)) {
    const runScalars = [...wordText(run)];
    const from = Math.max(0, start - cursor);
    const to = Math.min(runScalars.length, end - cursor);
    cursor += runScalars.length;
    if (from >= to) continue;
    matched = true;
    if (from === 0 && to === runScalars.length) {
      patches.push(
        ...(command.clearFormatting
          ? clearRunPatches(run)
          : propertyContainerPatches(
              documentPart,
              run,
              'rPr',
              properties,
              RUN_PROPERTY_ORDER,
              root
            ))
      );
      continue;
    }
    const runAncestors = xmlAncestors(root, run);
    const originalProps = child(run, 'rPr');
    const localPatches = originalProps
      ? (command.clearFormatting
          ? clearRunPropertyPatches(originalProps)
          : wordPropertyPatches(documentPart, originalProps, properties, RUN_PROPERTY_ORDER, [
              ...runAncestors,
              originalProps
            ])
        ).map((patch) => ({
          ...patch,
          start: patch.start - originalProps.start,
          end: patch.end - originalProps.start
        }))
      : properties.some((property) => !property.remove)
        ? undefined
        : [];
    if (localPatches && localPatches.length === 0) continue;
    if (!rangeRunCanSplit(run))
      throw new OfficeError(
        'unsupportedFeature',
        'Word run has content that cannot be split safely.'
      );
    const propsText = originalProps
      ? decode(documentPart.subarray(originalProps.start, originalProps.end))
      : '';
    let formattedProps: string;
    if (originalProps && localPatches) {
      formattedProps = decode(
        applyBytePatches(
          documentPart.subarray(originalProps.start, originalProps.end),
          localPatches
        )
      );
    } else {
      const additions = properties.filter((property) => !property.remove);
      const name = xmlName(run.prefix, 'rPr');
      const attrBinding = resolveWordAttrPrefix(runAncestors);
      formattedProps = additions.length
        ? `<${name}>${additions
            .sort(
              (left, right) =>
                RUN_PROPERTY_ORDER.indexOf(left.localName) -
                RUN_PROPERTY_ORDER.indexOf(right.localName)
            )
            .map((property) => wordPropertyMarkup(run.prefix, property, attrBinding))
            .join('')}</${name}>`
        : '';
    }
    const open = decode(documentPart.subarray(run.start, run.openEnd));
    const close = decode(documentPart.subarray(run.closeStart, run.end));
    const fragment = (text: string, props: string): string =>
      text === '' ? '' : `${open}${props}${textParts(text, run.prefix)}${close}`;
    const replacement =
      fragment(runScalars.slice(0, from).join(''), propsText) +
      fragment(runScalars.slice(from, to).join(''), formattedProps) +
      fragment(runScalars.slice(to).join(''), propsText);
    patches.push({ start: run.start, end: run.end, bytes: encode(replacement) });
  }
  if (!matched) throw new OfficeError('operationInvalid', 'Word run range has no editable text.');
  return patches.length ? applyBytePatches(documentPart, patches) : documentPart;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false;
  return true;
}

/** Give a paragraph a direct bullet/number list, or drop its direct numbering
 *  (format 'none') so it falls back to the paragraph style. The numbering
 *  definition lives in word/numbering.xml, created or reused by
 *  ensureParagraphNumbering. */
function applyParagraphList(
  archive: OoxmlPackage,
  documentPart: Uint8Array,
  command: SetParagraphListCommand
): { document: Uint8Array; parts: Record<string, Uint8Array> } {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has fields, links or embedded objects.');
  let document = documentPart;
  const parts: Record<string, Uint8Array> = {};
  let properties: WordProperty[];
  if (command.format === 'none') {
    properties = [{ localName: 'numPr', remove: true }];
  } else {
    const ensured = ensureParagraphNumbering(
      archive.replace('word/document.xml', documentPart),
      command.format,
      command.level ?? 0,
      command.restart ?? false
    );
    const numbered = new OoxmlPackage(ensured.content);
    for (const name of numbered.names()) {
      if (name === 'word/document.xml') continue;
      if (!archive.has(name) || !sameBytes(archive.part(name), numbered.part(name)))
        parts[name] = numbered.part(name);
    }
    properties = [
      {
        localName: 'numPr',
        values: {},
        children: [
          { localName: 'ilvl', values: { val: String(command.level ?? 0) } },
          { localName: 'numId', values: { val: String(ensured.numId) } }
        ]
      }
    ];
  }
  const patches = propertyContainerPatches(
    document,
    paragraph,
    'pPr',
    properties,
    PARAGRAPH_PROPERTY_ORDER,
    root
  );
  if (patches.length) document = applyBytePatches(document, patches);
  return { document, parts };
}

/** Add, update or remove the paragraph's inline checkbox content control. The
 *  control keeps an empty `sdtContent`, so the paragraph's text runs (and their
 *  styles) are untouched and the label stays editable. */
function applyTodo(documentPart: Uint8Array, command: SetTodoCommand): Uint8Array {
  const { paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has fields, links or embedded objects.');
  const controls = directChildren(paragraph, WORD, 'sdt').filter(isCheckboxControl);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (!command.present)
    return controls.length
      ? applyBytePatches(
          documentPart,
          controls.map((node) => ({ start: node.start, end: node.end, bytes: new Uint8Array() }))
        )
      : documentPart;
  const checked = command.checked === true;
  if (controls.length) {
    const control = controls[0]!;
    const props = child(control, 'sdtPr')!;
    const checkbox = directChildren(props, WORD14, 'checkbox')[0]!;
    const checkedNode = directChildren(checkbox, WORD14, 'checked')[0];
    if (checkedNode) {
      const existing = checkedNode.attrs.find(
        (item) => item.localName === 'val' && item.ns === WORD14
      );
      if (existing)
        return applyBytePatches(documentPart, [
          { start: existing.valueStart, end: existing.valueEnd, bytes: encode(checked ? '1' : '0') }
        ]);
      const at = checkedNode.openEnd - (documentPart[checkedNode.openEnd - 2] === 47 ? 2 : 1);
      return applyBytePatches(documentPart, [
        { start: at, end: at, bytes: encode(` w14:val="${checked ? '1' : '0'}"`) }
      ]);
    }
    const markup = `<w14:checked w14:val="${checked ? '1' : '0'}"/>`;
    if (documentPart[checkbox.openEnd - 2] === 47)
      return appendXmlChild(documentPart, checkbox, markup);
    return applyBytePatches(documentPart, [
      { start: checkbox.openEnd, end: checkbox.openEnd, bytes: encode(markup) }
    ]);
  }
  const name = (local: string): string => xmlName(paragraph.prefix, local);
  const markup =
    `<${name('sdt')}><${name('sdtPr')}>` +
    `<w14:checkbox><w14:checked w14:val="${checked ? '1' : '0'}"/>` +
    `<w14:checkedState w14:val="2612"/><w14:uncheckedState w14:val="2610"/></w14:checkbox>` +
    `</${name('sdtPr')}><${name('sdtContent')}/></${name('sdt')}>`;
  const firstRun = wordParagraphRuns(paragraph)[0];
  const props = child(paragraph, 'pPr');
  // Empty self-closing paragraphs have no insertion slot inside their tag.
  if (documentPart[paragraph.openEnd - 2] === 47)
    return applyBytePatches(documentPart, [
      {
        start: paragraph.openEnd - 2,
        end: paragraph.openEnd,
        bytes: encode(`>${markup}</${paragraph.rawName}>`)
      }
    ]);
  const at = firstRun?.start ?? props?.end ?? paragraph.openEnd;
  return applyBytePatches(documentPart, [{ start: at, end: at, bytes: encode(markup) }]);
}

function applyParagraphFormatting(
  documentPart: Uint8Array,
  command: ParagraphStyleCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  if (!editableParagraph(paragraph))
    throw new OfficeError('unsupportedFeature', 'Paragraph has fields, links or embedded objects.');
  const properties = paragraphStyleProperties(command);
  const patches = propertyContainerPatches(
    documentPart,
    paragraph,
    'pPr',
    properties,
    PARAGRAPH_PROPERTY_ORDER,
    root
  );
  const withParagraph = patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
  return RUN_STYLE_FIELDS.some((field) => command[field] !== undefined)
    ? applyWholeRunStyle(withParagraph, command.blockId, command)
    : withParagraph;
}

/** CT_TcPr child order; `shd` precedes `vAlign` in the OOXML sequence. */
const TCPR_PROPERTY_ORDER = [
  'cnfStyle',
  'tcW',
  'gridSpan',
  'hMerge',
  'vMerge',
  'tcBorders',
  'shd',
  'noWrap',
  'tcMar',
  'textDirection',
  'tcFitText',
  'vAlign',
  'hideMark',
  'headers',
  'cellIns',
  'cellDel',
  'cellMerge',
  'tcPrChange'
];

/** Set or remove the document page background. `w:background` is the first
 *  child of `w:document`, before `w:body`; the fill is `@w:color`. */
function applyDocumentBackground(
  documentPart: Uint8Array,
  command: SetDocumentBackgroundCommand
): Uint8Array {
  const root = parseXml(documentPart);
  if (root.ns !== WORD || root.localName !== 'document')
    throw new OfficeError('packageInvalid', 'Word document root is invalid.');
  const existing = directChildren(root, WORD, 'background');
  if (existing.length > 1)
    throw new OfficeError('packageInvalid', 'Word document has multiple backgrounds.');
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const current = existing[0];
  if (command.color === 'none') {
    if (!current) return documentPart;
    return applyBytePatches(documentPart, [
      { start: current.start, end: current.end, bytes: new Uint8Array() }
    ]);
  }
  const color = command.color.slice(1).toUpperCase();
  if (current) {
    const colorAttr = current.attrs.find((item) => item.ns === WORD && item.localName === 'color');
    if (colorAttr)
      return applyBytePatches(documentPart, [
        { start: colorAttr.valueStart, end: colorAttr.valueEnd, bytes: encode(color) }
      ]);
    const offset = insertionOffset(documentPart, current);
    const prefix = current.prefix || root.prefix || 'w';
    return applyBytePatches(documentPart, [
      { start: offset, end: offset, bytes: encode(` ${prefix}:color="${color}"`) }
    ]);
  }
  // `w:background` is the first child of `w:document`, before `w:body`.
  const prefix =
    root.prefix ||
    root.attrs
      .find((item) => item.rawName.startsWith('xmlns:') && item.value === WORD)
      ?.rawName.slice(6);
  if (!prefix) throw new OfficeError('packageInvalid', 'Word namespace prefix is missing.');
  const body = child(root, 'body');
  const offset = body ? body.start : root.openEnd;
  const markup = `<${prefix}:background ${prefix}:color="${color}"/>`;
  return applyBytePatches(documentPart, [{ start: offset, end: offset, bytes: encode(markup) }]);
}

function applyTableCellStyle(
  documentPart: Uint8Array,
  command: SetTableCellStyleCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  const cell = parentOf(root, paragraph);
  if (!cell || cell.ns !== WORD || cell.localName !== 'tc')
    throw new OfficeError(
      'operationUnsupported',
      'Table cell style requires a paragraph directly inside a Word table cell.'
    );
  const properties: WordProperty[] = [];
  if (command.background !== undefined) {
    // Word writes cell shading as a clear solid fill; `none` restores the
    // default by removing the direct shading element.
    if (command.background === 'none') properties.push({ localName: 'shd', remove: true });
    else
      properties.push({
        localName: 'shd',
        values: { val: 'clear', color: 'auto', fill: command.background.slice(1).toUpperCase() }
      });
  }
  if (command.verticalAlign !== undefined)
    properties.push({ localName: 'vAlign', values: { val: command.verticalAlign } });
  if (command.hideMark !== undefined)
    properties.push(
      command.hideMark
        ? { localName: 'hideMark', values: { val: '1' } }
        : { localName: 'hideMark', remove: true }
    );
  if (command.fitText !== undefined)
    properties.push(
      command.fitText
        ? { localName: 'tcFitText', values: { val: '1' } }
        : { localName: 'tcFitText', remove: true }
    );
  if (command.widthPt !== undefined)
    properties.push({
      localName: 'tcW',
      values: { w: String(Math.round(command.widthPt * 20)), type: 'dxa' }
    });
  // noWrap is an on/off element; false removes it so the cell wraps again.
  if (command.noWrap === true) properties.push({ localName: 'noWrap', values: { val: '1' } });
  else if (command.noWrap === false) properties.push({ localName: 'noWrap', remove: true });
  if (command.cellMarginPt !== undefined) {
    const twips = String(Math.round(command.cellMarginPt * 20));
    const edge = { w: twips, type: 'dxa' };
    properties.push({
      localName: 'tcMar',
      values: {},
      children: (['top', 'left', 'bottom', 'right'] as const).map((name) => ({
        localName: name,
        values: edge
      }))
    });
  }
  if (command.textDirection !== undefined)
    properties.push({ localName: 'textDirection', values: { val: command.textDirection } });
  if (command.border !== undefined) {
    if (command.border === 'none') properties.push({ localName: 'tcBorders', remove: true });
    else
      properties.push({
        localName: 'tcBorders',
        values: {},
        children: ['top', 'left', 'bottom', 'right'].map((edge) => ({
          localName: edge,
          values: { val: 'single', sz: '4', space: '0', color: 'auto' }
        }))
      });
  }
  const patches = propertyContainerPatches(
    documentPart,
    cell,
    'tcPr',
    properties,
    TCPR_PROPERTY_ORDER,
    root
  );
  // Horizontal alignment is a paragraph property (w:jc), so apply it to every
  // paragraph in the cell.
  if (command.horizontalAlign !== undefined) {
    for (const cellParagraph of directChildren(cell, WORD, 'p'))
      patches.push(
        ...propertyContainerPatches(
          documentPart,
          cellParagraph,
          'pPr',
          [{ localName: 'jc', values: { val: command.horizontalAlign } }],
          PARAGRAPH_PROPERTY_ORDER,
          root
        )
      );
  }
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** CT_TblPr child order; `jc`/`tblInd` follow `tblW`, `shd` and `tblLayout` follow `tblBorders`. */
const TBLPR_PROPERTY_ORDER = [
  'tblStyle',
  'tblpPr',
  'tblOverlap',
  'bidiVisual',
  'tblStyleRowBandSize',
  'tblStyleColBandSize',
  'tblW',
  'jc',
  'tblCellSpacing',
  'tblInd',
  'tblBorders',
  'shd',
  'tblLayout',
  'tblCellMar',
  'tblLook'
];

/** Edge order for a fully framed table (CT_TblBorders sequence). */
const TABLE_BORDER_EDGES = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'] as const;

function applyTableShading(documentPart: Uint8Array, command: SetTableShadingCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table shading requires a paragraph inside a Word table.'
    );
  const properties: WordProperty[] =
    command.background === 'none'
      ? [{ localName: 'shd', remove: true }]
      : [
          {
            localName: 'shd',
            values: { val: 'clear', color: 'auto', fill: command.background.slice(1).toUpperCase() }
          }
        ];
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    properties,
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

function applyTableAutofit(documentPart: Uint8Array, command: SetTableAutofitCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table autofit requires a paragraph inside a Word table.'
    );
  const properties: WordProperty[] = [
    { localName: 'tblLayout', values: { type: command.autofit ? 'autofit' : 'fixed' } }
  ];
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    properties,
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Give every column the same width. The total width comes from tblGrid (or
 *  tblW when the grid widths are missing); each gridCol and each cell's tcW is
 *  rewritten to an equal share, with the remainder folded into the last column
 *  so the sum is exact. A merged cell takes the combined width of its span. */
function applyDistributeTableColumns(
  documentPart: Uint8Array,
  command: DistributeTableColumnsCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Column distribution requires a paragraph inside a Word table.'
    );
  const grid = child(table, 'tblGrid');
  const gridCols = grid ? directChildren(grid, WORD, 'gridCol') : [];
  if (gridCols.length === 0)
    throw new OfficeError(
      'operationUnsupported',
      'The table has no column grid to distribute; set a table width first.'
    );
  const widths = gridCols.map((col) => Number(attribute(col, 'w')));
  const valid = widths.every((width) => Number.isFinite(width) && width > 0);
  const props = child(table, 'tblPr');
  const tblWidth = props ? Number(attribute(child(props, 'tblW') ?? props, 'w')) : NaN;
  const total = valid
    ? widths.reduce((sum, width) => sum + width, 0)
    : Number.isFinite(tblWidth) && tblWidth > 0
      ? tblWidth
      : NaN;
  if (!Number.isFinite(total) || total <= 0)
    throw new OfficeError(
      'operationUnsupported',
      'The table has no usable width to distribute across its columns.'
    );
  const count = gridCols.length;
  const even = Math.floor(total / count);
  const share = Array.from({ length: count }, () => even);
  share[count - 1]! += total - even * count;
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  const setWidth = (element: XmlElement, value: string, createOn: XmlElement) => {
    const w = element.attrs.find((item) => item.ns === WORD && item.localName === 'w');
    if (w) {
      if (w.value !== value)
        patches.push({ start: w.valueStart, end: w.valueEnd, bytes: encode(value) });
      return;
    }
    const offset = insertionOffset(documentPart, createOn);
    patches.push({ start: offset, end: offset, bytes: encode(` w:w="${value}"`) });
  };
  for (const [index, col] of gridCols.entries()) setWidth(col, String(share[index]), col);
  for (const row of directChildren(table, WORD, 'tr')) {
    let column = 0;
    for (const cell of directChildren(row, WORD, 'tc')) {
      const cellProps = child(cell, 'tcPr');
      const span = cellProps
        ? Number(attribute(child(cellProps, 'gridSpan') ?? cellProps, 'val'))
        : 1;
      const spanCount = Number.isSafeInteger(span) && span > 0 ? span : 1;
      let width = 0;
      for (let index = 0; index < spanCount; index += 1) width += share[column + index] ?? 0;
      column += spanCount;
      if (width <= 0) continue;
      const tcW = cellProps ? child(cellProps, 'tcW') : undefined;
      if (tcW) setWidth(tcW, String(width), tcW);
      else if (cellProps) {
        // tcW is the first child of tcPr; insert right after its start tag.
        const markup = `<${xmlName(cell.prefix, 'tcW')} w:w="${width}" w:type="dxa"/>`;
        patches.push({ start: cellProps.openEnd, end: cellProps.openEnd, bytes: encode(markup) });
      } else {
        // No tcPr yet: add one holding the width as the cell's first child.
        const prefix = cell.prefix;
        const markup = `<${xmlName(prefix, 'tcPr')}><${xmlName(prefix, 'tcW')} w:w="${width}" w:type="dxa"/></${xmlName(prefix, 'tcPr')}>`;
        patches.push({ start: cell.openEnd, end: cell.openEnd, bytes: encode(markup) });
      }
    }
  }
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

function applyTableLayout(documentPart: Uint8Array, command: SetTableLayoutCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table layout requires a paragraph inside a Word table.'
    );
  const properties: WordProperty[] = [];
  if (command.align !== undefined)
    properties.push({ localName: 'jc', values: { val: command.align } });
  if (command.indentPt !== undefined) {
    if (command.indentPt === 0) properties.push({ localName: 'tblInd', remove: true });
    else
      properties.push({
        localName: 'tblInd',
        values: { w: String(Math.round(command.indentPt * 20)), type: 'dxa' }
      });
  }
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    properties,
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Frame the Word table that owns `blockId`. Writes tblPr/tblBorders: `box`
 *  draws every edge including the inside rules, `outer` frames the perimeter
 *  only, and `none` removes the direct borders so the table style shows through. */
function applyTableBorders(documentPart: Uint8Array, command: SetTableBordersCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table borders require a paragraph inside a Word table.'
    );
  if (command.border === 'none') {
    const patches = propertyContainerPatches(
      documentPart,
      table,
      'tblPr',
      [{ localName: 'tblBorders', remove: true }],
      TBLPR_PROPERTY_ORDER,
      root
    );
    return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
  }
  const color = command.color ? command.color.slice(1).toUpperCase() : 'auto';
  const edge = { val: 'single', sz: '4', space: '0', color };
  const edges =
    command.border === 'box' ? [...TABLE_BORDER_EDGES] : ['top', 'left', 'bottom', 'right'];
  const property: WordProperty = {
    localName: 'tblBorders',
    values: {},
    children: edges.map((name) => ({ localName: name, values: edge }))
  };
  // Replace the whole element when one exists so a narrower border (box → outer)
  // drops the inside rules; wordPropertyPatches only updates the requested
  // children and would leave the old ones behind.
  const existing = child(child(table, 'tblPr') ?? table, 'tblBorders');
  if (existing) {
    const markup = wordPropertyMarkup(existing.prefix || table.prefix, property);
    const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
    return applyBytePatches(documentPart, [
      { start: existing.start, end: existing.end, bytes: encode(markup) }
    ]);
  }
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    [property],
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Set the preferred width of the Word table that owns `blockId`. Writes
 *  tblPr/tblW: a fixed twip width (dxa), a percentage of the text column (pct),
 *  or auto/full sizing. The grid and cell widths stay untouched. */
function applyTableWidth(documentPart: Uint8Array, command: SetTableWidthCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table width requires a paragraph inside a Word table.'
    );
  // OOXML stores a percentage as fiftieths of a percent (5000 = 100%).
  const values =
    command.widthPt !== undefined
      ? { w: String(Math.round(command.widthPt * 20)), type: 'dxa' }
      : command.percent !== undefined
        ? { w: String(Math.round(command.percent * 50)), type: 'pct' }
        : command.mode === 'full'
          ? { w: '5000', type: 'pct' }
          : { w: '0', type: 'auto' };
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    [{ localName: 'tblW', values }],
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Set the default inner margin of the Word table's cells (tblPr/tblCellMar).
 *  Only the supplied edges change; a 0 removes that edge's direct margin so the
 *  table style's default applies again. Cell-level tcMar still wins per cell. */
function applyTableDefaultCellMargin(
  documentPart: Uint8Array,
  command: SetTableDefaultCellMarginCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table cell margin requires a paragraph inside a Word table.'
    );
  const children: WordProperty[] = [];
  for (const [key, edge] of [
    ['topPt', 'top'],
    ['leftPt', 'left'],
    ['bottomPt', 'bottom'],
    ['rightPt', 'right']
  ] as const) {
    const value = command[key];
    if (value === undefined) continue;
    children.push(
      value === 0
        ? { localName: edge, remove: true }
        : { localName: edge, values: { w: String(Math.round(value * 20)), type: 'dxa' } }
    );
  }
  // propertyContainerPatches edits an existing tblCellMar's requested children
  // in place (keeping the other edges) and creates the element in order when it
  // is absent.
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    [{ localName: 'tblCellMar', values: {}, children }],
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Set one grid column's width on the Word table that owns `blockId`. Writes
 *  w:tblGrid/w:gridCol@w:w; the cell tcW stays as-is so autofit and fixed
 *  layouts both honour the new column width. */
function applyTableColumnWidth(
  documentPart: Uint8Array,
  command: SetTableColumnWidthCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table column width requires a paragraph inside a Word table.'
    );
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const twips = String(Math.round(command.widthPt * 20));
  const grid = child(table, 'tblGrid');
  if (!grid) {
    // A gridless table is malformed, but writing the grid is the safe repair:
    // derive the column count from the widest row so the new width lands.
    const rows = directChildren(table, WORD, 'tr');
    const columnCount = rows.reduce(
      (widest, row) => Math.max(widest, directChildren(row, WORD, 'tc').length),
      0
    );
    if (command.column >= columnCount)
      throw new OfficeError('operationInvalid', 'Word table column is invalid.');
    const prefix = table.prefix || 'w';
    const name = (local: string): string => xmlName(prefix, local);
    const cols = Array.from({ length: columnCount }, (_, index) =>
      index === command.column ? `<${name('gridCol')} w:w="${twips}"/>` : `<${name('gridCol')}/>`
    ).join('');
    const markup = `<${name('tblGrid')}>${cols}</${name('tblGrid')}>`;
    const props = child(table, 'tblPr');
    const offset = props ? props.end : table.openEnd;
    return applyBytePatches(documentPart, [{ start: offset, end: offset, bytes: encode(markup) }]);
  }
  const columns = directChildren(grid, WORD, 'gridCol');
  const column = columns[command.column];
  if (!column) throw new OfficeError('operationInvalid', 'Word table column is invalid.');
  const width = column.attrs.find((item) => item.ns === WORD && item.localName === 'w');
  if (width)
    return applyBytePatches(documentPart, [
      { start: width.valueStart, end: width.valueEnd, bytes: encode(twips) }
    ]);
  const offset = insertionOffset(documentPart, column);
  const prefix = column.prefix || table.prefix || 'w';
  return applyBytePatches(documentPart, [
    { start: offset, end: offset, bytes: encode(` ${prefix}:w="${twips}"`) }
  ]);
}

/** Delete the whole Word table that contains `blockId`, removing every row,
 *  cell and the paragraphs inside them. Refuses when the table sits directly in
 *  another table's cell only if that would leave the cell without a paragraph;
 *  Word always keeps at least one paragraph, so a lone nested table is refused. */
function applyDeleteTable(documentPart: Uint8Array, command: DeleteTableCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table deletion requires a paragraph inside a Word table.'
    );
  // A table directly inside another cell must leave a paragraph behind, so only
  // delete it when the cell holds more than this one table.
  const parent = parentOf(root, table);
  if (parent && parent.ns === WORD && parent.localName === 'tc') {
    const siblings = parent.children.filter(
      (node): node is XmlElement =>
        node.kind === 'element' &&
        node.ns === WORD &&
        (node.localName === 'tbl' || node.localName === 'p')
    );
    if (siblings.length <= 1)
      throw new OfficeError(
        'operationInvalid',
        'Word cell must keep a paragraph; the nested table cannot be the only content.'
      );
  }
  return applyBytePatches(documentPart, [
    { start: table.start, end: table.end, bytes: new Uint8Array() }
  ]);
}

/** CT_TrPr child order; `cantSplit` and `tblHeader` precede `trHeight`. */
const TRPR_PROPERTY_ORDER = [
  'cnfStyle',
  'divId',
  'gridBefore',
  'gridAfter',
  'cantSplit',
  'trHeight',
  'tblHeader',
  'tblCellSpacing',
  'jc',
  'hidden',
  'ins',
  'del',
  'trPrChange'
];

function applyTableRowStyle(
  documentPart: Uint8Array,
  command: SetTableRowStyleCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  const cell = parentOf(root, paragraph);
  const row = cell && parentOf(root, cell);
  if (
    !cell ||
    cell.ns !== WORD ||
    cell.localName !== 'tc' ||
    !row ||
    row.ns !== WORD ||
    row.localName !== 'tr'
  )
    throw new OfficeError(
      'operationUnsupported',
      'Table row style requires a paragraph directly inside a Word table cell.'
    );
  const properties: WordProperty[] = [];
  for (const [key, name] of [
    ['repeatHeader', 'tblHeader'],
    ['cantSplit', 'cantSplit']
  ] as const) {
    const value = command[key];
    if (value !== undefined)
      properties.push({ localName: name, values: { val: value ? '1' : '0' } });
  }
  // w:trHeight carries the row height in twips; @hRule selects auto/atLeast/exact.
  // A 0 height clears the element so the row sizes to its content again.
  if (command.rowHeightPt !== undefined) {
    if (command.rowHeightPt === 0) properties.push({ localName: 'trHeight', remove: true });
    else
      properties.push({
        localName: 'trHeight',
        values: {
          val: String(Math.round(command.rowHeightPt * 20)),
          ...(command.heightRule && command.heightRule !== 'auto'
            ? { hRule: command.heightRule }
            : {})
        }
      });
  }
  const patches = propertyContainerPatches(
    documentPart,
    row,
    'trPr',
    properties,
    TRPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Insert or delete a row or column of the Word table that owns `blockId`.
 *  Column edits need a regular grid (every row's cell count equals the grid
 *  column count); merged or irregular tables are refused rather than corrupted.
 *  A table always keeps at least one row and one column. */
function applyTableStructure(
  documentPart: Uint8Array,
  command:
    | InsertTableRowCommand
    | DeleteTableRowCommand
    | InsertTableColumnCommand
    | DeleteTableColumnCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table structure edits require a paragraph inside a Word table.'
    );
  const grid = child(table, 'tblGrid');
  if (!grid) throw new OfficeError('unsupportedFeature', 'Word table has no column grid.');
  const gridCols = directChildren(grid, WORD, 'gridCol');
  const rows = directChildren(table, WORD, 'tr');
  const cellsOf = rows.map((row) => directChildren(row, WORD, 'tc'));
  if (
    cellsOf.some(
      (cells) =>
        cells.length !== gridCols.length ||
        cells.some((cell) => {
          const props = child(cell, 'tcPr');
          return Boolean(
            props && (child(props, 'vMerge') || child(props, 'gridSpan') || child(props, 'hMerge'))
          );
        })
    )
  )
    throw new OfficeError(
      'unsupportedFeature',
      'Word table has merged or irregular cells; row/column edits need a regular grid.'
    );
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  const prefix = table.prefix;
  const name = (local: string): string => xmlName(prefix, local);
  const widths = gridCols.map((col) => Number(attribute(col, 'w')));
  const regularWidths = widths.filter((width) => Number.isFinite(width) && width > 0);
  const fallbackWidth = regularWidths.length
    ? Math.round(regularWidths.reduce((sum, width) => sum + width, 0) / regularWidths.length)
    : Math.floor(8306 / Math.max(1, gridCols.length));
  const widthAt = (index: number): number =>
    widths[index] && Number.isFinite(widths[index]) ? widths[index]! : fallbackWidth;
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const allocate = paragraphIdAllocator(paragraphIDs(root, body, documentPart));
  const emptyCell = (width: number): string =>
    `<${name('tc')}><${name('tcPr')}><${name('tcW')} w:w="${width}" w:type="dxa"/></${name('tcPr')}>` +
    `${insertedParagraph('', '', allocate(), prefix)}</${name('tc')}>`;

  if (command.type === 'insertTableRow') {
    const at = command.atRow ?? rows.length;
    if (!Number.isInteger(at) || at < 0 || at > rows.length)
      throw new OfficeError('operationInvalid', 'Word table row position is invalid.');
    const markup =
      `<${name('tr')}>` +
      gridCols.map((_, column) => emptyCell(widthAt(column))).join('') +
      `</${name('tr')}>`;
    const offset = at < rows.length ? rows[at]!.start : (rows.at(-1) ?? grid).end;
    return applyBytePatches(documentPart, [{ start: offset, end: offset, bytes: encode(markup) }]);
  }
  if (command.type === 'deleteTableRow') {
    const row = rows[command.row];
    if (!row) throw new OfficeError('operationInvalid', 'Word table row is invalid.');
    if (rows.length <= 1)
      throw new OfficeError('operationInvalid', 'Word table must retain a row.');
    return applyBytePatches(documentPart, [
      { start: row.start, end: row.end, bytes: new Uint8Array() }
    ]);
  }
  // Column edits rewrite the grid and every row in lockstep, so a merged grid
  // (a row whose cell count differs from the column count) must be refused.
  if (command.type === 'insertTableColumn') {
    const at = command.atColumn ?? gridCols.length;
    if (!Number.isInteger(at) || at < 0 || at > gridCols.length)
      throw new OfficeError('operationInvalid', 'Word table column position is invalid.');
    const gridOffset = at < gridCols.length ? gridCols[at]!.start : grid.closeStart;
    const patches = [
      {
        start: gridOffset,
        end: gridOffset,
        bytes: encode(`<${name('gridCol')} w:w="${fallbackWidth}"/>`)
      },
      ...rows.map((row, rowIndex) => {
        const cells = cellsOf[rowIndex]!;
        const offset = at < cells.length ? cells[at]!.start : row.closeStart;
        return { start: offset, end: offset, bytes: encode(emptyCell(fallbackWidth)) };
      })
    ];
    return applyBytePatches(documentPart, patches);
  }
  const column = gridCols[command.column];
  if (!column) throw new OfficeError('operationInvalid', 'Word table column is invalid.');
  if (gridCols.length <= 1)
    throw new OfficeError('operationInvalid', 'Word table must retain a column.');
  return applyBytePatches(documentPart, [
    { start: column.start, end: column.end, bytes: new Uint8Array() },
    ...rows.map((row, rowIndex) => {
      const cell = cellsOf[rowIndex]![command.column]!;
      return { start: cell.start, end: cell.end, bytes: new Uint8Array() };
    })
  ]);
}

/** Split a table into two tables at the row containing blockId. The second
 *  table starts with that row and reuses the source tblPr and tblGrid, so both
 *  halves keep the same widths, style, borders and alignment. The split row
 *  must not be the first row (that would leave the first table empty). */
function applySplitTable(documentPart: Uint8Array, command: SplitTableCommand): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let row: XmlElement | undefined;
  for (let node = parentOf(root, paragraph); node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tr') {
      row = node;
      break;
    }
  }
  if (!row)
    throw new OfficeError(
      'operationUnsupported',
      'Table split requires a paragraph inside a Word table row.'
    );
  let table: XmlElement | undefined;
  for (let node = parentOf(root, row); node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table) throw new OfficeError('operationUnsupported', 'Table split requires a Word table.');
  const rows = directChildren(table, WORD, 'tr');
  const index = rows.indexOf(row);
  if (index < 0)
    throw new OfficeError('operationInvalid', 'The split row does not belong to its table.');
  if (index === 0)
    throw new OfficeError(
      'operationInvalid',
      'The table cannot split before its first row; choose a later row.'
    );
  const source = new TextDecoder('utf-8', { fatal: true }).decode(documentPart);
  const markup = (element: XmlElement): string => source.slice(element.start, element.end);
  const openTag = (element: XmlElement): string => source.slice(element.start, element.openEnd);
  // Keep tblPr and tblGrid verbatim; only the rows are divided. Replace the
  // original content from the split row onward with a close of the first table
  // and a fresh table opening that reuses tblPr/tblGrid. The tail slice keeps
  // every original row (and any interleaved bookmark) verbatim, and the
  // original closing tag then closes the second table.
  const prefix = table.prefix;
  const name = (local: string): string => xmlName(prefix, local);
  const properties = child(table, 'tblPr');
  const grid = child(table, 'tblGrid');
  const head = `${openTag(table)}${properties ? markup(properties) : ''}${grid ? markup(grid) : ''}`;
  const tail = source.slice(row.start, table.closeStart);
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  return applyBytePatches(documentPart, [
    { start: row.start, end: table.closeStart, bytes: encode(`</${name('tbl')}>${head}${tail}`) }
  ]);
}

/** Apply or clear a declared table style on the table that contains blockId.
 *  Only tblPr/tblStyle changes; direct formatting (borders, fills, widths) and
 *  cell content stay. The style id must exist as a table style in this file, so
 *  a mistyped name fails instead of writing a dangling reference. */
function applyTableStyle(
  documentPart: Uint8Array,
  archive: OoxmlPackage,
  command: SetTableStyleCommand
): Uint8Array {
  const { root, paragraph } = paragraphById(documentPart, command.blockId);
  let table: XmlElement | undefined;
  for (let node: XmlElement | undefined = paragraph; node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table style requires a paragraph inside a Word table.'
    );
  if (command.styleId !== '') {
    const part = stylePart(archive);
    const styles = part ? directChildren(parseXml(archive.part(part)), WORD, 'style') : [];
    const declared = styles.some(
      (style) =>
        attribute(style, 'type') === 'table' && attribute(style, 'styleId') === command.styleId
    );
    if (!declared)
      throw new OfficeError(
        'operationInvalid',
        `Word table style ${command.styleId} is not declared in this document.`
      );
  }
  const properties: WordProperty[] =
    command.styleId === ''
      ? [{ localName: 'tblStyle', remove: true }]
      : [{ localName: 'tblStyle', values: { val: command.styleId } }];
  const patches = propertyContainerPatches(
    documentPart,
    table,
    'tblPr',
    properties,
    TBLPR_PROPERTY_ORDER,
    root
  );
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

/** Convert a body-level table to plain paragraphs, replacing the table in
 *  place. Each row becomes a paragraph with its cells joined by the separator,
 *  or each cell its own paragraph with 'paragraph'. Merged cells, nested tables,
 *  embedded objects and multi-paragraph cells are refused so no content or
 *  structure is lost silently. */
function applyConvertTableToText(
  documentPart: Uint8Array,
  command: ConvertTableToTextCommand
): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const named = new Map([...ids].map(([paragraph, id]) => [id, paragraph]));
  const paragraph = named.get(command.blockId);
  if (!paragraph)
    throw new OfficeError('targetMissing', `Word paragraph ${command.blockId} is missing.`);
  let table: XmlElement | undefined;
  for (let node = parentOf(root, paragraph); node; node = parentOf(root, node)) {
    if (node.ns === WORD && node.localName === 'tbl') {
      table = node;
      break;
    }
  }
  if (!table)
    throw new OfficeError(
      'operationUnsupported',
      'Table-to-text requires a paragraph inside a Word table.'
    );
  if (parentOf(body, table) !== body)
    throw new OfficeError(
      'operationUnsupported',
      'Only a body-level table can be converted to text.'
    );
  const separator = command.separator ?? 'tab';
  const separatorChar = separator === 'comma' ? ',' : '\t';
  const allocate = paragraphIdAllocator(ids);
  const prefix = body.prefix;
  const rows = directChildren(table, WORD, 'tr');
  const paragraphs: string[] = [];
  for (const row of rows) {
    const cells = directChildren(row, WORD, 'tc');
    const rowTexts: string[] = [];
    for (const cell of cells) {
      const props = child(cell, 'tcPr');
      if (props && (child(props, 'gridSpan') || child(props, 'vMerge') || child(props, 'hMerge')))
        throw new OfficeError(
          'operationUnsupported',
          'A table with merged cells cannot be converted to text without losing the merge.'
        );
      if (directChildren(cell, WORD, 'tbl').length)
        throw new OfficeError(
          'operationUnsupported',
          'A table that contains a nested table cannot be converted to text.'
        );
      const cellParagraphs = directChildren(cell, WORD, 'p');
      // Only plain text survives; a cell with images, fields or several
      // paragraphs would be reduced unpredictably, so refuse it.
      if (
        cellParagraphs.length !== 1 ||
        !cellParagraphs[0]!.children.every(
          (node) =>
            node.kind === 'text' ||
            (node.kind === 'element' && node.ns === WORD && node.localName === 'pPr') ||
            (node.kind === 'element' &&
              node.ns === WORD &&
              node.localName === 'r' &&
              node.children.every(
                (runNode) =>
                  runNode.kind === 'text' ||
                  (runNode.kind === 'element' &&
                    runNode.ns === WORD &&
                    ['rPr', 't', 'tab', 'br', 'cr', 'noBreakHyphen', 'softHyphen'].includes(
                      runNode.localName
                    ))
              ))
        )
      )
        throw new OfficeError(
          'operationUnsupported',
          'Each table cell must hold exactly one plain paragraph to convert to text.'
        );
      rowTexts.push(wordText(cellParagraphs[0]!));
    }
    if (separator === 'paragraph') for (const text of rowTexts) paragraphs.push(text);
    else paragraphs.push(rowTexts.join(separatorChar));
  }
  const markup = paragraphs.map((text) => insertedParagraph(text, '', allocate(), prefix)).join('');
  return applyBytePatches(documentPart, [
    { start: table.start, end: table.end, bytes: new TextEncoder().encode(markup) }
  ]);
}

interface WordComposeParagraph {
  type: 'paragraph';
  text: string;
  style: string;
  align?: 'left' | 'center' | 'right' | 'justify' | 'distribute';
  bold?: boolean;
  fontSizePt?: number;
}

interface WordComposeTable {
  type: 'table';
  rows: string[][];
}

function validateWordTableRows(rows: unknown[]): asserts rows is string[][] {
  const columns = Array.isArray(rows[0]) ? rows[0].length : 0;
  if (
    !columns ||
    rows.some(
      (row) =>
        !Array.isArray(row) ||
        row.length !== columns ||
        row.some((value) => typeof value !== 'string' || !validWordText(value))
    )
  )
    throw new OfficeError(
      'operationInvalid',
      'Word table rows must be a nonempty rectangular array of string cells.'
    );
  assertDocumentResources(rows.length * columns * 256, 'Word 表格创建');
}

interface WordComposePlan {
  kind: 'docx';
  title: string;
  replaceExisting: boolean;
  pageLayout?: PageLayoutCommand['pageLayout'];
  blocks: Array<WordComposeParagraph | WordComposeTable>;
}

function parseWordComposePlan(raw: unknown): WordComposePlan {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new OfficeError('operationInvalid', 'Word compose plan is invalid.');
  const plan = raw as Record<string, unknown>;
  assertOfficeControlBudget(raw);
  if (
    Object.keys(plan).some(
      (key) => !['kind', 'title', 'replaceExisting', 'pageLayout', 'blocks'].includes(key)
    ) ||
    plan['kind'] !== 'docx' ||
    typeof plan['title'] !== 'string' ||
    plan['title'].trim() === '' ||
    !validWordText(plan['title']) ||
    (plan['replaceExisting'] !== undefined && typeof plan['replaceExisting'] !== 'boolean') ||
    !Array.isArray(plan['blocks']) ||
    plan['blocks'].length < 1
  )
    throw new OfficeError(
      'operationInvalid',
      'Word compose plan requires a bounded title and blocks.'
    );
  let pageLayout: PageLayoutCommand['pageLayout'] | undefined;
  if (plan['pageLayout'] !== undefined)
    pageLayout = (
      textCommands([
        { type: 'setPageLayout', pageLayout: plan['pageLayout'] }
      ])[0] as PageLayoutCommand
    ).pageLayout;
  const blocks: WordComposePlan['blocks'] = [];
  for (const rawBlock of plan['blocks']) {
    if (typeof rawBlock !== 'object' || rawBlock === null || Array.isArray(rawBlock))
      throw new OfficeError('operationInvalid', 'Word compose block is invalid.');
    const block = rawBlock as Record<string, unknown>;
    if (block['type'] === 'paragraph') {
      if (
        Object.keys(block).some(
          (key) => !['type', 'text', 'style', 'align', 'bold', 'fontSizePt'].includes(key)
        ) ||
        (block['text'] !== undefined &&
          (typeof block['text'] !== 'string' || !validWordText(block['text']))) ||
        (block['style'] !== undefined &&
          (typeof block['style'] !== 'string' ||
            [...block['style']].length > 120 ||
            !validWordText(block['style']))) ||
        (block['align'] !== undefined &&
          !['left', 'center', 'right', 'justify', 'distribute'].includes(
            block['align'] as string
          )) ||
        (block['bold'] !== undefined && typeof block['bold'] !== 'boolean') ||
        (block['fontSizePt'] !== undefined &&
          (typeof block['fontSizePt'] !== 'number' ||
            !Number.isFinite(block['fontSizePt']) ||
            block['fontSizePt'] < 1 ||
            block['fontSizePt'] > 400 ||
            !Number.isInteger(block['fontSizePt'] * 2)))
      )
        throw new OfficeError('operationInvalid', 'Word compose paragraph is invalid.');
      const text = (block['text'] as string | undefined) ?? '';
      blocks.push({
        type: 'paragraph',
        text,
        style: (block['style'] as string | undefined) ?? '',
        ...(block['align'] === undefined
          ? {}
          : { align: block['align'] as 'left' | 'center' | 'right' | 'justify' | 'distribute' }),
        ...(block['bold'] === undefined ? {} : { bold: block['bold'] as boolean }),
        ...(block['fontSizePt'] === undefined ? {} : { fontSizePt: block['fontSizePt'] as number })
      });
    } else if (block['type'] === 'table') {
      if (
        Object.keys(block).some((key) => !['type', 'rows'].includes(key)) ||
        !Array.isArray(block['rows'])
      )
        throw new OfficeError(
          'operationInvalid',
          'Word compose table accepts only type and rows: {type:"table",rows:[["Header A","Header B"],["Value A","Value B"]]}. Use nonempty rows with the same number of string cells; do not pass integer rows or a columns field.'
        );
      validateWordTableRows(block['rows']);
      blocks.push({ type: 'table', rows: block['rows'] });
    } else throw new OfficeError('operationInvalid', 'Word compose block type is unsupported.');
  }
  return {
    kind: 'docx',
    title: plan['title'].trim(),
    replaceExisting: (plan['replaceExisting'] as boolean | undefined) ?? false,
    ...(pageLayout === undefined ? {} : { pageLayout }),
    blocks
  };
}

function composedParagraph(block: WordComposeParagraph, id: number, prefix: string): string {
  const name = (local: string): string => xmlName(prefix, local);
  const props: WordProperty[] = [];
  if (block.style) props.push({ localName: 'pStyle', values: { val: block.style } });
  if (block.style === 'Title' || /^Heading[1-6]$/.test(block.style)) {
    props.push({ localName: 'keepNext', values: {} }, { localName: 'keepLines', values: {} });
  }
  props.push({ localName: 'widowControl', values: {} });
  if (block.align)
    props.push({
      localName: 'jc',
      values: { val: block.align === 'justify' ? 'both' : block.align }
    });
  const pPr = props.length
    ? `<${name('pPr')}>${props.map((property) => wordPropertyMarkup(prefix, property)).join('')}</${name('pPr')}>`
    : '';
  const runProps = runStyleProperties({
    ...(block.bold === undefined ? {} : { bold: block.bold }),
    ...(block.fontSizePt === undefined ? {} : { fontSizePt: block.fontSizePt })
  });
  const rPr = runProps.length
    ? `<${name('rPr')}>${runProps
        .sort(
          (left, right) =>
            RUN_PROPERTY_ORDER.indexOf(left.localName) - RUN_PROPERTY_ORDER.indexOf(right.localName)
        )
        .map((property) => wordPropertyMarkup(prefix, property))
        .join('')}</${name('rPr')}>`
    : '';
  const run =
    block.text || rPr
      ? `<${name('r')}>${rPr}${block.text ? textParts(block.text, prefix) : `<${name('t')}/>`}</${name('r')}>`
      : '';
  return `<${name('p')} w14:paraId="${id.toString(16).padStart(8, '0').toUpperCase()}">${pPr}${run}</${name('p')}>`;
}

function composedTable(
  rows: string[][],
  allocate: () => number,
  prefix: string,
  templateWidths: number[],
  design: WordDraftDesign,
  header = true,
  sizingRows = rows
): string {
  const name = (local: string): string => xmlName(prefix, local);
  const available = templateWidths.reduce((total, width) => total + width, 0);
  const layout =
    design.editorial &&
    available >= templateWidths.length * minimumCellWidth &&
    sizingRows.some((row) => row.some(Boolean))
      ? editorialColumns(sizingRows, available)
      : undefined;
  const widths = layout?.widths ?? templateWidths;
  if (widths.some((width) => width < minimumCellWidth))
    throw new OfficeError(
      'operationInvalid',
      `Word 表格每列至少需要容纳 11pt 正文及单元格边距，当前最窄列仅 ${(Math.min(...widths) / 20).toFixed(1)}pt；请改横向页面、减少列数或拆分表格。原文件未修改。`
    );
  const tableStyle = design.tableStyle ? `<${name('tblStyle')} w:val="${design.tableStyle}"/>` : '';
  const borders = design.tableStyle
    ? ''
    : `<${name('tblBorders')}>` +
      ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
        .map((edge) => `<${name(edge)} w:val="single" w:sz="4" w:color="D4DAE2"/>`)
        .join('') +
      `</${name('tblBorders')}>`;
  const margins = design.tableStyle
    ? ''
    : `<${name('tblCellMar')}><${name('top')} w:w="100" w:type="dxa"/><${name('left')} w:w="120" w:type="dxa"/><${name('bottom')} w:w="100" w:type="dxa"/><${name('right')} w:w="120" w:type="dxa"/></${name('tblCellMar')}>`;
  const lines = rows
    .map((values, rowIndex) => {
      const isHeader = header && rowIndex === 0;
      const cells = values
        .map((value, column) => {
          const numeric = layout?.numeric[column];
          const style =
            (isHeader ? design.headerStyle : numeric ? figureStyle : undefined) ??
            design.textStyle ??
            '';
          let paragraph = composedParagraph(
            {
              type: 'paragraph',
              text: value,
              style,
              ...(isHeader && numeric ? { align: 'right' } : {}),
              ...(isHeader && !design.headerStyle ? { bold: true } : {})
            },
            allocate(),
            prefix
          );
          // A source without table paragraph styles must not inherit prose indentation/paragraph gaps.
          if (!style)
            paragraph = paragraph.replace(
              `</${name('pPr')}>`,
              `<${name('spacing')} w:before="0" w:after="0"/><${name('ind')} w:left="0" w:right="0" w:firstLine="0" w:firstLineChars="0"/></${name('pPr')}>`
            );
          return `<${name('tc')}><${name('tcPr')}><${name('tcW')} w:w="${widths[column]}" w:type="dxa"/><${name('vAlign')} w:val="${design.editorial ? 'top' : 'center'}"/></${name('tcPr')}>${paragraph}</${name('tc')}>`;
        })
        .join('');
      return `<${name('tr')}><${name('trPr')}><${name('cantSplit')}/>${isHeader ? `<${name('tblHeader')}/>` : ''}</${name('trPr')}>${cells}</${name('tr')}>`;
    })
    .join('');
  const grid = widths.map((width) => `<${name('gridCol')} w:w="${width}"/>`).join('');
  return `<${name('tbl')}><${name('tblPr')}>${tableStyle}<${name('tblW')} w:w="${widths.reduce((sum, width) => sum + width, 0)}" w:type="dxa"/>${borders}<${name('tblLayout')} w:type="fixed"/>${margins}<${name('tblLook')} w:firstRow="${header ? 1 : 0}" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/></${name('tblPr')}><${name('tblGrid')}>${grid}</${name('tblGrid')}>${lines}</${name('tbl')}>`;
}

function sizeNewTables(
  documentPart: Uint8Array,
  design: WordDraftDesign,
  commands: TextCommand[]
): Uint8Array {
  if (!design.editorial) return documentPart;
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) return documentPart;
  const edits = new Map(commands.map((command) => [command.blockId, command.text]));
  const patches = [];
  for (const table of directChildren(body, WORD, 'tbl')) {
    const grid = child(table, 'tblGrid');
    if (!grid) continue;
    const widths = directChildren(grid, WORD, 'gridCol').map((col) => Number(attribute(col, 'w')));
    const ids = paragraphsUnder(table).map((p) =>
      Number.parseInt(attr(p, 'paraId', WORD14) ?? '', 16)
    );
    if (
      !widths.length ||
      !ids.length ||
      ids.length % widths.length ||
      widths.some((width) => !Number.isSafeInteger(width) || width < minimumCellWidth) ||
      !ids.every((id) => edits.has(`p${id}`))
    )
      continue;
    const rows = Array.from({ length: ids.length / widths.length }, (_, row) =>
      widths.map((_, column) => edits.get(`p${ids[row * widths.length + column]}`)!)
    );
    const blank = rows.map((row) => row.map(() => ''));
    const render = (sizingRows: string[][]) => {
      let index = 0;
      return composedTable(
        blank,
        () => ids[index++]!,
        body.prefix,
        widths,
        design,
        true,
        sizingRows
      );
    };
    // Only size a pristine insertTable on its first complete fill. Any prior edit, custom
    // formatting, merge or foreign XML must survive the ordinary cell-edit path.
    if (new TextDecoder().decode(documentPart.subarray(table.start, table.end)) !== render(blank))
      continue;
    patches.push({
      start: table.start,
      end: table.end,
      bytes: new TextEncoder().encode(render(rows))
    });
  }
  return patches.length ? applyBytePatches(documentPart, patches) : documentPart;
}

interface WordSegment {
  node: XmlElement;
  text: string;
}

interface WordTextRegion {
  segments: WordSegment[];
  insertAt: number;
  prefix: string;
  wrapRun: boolean;
}

function paragraphRegions(paragraph: XmlElement): WordTextRegion[] {
  let current: WordTextRegion = {
    segments: [],
    insertAt: paragraph.closeStart,
    prefix: paragraph.prefix,
    wrapRun: true
  };
  const regions = [current];
  for (const run of wordParagraphRuns(paragraph)) {
    for (const node of run.children) {
      if (node.kind !== 'element' || node.ns !== WORD) continue;
      if (['drawing', 'pict'].includes(node.localName)) {
        if (regions.length === 1 && !current.segments.length) {
          current.insertAt = node.start;
          current.prefix = run.prefix;
          current.wrapRun = false;
        }
        current = { segments: [], insertAt: node.end, prefix: run.prefix, wrapRun: false };
        regions.push(current);
      } else if (['t', 'tab', 'br', 'cr'].includes(node.localName)) {
        current.segments.push({ node, text: wordText(node) });
      }
    }
  }
  return regions;
}

function rangeRegion(regions: WordTextRegion[], start: number, count: number) {
  let offset = 0;
  for (const [index, region] of regions.entries()) {
    const text = region.segments.map((segment) => segment.text).join('');
    const end = offset + [...text].length;
    // A text-only zero-length address at an image boundary inserts after it.
    // setTextSegment is explicit when the intended side is before the image.
    if (
      start >= offset &&
      start + count <= end &&
      (count > 0 || start < end || index === regions.length - 1)
    )
      return { region, offset, text };
    offset = end;
  }
  return;
}

function textParts(text: string, prefix: string): string {
  const name = (local: string): string => (prefix ? `${prefix}:${local}` : local);
  let result = '';
  let plain = '';
  const flush = (): void => {
    if (plain !== '') {
      result += `<${name('t')} xml:space="preserve">${escapeXmlText(plain)}</${name('t')}>`;
      plain = '';
    }
  };
  for (const symbol of text) {
    if (symbol === '\n' || symbol === '\t') {
      flush();
      result += `<${name(symbol === '\n' ? 'br' : 'tab')}/>`;
    } else plain += symbol;
  }
  flush();
  return result || `<${name('t')} xml:space="preserve"></${name('t')}>`;
}

function paragraphTextPatches(
  documentPart: Uint8Array,
  paragraph: XmlElement,
  updatedText: string
): Array<{ start: number; end: number; bytes: Uint8Array }> {
  if (!editableParagraph(paragraph))
    throw new OfficeError(
      'operationUnsupported',
      'Paragraph has fields, links or embedded objects.'
    );
  const before = [...wordText(paragraph)];
  const after = [...updatedText];
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix])
    prefix += 1;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  )
    suffix += 1;
  if (prefix === before.length && prefix === after.length) return [];
  return paragraphRangePatches(
    documentPart,
    paragraph,
    prefix,
    before.length - prefix - suffix,
    after.slice(prefix, after.length - suffix).join('')
  );
}

function paragraphRangePatches(
  documentPart: Uint8Array,
  paragraph: XmlElement,
  start: number,
  count: number,
  text: string
) {
  if (!editableParagraph(paragraph))
    throw new OfficeError(
      'operationUnsupported',
      'Paragraph has protected fields, links or objects.'
    );
  const target = rangeRegion(paragraphRegions(paragraph), start, count);
  if (!target)
    throw new OfficeError(
      'operationUnsupported',
      'Text replacement crosses a picture. Use setTextSegment for each textSegments entry, preserving the image boundaries.'
    );
  const original = [...target.text];
  return regionTextPatches(
    documentPart,
    target.region,
    original.slice(0, start - target.offset).join('') +
      text +
      original.slice(start - target.offset + count).join('')
  );
}

function regionTextPatches(
  _documentPart: Uint8Array,
  region: WordTextRegion,
  updatedText: string
): Array<{ start: number; end: number; bytes: Uint8Array }> {
  const segments = region.segments;
  const before = [...segments.map((segment) => segment.text).join('')];
  const after = [...updatedText];
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix])
    prefix += 1;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  )
    suffix += 1;
  if (prefix === before.length && prefix === after.length) return [];
  const replacement = after.slice(prefix, after.length - suffix).join('');
  const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
  if (segments.length === 0) {
    const wordPrefix = region.prefix;
    const run = wordPrefix ? `${wordPrefix}:r` : 'r';
    const markup = region.wrapRun
      ? `<${run}>${textParts(updatedText, wordPrefix)}</${run}>`
      : textParts(updatedText, wordPrefix);
    return [{ start: region.insertAt, end: region.insertAt, bytes: encode(markup) }];
  }
  const end = before.length - suffix;
  let cursor = 0;
  let inserted = false;
  const patches: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  for (const segment of segments) {
    const runes = [...segment.text];
    const start = cursor;
    const stop = cursor + runes.length;
    cursor = stop;
    if (prefix === end) {
      if (inserted || prefix < start || prefix > stop) continue;
    } else if (stop <= prefix || start >= end) continue;
    const left = Math.max(0, Math.min(runes.length, prefix - start));
    const right = Math.max(0, Math.min(runes.length, end - start));
    const middle = inserted ? '' : replacement;
    inserted = true;
    patches.push({
      start: segment.node.start,
      end: segment.node.end,
      bytes: encode(
        textParts(
          runes.slice(0, left).join('') + middle + runes.slice(right).join(''),
          segment.node.prefix
        )
      )
    });
  }
  if (!inserted)
    throw new OfficeError('operationInvalid', 'Word edit could not find its source span.');
  return patches;
}

function editParagraph(
  documentPart: Uint8Array,
  blockId: string,
  updatedText: string,
  range?: TextCommand
): Uint8Array {
  const root = parseXml(documentPart);
  const body = child(root, 'body');
  if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
  const ids = paragraphIDs(root, body, documentPart);
  const paragraph = [...ids.entries()].find(([, id]) => id === blockId)?.[0];
  if (!paragraph) throw new OfficeError('targetMissing', `Word paragraph ${blockId} is missing.`);
  // Empty self-closing paragraphs have no insertion slot inside their tag.
  if (documentPart[paragraph.openEnd - 2] === 47 && updatedText !== '') {
    const run = xmlName(paragraph.prefix, 'r');
    return applyBytePatches(documentPart, [
      {
        start: paragraph.openEnd - 2,
        end: paragraph.openEnd,
        bytes: new TextEncoder().encode(
          `><${run}>${textParts(updatedText, paragraph.prefix)}</${run}></${paragraph.rawName}>`
        )
      }
    ]);
  }
  const patches = range
    ? paragraphRangePatches(documentPart, paragraph, range.start!, range.count!, range.text)
    : paragraphTextPatches(documentPart, paragraph, updatedText);
  return patches.length > 0 ? applyBytePatches(documentPart, patches) : documentPart;
}

function headerChrome(root: XmlElement): { align?: 'left' | 'center' | 'right'; rule?: true } {
  const paragraph = child(root, 'p');
  const props = paragraph ? child(paragraph, 'pPr') : undefined;
  const jc = props ? child(props, 'jc') : undefined;
  const align = jc ? attribute(jc, 'val') : '';
  const border = props ? child(props, 'pBdr') : undefined;
  const bottom = border ? child(border, 'bottom') : undefined;
  const result: { align?: 'left' | 'center' | 'right'; rule?: true } = {};
  if (align === 'left' || align === 'center' || align === 'right') result.align = align;
  if (bottom && attribute(bottom, 'val') === 'single') result.rule = true;
  return result;
}

function relatedWordPart(archive: OoxmlPackage, id: string): string | undefined {
  if (!archive.has('word/_rels/document.xml.rels')) return undefined;
  const relations = parseXml(archive.part('word/_rels/document.xml.rels'));
  for (const relation of directChildren(relations, PACKAGE_REL, 'Relationship')) {
    if (attr(relation, 'Id') !== id) continue;
    const target = attr(relation, 'Target') ?? '';
    if (target === '' || target.includes('\\') || attr(relation, 'TargetMode') === 'External')
      return undefined;
    const resolved = target.startsWith('/')
      ? posix.normalize(target.slice(1))
      : posix.normalize(posix.join('word', target));
    if (resolved === '..' || resolved.startsWith('../')) return undefined;
    return archive.has(resolved) ? resolved : undefined;
  }
  return undefined;
}

function descendant(root: XmlElement, name: string): XmlElement | undefined {
  if (root.localName === name && root.ns === WORD) return root;
  for (const node of root.children) {
    if (node.kind !== 'element' || node.ns !== WORD) continue;
    const found = descendant(node, name);
    if (found) return found;
  }
  return undefined;
}

function tableStyleNote(style: XmlElement): string | undefined {
  const borders = child(child(style, 'tblPr') ?? style, 'tblBorders');
  const on = (name: string) => {
    const edge = borders ? child(borders, name) : undefined;
    return edge !== undefined && attribute(edge, 'val') === 'single';
  };
  const outer = (['top', 'left', 'bottom', 'right'] as const).filter(on);
  const inside = on('insideH') || on('insideV');
  const notes: string[] = [];
  if (outer.length === 4 && inside) notes.push('全框线');
  else if (outer.length === 4) notes.push('外框');
  else if (on('top') && on('bottom') && outer.length === 2) notes.push('上下边线');
  else if (on('bottom') && outer.length === 1) notes.push('下边线');
  const rows = directChildren(style, WORD, 'tblStylePr');
  const first = rows.find((item) => attribute(item, 'type') === 'firstRow');
  if (first && descendant(first, 'shd')) notes.push('表头填充');
  const headerBottom = first ? descendant(first, 'bottom') : undefined;
  if (headerBottom && attribute(headerBottom, 'val') === 'single') notes.push('表头下边线');
  if (first && descendant(first, 'b') && !notes.some((item) => item.startsWith('表头')))
    notes.push('表头加粗');
  if (rows.some((item) => attribute(item, 'type') === 'band1Horz' && descendant(item, 'shd')))
    notes.push('隔行填色');
  return notes.length > 0 ? notes.join(' ') : undefined;
}

function millimeters(twips: number): string {
  const text = ((twips * 254) / 14400).toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

function sectionView(section: XmlElement): Record<string, unknown> {
  const margins = child(section, 'pgMar');
  const columnsNode = child(section, 'cols');
  const parsed = Number(attribute(columnsNode ?? section, 'num'));
  const columns = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  const edge = (name: string) => {
    const value = margins ? Number(attribute(margins, name)) : NaN;
    return Number.isFinite(value) ? value : undefined;
  };
  const top = edge('top');
  const right = edge('right');
  const bottom = edge('bottom');
  const left = edge('left');
  const cover = child(section, 'titlePg') !== undefined;
  const note = [
    cover ? '封面' : '正文',
    top !== undefined ? `上 ${millimeters(top)} 毫米` : '',
    right !== undefined ? `右 ${millimeters(right)} 毫米` : '',
    bottom !== undefined ? `下 ${millimeters(bottom)} 毫米` : '',
    left !== undefined ? `左 ${millimeters(left)} 毫米` : '',
    `${columns} 栏`
  ]
    .filter((item) => item !== '')
    .join(' ');
  return {
    ...(cover ? { cover: true } : {}),
    columns,
    ...(top !== undefined ? { top } : {}),
    ...(right !== undefined ? { right } : {}),
    ...(bottom !== undefined ? { bottom } : {}),
    ...(left !== undefined ? { left } : {}),
    note
  };
}

/** Read story text and evaluate PAGE at render time instead of using a stale
 * cached field result (or dropping fields that have no cached result). */
function pageStoryParagraphs(root: XmlElement): Array<Record<string, unknown>> {
  const paragraphs: Array<Record<string, unknown>> = [];
  walkElements(root, (paragraph) => {
    if (paragraph.ns !== WORD || paragraph.localName !== 'p') return;
    const runs: Array<{ text: string } | { field: 'page' }> = [];
    const fields: Array<{ instruction: string; result: boolean }> = [];
    const isPage = (instruction: string) => /^\s*PAGE(?:\s|$)/i.test(instruction);
    const visit = (node: XmlElement): void => {
      if (node.ns === WORD) {
        if (node.localName === 'fldSimple' && isPage(attribute(node, 'instr'))) {
          runs.push({ field: 'page' });
          return;
        }
        if (node.localName === 'fldChar') {
          const type = attribute(node, 'fldCharType');
          if (type === 'begin') fields.push({ instruction: '', result: false });
          else if (type === 'separate' || type === 'end') {
            const field = fields.at(-1);
            if (field && !field.result && isPage(field.instruction)) runs.push({ field: 'page' });
            if (field) field.result = true;
            if (type === 'end') fields.pop();
          }
          return;
        }
        if (node.localName === 'instrText') {
          const field = fields.at(-1);
          if (field && !field.result) field.instruction += nodeText(node);
          return;
        }
        if (['t', 'tab', 'br', 'cr'].includes(node.localName)) {
          if (!fields.some((field) => isPage(field.instruction))) {
            runs.push({
              text: node.localName === 't' ? nodeText(node) : node.localName === 'tab' ? '\t' : '\n'
            });
          }
          return;
        }
      }
      for (const item of node.children) if (item.kind === 'element') visit(item);
    };
    visit(paragraph);
    if (runs.length) {
      // headerChrome reads the first paragraph of its argument.
      const chrome = headerChrome({ ...root, children: [paragraph] });
      paragraphs.push({ ...chrome, runs });
    }
  });
  return paragraphs;
}

/** Footnote and endnote text, keyed by the id its reference run points at. The
 *  mandatory separator entries (ids -1 and 0) carry no note text, so they are
 *  skipped. */
function wordNotes(
  archive: OoxmlPackage
): Array<{ id: number; kind: 'footnote' | 'endnote'; text: string }> {
  const notes: Array<{ id: number; kind: 'footnote' | 'endnote'; text: string }> = [];
  for (const kind of ['footnote', 'endnote'] as const) {
    const part = notePartName(kind);
    if (!archive.has(part)) continue;
    const root = parseXml(archive.part(part));
    for (const entry of directChildren(root, WORD, kind)) {
      const id = Number(attr(entry, 'id', WORD));
      if (!Number.isSafeInteger(id) || id < 1) continue;
      // The note body renders a self-referencing <w:footnoteRef/>, which has no
      // text; wordText walks the runs and returns only the visible note text.
      notes.push({ id, kind, text: wordText(entry) });
    }
  }
  return notes;
}

function wordSections(body: XmlElement): XmlElement[] {
  return body.children.flatMap((node) => {
    if (node.kind !== 'element' || node.ns !== WORD) return [];
    if (node.localName === 'sectPr') return [node];
    const props = node.localName === 'p' ? child(node, 'pPr') : undefined;
    const section = props ? child(props, 'sectPr') : undefined;
    return section ? [section] : [];
  });
}

/** Whether settings.xml enables distinct even-page headers (w:evenAndOddHeaders).
 *  The flag is an on/off element; an explicit off or an absent settings part
 *  means even pages share the default header/footer. */
function evenAndOddHeadersFlag(archive: OoxmlPackage): boolean {
  if (!archive.has(DOCX_THEME_SETTINGS)) return false;
  const root = parseXml(archive.part(DOCX_THEME_SETTINGS));
  const element = child(root, 'evenAndOddHeaders');
  if (!element) return false;
  return !['0', 'false', 'off', 'none'].includes(attribute(element, 'val'));
}

function wordPageStories(
  archive: OoxmlPackage,
  sections: XmlElement[],
  evenAndOdd: boolean
): Array<Record<string, unknown>> {
  const inherited: Record<string, Array<Record<string, unknown>>> = {};
  const storyReference = (section: XmlElement, target: 'header' | 'footer', type: string) =>
    directChildren(section, WORD, `${target}Reference`).find(
      (reference) => (attribute(reference, 'type') || 'default') === type
    );
  const storyParagraphs = (reference: XmlElement | undefined) => {
    if (!reference) return undefined;
    const part = relatedWordPart(archive, attr(reference, 'id', WORD_REL) ?? '');
    return part ? pageStoryParagraphs(parseXml(archive.part(part))) : [];
  };
  return sections.map((section) => {
    for (const kind of ['header', 'footer'] as const) {
      const reference = defaultStoryReference(section, kind);
      if (!reference) continue;
      inherited[kind] = storyParagraphs(reference) ?? [];
    }
    // A titlePg section may give its first page its own header and footer; the
    // even-page variants are read only when the document declares them.
    const first: Record<string, Array<Record<string, unknown>>> = {};
    for (const kind of ['header', 'footer'] as const) {
      const paragraphs = storyParagraphs(storyReference(section, kind, 'first'));
      if (paragraphs) first[`first${kind === 'header' ? 'Header' : 'Footer'}`] = paragraphs;
    }
    // An even-page header/footer applies only when settings.xml turns on
    // evenAndOddHeaders; its type="even" references override the default on
    // even pages.
    const even: Record<string, Array<Record<string, unknown>>> = {};
    if (evenAndOdd) {
      for (const kind of ['header', 'footer'] as const) {
        const paragraphs = storyParagraphs(storyReference(section, kind, 'even'));
        if (paragraphs) even[`even${kind === 'header' ? 'Header' : 'Footer'}`] = paragraphs;
      }
    }
    return { ...inherited, ...first, ...even };
  });
}

function docxTemplateProfile(
  archive: OoxmlPackage,
  body: XmlElement,
  scopes?: WeakMap<XmlElement, Map<string, string>>
): Record<string, unknown> {
  const headers: Array<Record<string, unknown>> = [];
  const sections: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const visit = (node: XmlElement): void => {
    for (const childNode of node.children) {
      if (childNode.kind !== 'element' || childNode.ns !== WORD) continue;
      if (childNode.localName === 'headerReference' || childNode.localName === 'footerReference') {
        const id = attr(childNode, 'id', WORD_REL) ?? '';
        const key = `${childNode.localName}:${attribute(childNode, 'type')}:${id}`;
        if (seen.has(key) || headers.length >= 8) continue;
        seen.add(key);
        const part = relatedWordPart(archive, id);
        const parsed = part ? parseXml(archive.part(part)) : undefined;
        // The header/footer is a separate part with its own namespace declarations.
        const text = parsed
          ? wordText(parsed, namespaceScopes(parsed)).replace(/\s+/g, ' ').trim()
          : '';
        const chrome = parsed ? headerChrome(parsed) : {};
        headers.push({
          kind: childNode.localName === 'headerReference' ? 'header' : 'footer',
          type: attribute(childNode, 'type') || 'default',
          text: text.slice(0, 80),
          ...(chrome.align ? { align: chrome.align } : {}),
          ...(chrome.rule ? { rule: true } : {})
        });
      } else if (
        childNode.localName === 'p' ||
        childNode.localName === 'pPr' ||
        childNode.localName === 'sectPr'
      ) {
        if (childNode.localName === 'sectPr' && sections.length < 4)
          sections.push(sectionView(childNode));
        visit(childNode);
      }
    }
  };
  visit(body);
  const numbering: Array<Record<string, unknown>> = [];
  if (archive.has('word/numbering.xml')) {
    const root = parseXml(archive.part('word/numbering.xml'));
    const abstracts = new Map<string, XmlElement>();
    for (const item of directChildren(root, WORD, 'abstractNum'))
      abstracts.set(attribute(item, 'abstractNumId'), item);
    for (const item of directChildren(root, WORD, 'num')) {
      if (numbering.length >= 8) break;
      const abstract = abstracts.get(attribute(child(item, 'abstractNumId') ?? item, 'val'));
      if (!abstract) continue;
      numbering.push({
        numId: attribute(item, 'numId'),
        levels: directChildren(abstract, WORD, 'lvl')
          .slice(0, 9)
          .map((level) => ({
            level: Number(attribute(level, 'ilvl')),
            format: attribute(child(level, 'numFmt') ?? level, 'val'),
            text: attribute(child(level, 'lvlText') ?? level, 'val')
          }))
      });
    }
  }
  const cover: Array<Record<string, unknown>> = [];
  let coverSection = false;
  for (const node of body.children) {
    if (node.kind !== 'element' || node.ns !== WORD || node.localName !== 'p') continue;
    const props = child(node, 'pPr');
    if (props && directChildren(props, WORD, 'sectPr').length) {
      coverSection = true;
      break;
    }
    if (cover.length >= 12) break;
    const style = props ? child(props, 'pStyle') : undefined;
    cover.push({
      style: style ? attribute(style, 'val') : '',
      text: wordText(node, scopes).slice(0, 80)
    });
  }
  const tableStyles: Array<Record<string, unknown>> = [];
  const stylesPart = stylePart(archive);
  if (stylesPart) {
    const styles = parseXml(archive.part(stylesPart));
    for (const style of directChildren(styles, WORD, 'style')) {
      if (attribute(style, 'type') !== 'table' || tableStyles.length >= 8) continue;
      const id = attribute(style, 'styleId');
      if (!id) continue;
      const note = tableStyleNote(style);
      tableStyles.push({
        styleId: id,
        name: attribute(child(style, 'name') ?? style, 'val') || id,
        ...(note ? { note } : {})
      });
    }
  }
  return {
    headers,
    numbering,
    ...(coverSection ? { cover } : {}),
    tableStyles,
    sections
  };
}

export function summarizeWordHumanEdits(before?: Uint8Array, after?: Uint8Array) {
  return createEditSummary(before, after, (before, after, add) => {
    for (const bytes of [before, after]) {
      const main = parseZip(bytes).entries.find((entry) => entry.name === 'word/document.xml');
      if (!main || main.uncompressedSize > OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT) return true;
    }
    const old = stableWordParagraphs(before);
    const current = stableWordParagraphs(after);
    if (!old.size || !current.size) return true;
    let partial = false;
    for (const blockId of new Set([...current.keys(), ...old.keys()])) {
      const prior = old.get(blockId)?.text;
      const next = current.get(blockId)?.text;
      if (prior === next) continue;
      const left = Array.from(prior ?? '');
      const right = Array.from(next ?? '');
      let offset = 0;
      while (offset < left.length && left[offset] === right[offset]) offset++;
      const excerpt = (text: string[]) => {
        if (text.length <= 240) return text.join('');
        partial = true;
        const start = Math.max(0, Math.min(offset - 60, text.length - 240));
        return (
          (start ? '…' : '') +
          text.slice(start, start + 240).join('') +
          (start + 240 < text.length ? '…' : '')
        );
      };
      if (
        !add({
          blockId,
          kind: prior === undefined ? 'inserted' : next === undefined ? 'deleted' : 'edited',
          ...(prior !== undefined ? { before: excerpt(left) } : {}),
          ...(next !== undefined ? { after: excerpt(right) } : {})
        })
      )
        return true;
    }
    return partial;
  });
}

export class DocxFormatEngine {
  capabilities(): Record<string, unknown> {
    return {
      format: 'docx',
      protocolVersion: 'office.commands.v1',
      templates: ['blank', 'report', 'minutes'],
      commands: [
        'insertImage',
        'replaceImage',
        'setImageProperties',
        'deleteImage',
        'setTextBody',
        'setTextSegment',
        'replaceTextRange',
        'replaceAllText',
        'insertParagraph',
        'insertColumnBreak',
        'setTodo',
        'setDocumentBackground',
        'insertShape',
        'insertTextBox',
        'splitParagraph',
        'insertSectionBreak',
        'deleteParagraph',
        'deleteParagraphRange',
        'replaceParagraphRange',
        'insertTable',
        'deleteTable',
        'setTableCellStyle',
        'setTableShading',
        'setTableAutofit',
        'distributeTableColumns',
        'setTableLayout',
        'setTableColumnWidth',
        'setTableRowStyle',
        'insertTableRow',
        'deleteTableRow',
        'insertTableColumn',
        'deleteTableColumn',

        'splitTable',

        'setTableStyle',
        'setTableBorders',
        'setTableWidth',
        'setTableDefaultCellMargin',
        'convertTableToText',
        'insertCaption',
        'insertTableOfContents',
        'updateTableOfContents',
        'insertPageNumber',
        'removePageNumber',
        'insertHeaderFooter',
        'insertPageField',
        'insertFootnote',
        'insertEndnote',
        'setPageLayout',
        'setParagraphStyle',
        'setParagraphList',
        'setHyperlink',
        'setBookmark',
        'setRunStyle',
        'setRuby'
      ],
      commandSchemas: {
        ...WORD_IMAGE_SCHEMAS,
        insertColumnBreak: {
          type: 'object',
          required: ['type'],
          additionalProperties: false,
          description:
            'Insert a column break so following text starts in the next text column. It only changes layout when the section has more than one column (setPageLayout columns). The break is its own paragraph, so surrounding text stays editable.',
          properties: {
            type: { const: 'insertColumnBreak' },
            afterBlockId: {
              type: 'string',
              pattern: '^(?:p[1-9]\\d{0,9})?$',
              description:
                'Insert after this body paragraph; omit to append before the trailing section.'
            }
          }
        },
        setTodo: {
          type: 'object',
          required: ['type', 'blockId', 'present'],
          additionalProperties: false,
          description:
            'Add or remove an inline checkbox (待办事项) content control on a paragraph, or toggle its checked state. present=true adds the checkbox (keeping an existing one) and checked sets its state; present=false removes it. The checkbox is a native w:sdt control with no text, so the paragraph text stays editable.',
          properties: {
            type: { const: 'setTodo' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            present: { type: 'boolean' },
            checked: { type: 'boolean' }
          }
        },
        setDocumentBackground: {
          type: 'object',
          required: ['type', 'color'],
          additionalProperties: false,
          description:
            'Set the whole document page background fill (w:background@color). color is #RRGGBB, or none to remove the background.',
          properties: {
            type: { const: 'setDocumentBackground' },
            color: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' }
          }
        },
        insertShape: {
          type: 'object',
          required: ['type', 'preset', 'widthPt', 'heightPt'],
          additionalProperties: false,
          description:
            'Insert a DrawingML preset shape as its own object paragraph. preset must be a kernel DRAWING_KINDS value (rect, roundRect, ellipse, triangle, …). The shape carries no text, so the surrounding paragraphs keep their offsets and stay editable; it renders read-only.',
          properties: {
            type: { const: 'insertShape' },
            afterBlockId: {
              type: 'string',
              pattern: '^(?:p[1-9]\\d{0,9})?$',
              description:
                'Insert after this body paragraph; omit to append before the trailing section.'
            },
            preset: {
              type: 'string',
              enum: [...DRAWING_KINDS]
            },
            widthPt: { type: 'number', minimum: 1, maximum: 1440 },
            heightPt: { type: 'number', minimum: 1, maximum: 1440 }
          }
        },
        insertTextBox: {
          type: 'object',
          required: ['type', 'widthPt', 'heightPt', 'text'],
          additionalProperties: false,
          description:
            'Insert a text box as its own object paragraph. The text lives in a nested story (w:txbxContent) that never enters the body text or character offsets, so surrounding paragraphs keep their offsets and stay editable. The box renders read-only from block.textBoxes.',
          properties: {
            type: { const: 'insertTextBox' },
            afterBlockId: {
              type: 'string',
              pattern: '^(?:p[1-9]\\d{0,9})?$',
              description:
                'Insert after this body paragraph; omit to append before the trailing section.'
            },
            widthPt: { type: 'number', minimum: 1, maximum: 1440 },
            heightPt: { type: 'number', minimum: 1, maximum: 1440 },
            text: {
              type: 'string',
              minLength: 1,
              maxLength: 1024,
              description: 'The text box contents; a single paragraph of body text.'
            }
          }
        },
        insertSectionBreak: {
          type: 'object',
          required: ['type', 'blockId', 'expectedText', 'breakType'],
          additionalProperties: false,
          description:
            'End the current section after blockId; the following paragraph starts the new section. A section break is a paragraph-level property, so it cannot fall mid-paragraph. breakType is nextPage (default), continuous, evenPage or oddPage. expectedText is the full current paragraph text and is checked before any change. The paragraph must be a body paragraph (not inside a table, content control or text box) and must not already end a section.',
          properties: {
            type: { const: 'insertSectionBreak' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            expectedText: { type: 'string' },
            breakType: { type: 'string', enum: ['nextPage', 'continuous', 'evenPage', 'oddPage'] }
          }
        },
        removePageNumber: {
          type: 'object',
          required: ['type', 'target'],
          additionalProperties: false,
          description:
            'Remove automatic PAGE fields from the default header or footer while preserving other story content and relationships. Repeated removal is a no-op.',
          properties: {
            type: { const: 'removePageNumber' },
            target: { type: 'string', enum: ['header', 'footer'] }
          }
        },
        insertPageNumber: {
          type: 'object',
          required: ['type', 'target'],
          additionalProperties: false,
          description:
            'Insert an automatic PAGE field into a centered header or footer paragraph (target "header" or "footer"). Existing story content is preserved and the page number is appended. A second call on a story that already has a PAGE field is a no-op.',
          properties: {
            type: { const: 'insertPageNumber' },
            target: { type: 'string', enum: ['header', 'footer'] }
          }
        },
        insertHeaderFooter: {
          type: 'object',
          required: ['type', 'target', 'text'],
          additionalProperties: false,
          description:
            'Append a centered free-text paragraph to the default header or footer story (target "header" or "footer"). Existing story content is preserved; each call adds a line, so the document keeps the text editable and repeatable.',
          properties: {
            type: { const: 'insertHeaderFooter' },
            target: { type: 'string', enum: ['header', 'footer'] },
            text: { type: 'string', minLength: 1, maxLength: 1024 }
          }
        },
        insertPageField: {
          type: 'object',
          required: ['type', 'blockId', 'expectedText'],
          additionalProperties: false,
          description:
            'Insert an automatic PAGE field at a caret in a body paragraph, like Word\'s "Page Number > Current Position". at is the caret offset in Unicode scalars (omit for the paragraph end); expectedText is the full current paragraph text and is checked before any change. The field adds no text of its own, so existing offsets stay valid.',
          properties: {
            type: { const: 'insertPageField' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            at: { type: 'integer', minimum: 0 },
            expectedText: { type: 'string' }
          }
        },
        insertFootnote: {
          type: 'object',
          required: ['type', 'blockId', 'text'],
          additionalProperties: false,
          description:
            'Insert a footnote reference into a body paragraph and store its text at the bottom of the page. at is an optional scalar offset in the paragraph text (default the paragraph end). The paragraph must be an editable body paragraph.',
          properties: {
            type: { const: 'insertFootnote' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            at: { type: 'integer', minimum: 0 },
            text: { type: 'string', minLength: 1, maxLength: 1024 }
          }
        },
        insertEndnote: {
          type: 'object',
          required: ['type', 'blockId', 'text'],
          additionalProperties: false,
          description:
            'Insert an endnote reference into a body paragraph and store its text in the endnotes part. Same fields as insertFootnote; the note is rendered at the document end.',
          properties: {
            type: { const: 'insertEndnote' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            at: { type: 'integer', minimum: 0 },
            text: { type: 'string', minLength: 1, maxLength: 1024 }
          }
        },
        setPageLayout: {
          type: 'object',
          required: ['type', 'pageLayout'],
          additionalProperties: false,
          description:
            'Update section page size, orientation, margins (points), header/footer distances, gutter, columns, line grid, page numbering, line numbering, page border and vertical text alignment. Supply either pageSize ("A4" or "Letter") or both widthPt and heightPt (7.2–1584 pt, 0.1–22 in), never both. Margins, headerDistancePt and footerDistancePt must be 0–288 pt and margins must leave more than 36 pt of content width and height. Dimensions are swapped when needed to match orientation. gutterPt adds a binding allowance to the inner margin (0–288 pt; 0 clears it). columnSpacePt is the gap between text columns (0–3168 pt). lineGridPt sets the document line grid pitch in points (0 removes the grid). pageNumberFormat sets the PAGE field format (decimal, upperRoman, lowerRoman, upperLetter, lowerLetter); pageNumberStart sets the first page number (1–32767). lineNumbers=true numbers every line of the section; lineNumberRestart picks where the count resets (newPage, newSection, continuous). pageBorder="box" frames the whole page; "none" removes it. pageVerticalAlign places the body text: top (default), center, bottom or both (justified).',
          properties: {
            type: { const: 'setPageLayout' },
            pageLayout: {
              type: 'object',
              additionalProperties: false,
              oneOf: [
                {
                  required: ['pageSize'],
                  not: { anyOf: [{ required: ['widthPt'] }, { required: ['heightPt'] }] }
                },
                {
                  required: ['widthPt', 'heightPt'],
                  not: { required: ['pageSize'] }
                },
                {
                  not: {
                    anyOf: [
                      { required: ['pageSize'] },
                      { required: ['widthPt'] },
                      { required: ['heightPt'] }
                    ]
                  }
                }
              ],
              properties: {
                pageSize: { type: 'string', enum: ['A4', 'Letter'] },
                widthPt: { type: 'number', minimum: 7.2, maximum: 1584 },
                heightPt: { type: 'number', minimum: 7.2, maximum: 1584 },
                orientation: { type: 'string', enum: ['portrait', 'landscape'] },
                marginTopPt: { type: 'number', minimum: 0, maximum: 288 },
                marginBottomPt: { type: 'number', minimum: 0, maximum: 288 },
                marginLeftPt: { type: 'number', minimum: 0, maximum: 288 },
                marginRightPt: { type: 'number', minimum: 0, maximum: 288 },
                headerDistancePt: { type: 'number', minimum: 0, maximum: 288 },
                footerDistancePt: { type: 'number', minimum: 0, maximum: 288 },
                gutterPt: { type: 'number', minimum: 0, maximum: 288 },
                columns: { type: 'integer', minimum: 1, maximum: 9 },
                mirrorMargins: { type: 'boolean' },
                lineGridPt: { type: 'number', minimum: 0, maximum: 1584 },
                columnSpacePt: { type: 'number', minimum: 0, maximum: 3168 },
                pageNumberFormat: {
                  type: 'string',
                  enum: ['decimal', 'upperRoman', 'lowerRoman', 'upperLetter', 'lowerLetter']
                },
                pageNumberStart: { type: 'integer', minimum: 1, maximum: 32767 },
                lineNumbers: { type: 'boolean' },
                lineNumberRestart: {
                  type: 'string',
                  enum: ['newPage', 'newSection', 'continuous']
                },
                pageBorder: { type: 'string', enum: ['box', 'none'] },
                pageVerticalAlign: {
                  type: 'string',
                  enum: ['top', 'center', 'both', 'bottom']
                },
                differentFirstPage: { type: 'boolean' }
              }
            }
          }
        },
        splitParagraph: {
          type: 'object',
          required: ['type', 'blockId', 'start', 'count', 'expectedText'],
          additionalProperties: false,
          description:
            "Split an editable native paragraph at a Unicode scalar selection, deleting only selected text. Retains both sides' run formatting and hyperlinks. expectedText is the full current paragraph. pageBreakBefore starts the new paragraph on a new page; nextStyle optionally sets its paragraph style. Native paragraph IDs are allocated by the engine; inspect after saving.",
          properties: {
            type: { const: 'splitParagraph' },
            blockId: { type: 'string' },
            start: { type: 'integer', minimum: 0 },
            count: { type: 'integer', minimum: 0 },
            expectedText: { type: 'string' },
            pageBreakBefore: { type: 'boolean' },
            nextStyle: { type: 'string' }
          }
        },
        setHyperlink: {
          type: 'object',
          required: ['type', 'blockId', 'start', 'count', 'expectedText', 'url'],
          additionalProperties: false,
          description:
            'Add, change or remove a hyperlink on an exact Unicode scalar range. Preserves text and run formatting. url:null removes only the hyperlink. Does not split grapheme clusters or pictures.',
          properties: {
            type: { const: 'setHyperlink' },
            blockId: { type: 'string' },
            start: { type: 'integer', minimum: 0 },
            count: { type: 'integer', minimum: 1 },
            expectedText: { type: 'string' },
            url: { type: ['string', 'null'], maxLength: 2048 }
          }
        },
        setBookmark: {
          type: 'object',
          required: ['type', 'blockId', 'start', 'count', 'expectedText', 'name'],
          additionalProperties: false,
          description:
            'Insert a bookmark spanning an exact Unicode scalar range, or a caret point when count is 0. The name starts with a letter/underscore and uses letters, digits or underscores (max 40); duplicate names in the same paragraph are rejected. Use a #name hyperlink to link to it. Does not split grapheme clusters or pictures.',
          properties: {
            type: { const: 'setBookmark' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            start: { type: 'integer', minimum: 0 },
            count: { type: 'integer', minimum: 0 },
            expectedText: { type: 'string' },
            name: { type: 'string', pattern: '^[\\p{L}_][\\p{L}\\p{N}_]{0,39}$' }
          }
        },
        setParagraphList: {
          type: 'object',
          required: ['type', 'blockId', 'format'],
          additionalProperties: false,
          description:
            'Apply a bullet or number list to a paragraph by writing a direct w:numPr, creating a numbering definition in word/numbering.xml as needed. format is bullet, decimal, decimalZero, lowerLetter, upperLetter, lowerRoman, upperRoman, chineseCounting or chineseCountingThousand; "none" removes the direct numbering. level is the list depth 0–8 (default 0). The paragraph must be plain editable text.',
          properties: {
            type: { const: 'setParagraphList' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            format: {
              type: 'string',
              enum: [
                'bullet',
                'decimal',
                'decimalZero',
                'lowerLetter',
                'upperLetter',
                'lowerRoman',
                'upperRoman',
                'chineseCounting',
                'chineseCountingThousand',
                'none'
              ]
            },
            level: { type: 'integer', minimum: 0, maximum: 8 },
            restart: {
              type: 'boolean',
              description:
                'Start a fresh numbering sequence at 1 instead of continuing the previous list of the same format. Ignored for format "none".'
            }
          }
        },
        deleteParagraphRange: {
          type: 'object',
          required: ['type', 'ranges'],
          additionalProperties: false,
          description:
            'Delete one contiguous selection across consecutive plain-text body paragraphs. Retains the first paragraph and merges the unselected head and tail runs. Ranges are ordered Unicode scalar offsets and must include empty intermediate paragraphs. Each expectedText must equal the complete current paragraph text. Does not cross tables, pictures, bookmarks or section breaks.',
          properties: {
            type: { const: 'deleteParagraphRange' },
            ranges: {
              type: 'array',
              minItems: 2,
              items: {
                type: 'object',
                required: ['blockId', 'start', 'end', 'expectedText'],
                additionalProperties: false,
                properties: {
                  blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
                  start: { type: 'integer', minimum: 0 },
                  end: { type: 'integer', minimum: 0 },
                  expectedText: { type: 'string' }
                }
              }
            }
          }
        },
        replaceParagraphRange: {
          type: 'object',
          required: ['type', 'ranges', 'text'],
          additionalProperties: false,
          description:
            'Replace one contiguous selection across consecutive plain-text body paragraphs. Retains the first paragraph and merges the unselected head and tail runs. Ranges are ordered Unicode scalar offsets and must include empty intermediate paragraphs. Each expectedText must equal the complete current paragraph text. Does not cross tables, pictures, bookmarks or section breaks.',
          properties: {
            type: { const: 'replaceParagraphRange' },
            text: {
              type: 'string',
              description:
                'Plain text replacement. Newlines create native paragraphs, preserving all lines.'
            },
            ranges: {
              type: 'array',
              minItems: 2,
              items: {
                type: 'object',
                required: ['blockId', 'start', 'end', 'expectedText'],
                additionalProperties: false,
                properties: {
                  blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
                  start: { type: 'integer', minimum: 0 },
                  end: { type: 'integer', minimum: 0 },
                  expectedText: { type: 'string' }
                }
              }
            }
          }
        },
        setTableCellStyle: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Style the Word table cell that directly contains blockId (a paragraph inside a table). background is #RRGGBB, or none to clear the cell shading; verticalAlign is top, center or bottom; hideMark true hides the cell end-of-cell mark, false shows it; fitText true shrinks the cell text to fit the column width, false clears it; widthPt is the preferred cell width in points (1–1584); noWrap keeps the text on one line; cellMarginPt is the inner margin on every edge in points (0 to 288); textDirection is lrTb (horizontal), tbRl (rotated clockwise) or btLr (rotated counter-clockwise); border is box (single line on all four edges) or none to clear them; horizontalAlign is left, center or right (sets every paragraph in the cell). Supply at least one. The block must be a paragraph directly inside a table cell, not a body paragraph.',
          properties: {
            type: { const: 'setTableCellStyle' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            background: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            verticalAlign: { type: 'string', enum: ['top', 'center', 'bottom'] },
            hideMark: { type: 'boolean' },
            fitText: { type: 'boolean' },
            widthPt: { type: 'number', minimum: 1, maximum: 1584 },
            noWrap: { type: 'boolean' },
            cellMarginPt: { type: 'number', minimum: 0, maximum: 288 },
            textDirection: { type: 'string', enum: ['lrTb', 'tbRl', 'btLr'] },
            border: { type: 'string', enum: ['box', 'none'] },
            horizontalAlign: { type: 'string', enum: ['left', 'center', 'right'] }
          }
        },
        setTableShading: {
          type: 'object',
          required: ['type', 'blockId', 'background'],
          additionalProperties: false,
          description:
            'Fill the Word table that contains blockId (a paragraph inside a table). background is #RRGGBB, or none to clear the table fill (w:tblPr/w:shd). The block must be a paragraph inside a table.',
          properties: {
            type: { const: 'setTableShading' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            background: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' }
          }
        },
        setTableAutofit: {
          type: 'object',
          required: ['type', 'blockId', 'autofit'],
          additionalProperties: false,
          description:
            'Size the columns of the Word table that contains blockId (a paragraph inside a table) to their content. autofit=true writes tblLayout=autofit; autofit=false fixes the grid (tblLayout=fixed). The block must be a paragraph inside a table.',
          properties: {
            type: { const: 'setTableAutofit' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            autofit: { type: 'boolean' }
          }
        },
        distributeTableColumns: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Give every column of the Word table that contains blockId (a paragraph inside a table) the same width. The total width comes from the table grid (or tblW when grid widths are missing); each column and each cell is rewritten to an equal share. A merged cell takes the combined width of the columns it spans. The block must be a paragraph inside a table.',
          properties: {
            type: { const: 'distributeTableColumns' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' }
          }
        },
        setTableLayout: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Align or indent the Word table that contains blockId (a paragraph inside a table). align places the table left, center or right within the page margin (w:tblPr/w:jc); indentPt sets the left indent from the margin in points (0 to 3168, 0 clears it). Supply at least one. The block must be a paragraph inside a table.',
          properties: {
            type: { const: 'setTableLayout' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            align: { type: 'string', enum: ['left', 'center', 'right'] },
            indentPt: { type: 'number', minimum: 0, maximum: 3168 }
          }
        },
        setTableColumnWidth: {
          type: 'object',
          required: ['type', 'blockId', 'column', 'widthPt'],
          additionalProperties: false,
          description:
            'Set one grid column width of the Word table that contains blockId (a paragraph inside a table). column is the zero-based grid column (0 to 1000); widthPt is the new width in points (1 to 3168). Writes w:tblGrid/w:gridCol@w:w. The block must be a paragraph inside a table.',
          properties: {
            type: { const: 'setTableColumnWidth' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            column: { type: 'integer', minimum: 0, maximum: 1000 },
            widthPt: { type: 'number', minimum: 1, maximum: 3168 }
          }
        },
        setTableRowStyle: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Set page behaviour or height on the Word table row that contains blockId (a paragraph inside a table cell). repeatHeader=true repeats this row as a header at the top of every page the table spans (tblHeader); cantSplit=true keeps the whole row on one page (cantSplit). rowHeightPt sets a fixed row height in points (0 to 1584; 0 clears it so the row sizes to its text) and heightRule picks auto/atLeast/exact (trHeight@hRule; omitted keeps atLeast). Supply at least one field. The block must be a paragraph directly inside a table cell.',
          properties: {
            type: { const: 'setTableRowStyle' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            repeatHeader: { type: 'boolean' },
            cantSplit: { type: 'boolean' },
            rowHeightPt: { type: 'number', minimum: 0, maximum: 1584 },
            heightRule: { type: 'string', enum: ['auto', 'atLeast', 'exact'] }
          }
        },
        insertTableRow: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Insert an empty row into the Word table that contains blockId (a paragraph inside a table cell). atRow is the zero-based position to insert before (0 to 1000); omit to append at the end. Each new cell gets the table’s column width. Merged or irregular tables are refused rather than corrupted.',
          properties: {
            type: { const: 'insertTableRow' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            atRow: { type: 'integer', minimum: 0, maximum: 1000 }
          }
        },
        deleteTableRow: {
          type: 'object',
          required: ['type', 'blockId', 'row'],
          additionalProperties: false,
          description:
            'Delete one row of the Word table that contains blockId (a paragraph inside a table cell). row is the zero-based row index (0 to 1000). A table always keeps at least one row, so deleting the only row is refused.',
          properties: {
            type: { const: 'deleteTableRow' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            row: { type: 'integer', minimum: 0, maximum: 1000 }
          }
        },
        insertTableColumn: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Insert an empty column into the Word table that contains blockId (a paragraph inside a table cell). atColumn is the zero-based position to insert before (0 to 1000); omit to append at the end. Writes one gridCol and one cell per row at the same offset. Merged or irregular tables are refused rather than corrupted.',
          properties: {
            type: { const: 'insertTableColumn' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            atColumn: { type: 'integer', minimum: 0, maximum: 1000 }
          }
        },
        deleteTableColumn: {
          type: 'object',
          required: ['type', 'blockId', 'column'],
          additionalProperties: false,
          description:
            'Delete one column of the Word table that contains blockId (a paragraph inside a table cell). column is the zero-based column index (0 to 1000). A table always keeps at least one column. Merged or irregular tables are refused rather than corrupted.',
          properties: {
            type: { const: 'deleteTableColumn' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            column: { type: 'integer', minimum: 0, maximum: 1000 }
          }
        },
        splitTable: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Split the Word table that contains blockId into two tables before the row holding blockId (a paragraph inside a table cell). The second table starts with that row and reuses the source table properties and column grid, so both halves keep the same widths, style, borders and alignment. The split row must not be the first row. A paragraph between the tables is not inserted; the second table follows the first directly.',
          properties: {
            type: { const: 'splitTable' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' }
          }
        },
        setTableStyle: {
          type: 'object',
          required: ['type', 'blockId', 'styleId'],
          additionalProperties: false,
          description:
            'Apply a declared table style to the Word table that contains blockId (a paragraph inside a table). styleId must be a table style id in this document (see the inspected tableStyles list); an empty string clears the table style. Only tblPr/tblStyle changes; direct formatting (borders, fills, column widths) and cell content stay.',
          properties: {
            type: { const: 'setTableStyle' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            styleId: { type: 'string', maxLength: 255 }
          }
        },
        setTableBorders: {
          type: 'object',
          required: ['type', 'blockId', 'border'],
          additionalProperties: false,
          description:
            'Frame the Word table that contains blockId (a paragraph inside a table). border is box (all six edges: outer plus insideH/insideV), outer (perimeter only) or none (removes the direct borders so the table style shows through). color is #RRGGBB and recolours the written edges; omit it for the automatic theme colour. Only tblPr/tblBorders changes; cell content, fills and widths stay.',
          properties: {
            type: { const: 'setTableBorders' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            border: { type: 'string', enum: ['box', 'outer', 'none'] },
            color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
          }
        },
        setTableWidth: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Set the preferred width of the Word table that contains blockId (a paragraph inside a table). Supply exactly one of: widthPt (fixed width in points, 1–3168, written as tblPr/tblW type=dxa), percent (percent of the text column, 1–100, type=pct) or mode (auto sizes the table to its content; full spans the text column at 100%). Only tblW changes; the column grid and cell widths stay.',
          properties: {
            type: { const: 'setTableWidth' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            widthPt: { type: 'number', minimum: 1, maximum: 3168 },
            percent: { type: 'integer', minimum: 1, maximum: 100 },
            mode: { type: 'string', enum: ['auto', 'full'] }
          }
        },
        setTableDefaultCellMargin: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Set the default inner margin shared by every cell of the Word table that contains blockId (a paragraph inside a table). Supply at least one of topPt/leftPt/bottomPt/rightPt in points (0–288); only the supplied edges change and 0 clears that edge so the table style default applies. Writes tblPr/tblCellMar; a cell-level margin set with setTableCellStyle still overrides it for that cell.',
          properties: {
            type: { const: 'setTableDefaultCellMargin' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            topPt: { type: 'number', minimum: 0, maximum: 288 },
            leftPt: { type: 'number', minimum: 0, maximum: 288 },
            bottomPt: { type: 'number', minimum: 0, maximum: 288 },
            rightPt: { type: 'number', minimum: 0, maximum: 288 }
          }
        },
        convertTableToText: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Convert the body-level Word table that contains blockId (a paragraph inside a table cell) into plain paragraphs, replacing the table in place. Each row becomes one paragraph with its cells joined by separator (tab default, or comma), or each cell its own paragraph with separator "paragraph". Merged cells, nested tables, embedded objects and cells with more than one plain paragraph are refused so no content or structure is lost.',
          properties: {
            type: { const: 'convertTableToText' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            separator: { type: 'string', enum: ['tab', 'comma', 'paragraph'] }
          }
        },
        setParagraphStyle: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description: PARAGRAPH_STYLE_GUIDANCE,
          properties: {
            type: { const: 'setParagraphStyle' },
            blockId: { type: 'string' },
            style: { type: 'string', minLength: 1, maxLength: 120 },
            align: { type: 'string', enum: ['left', 'center', 'right', 'justify', 'distribute'] },
            lineSpacingPercent: { type: 'number', minimum: 10, maximum: 1000 },
            lineSpacingPt: { type: 'number', minimum: 1, maximum: 1000 },
            lineSpacingRule: { type: 'string', enum: ['exact', 'atLeast'] },
            spaceBeforePt: { type: 'number', minimum: 0, maximum: 500 },
            spaceAfterPt: { type: 'number', minimum: 0, maximum: 500 },
            firstLineChars: { type: 'integer', minimum: 0, maximum: 10 },
            leftChars: { type: 'number', minimum: 0, maximum: 20 },
            keepNext: { type: 'boolean' },
            keepLines: { type: 'boolean' },
            widowControl: { type: 'boolean' },
            pageBreakBefore: { type: 'boolean' },
            contextualSpacing: { type: 'boolean' },
            snapToGrid: { type: 'boolean' },
            autoSpaceDE: { type: 'boolean' },
            autoSpaceDN: { type: 'boolean' },
            overflowPunct: { type: 'boolean' },
            wordWrap: { type: 'boolean' },
            rightToLeft: { type: 'boolean' },
            suppressAutoHyphens: { type: 'boolean' },
            suppressLineNumbers: { type: 'boolean' },
            kinsoku: { type: 'boolean' },
            topLinePunct: { type: 'boolean' },
            adjustRightInd: { type: 'boolean' },
            textAlignment: {
              type: 'string',
              enum: ['auto', 'top', 'center', 'baseline', 'bottom']
            },
            outlineLevel: {
              type: 'integer',
              minimum: 0,
              maximum: 9,
              description: 'Outline level (outlineLvl); 9 is body text.'
            },
            paragraphShading: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            hangingChars: { type: 'number', minimum: 0, maximum: 20 },
            mirrorIndents: { type: 'boolean' },
            spaceBeforeLines: { type: 'number', minimum: 0, maximum: 50 },
            spaceAfterLines: { type: 'number', minimum: 0, maximum: 50 },
            rightChars: { type: 'number', minimum: 0, maximum: 20 },
            border: {
              type: 'string',
              enum: ['horizontal', 'box', 'none'],
              description:
                'Paragraph border: horizontal draws a Word horizontal line (bottom only), box frames all four edges, none clears the bottom border.'
            },
            borderColor: {
              type: 'string',
              pattern: '^#[0-9a-fA-F]{6}$',
              description:
                'Paragraph border colour as #RRGGBB. Applies when border also draws a rule.'
            },
            tabStops: {
              type: 'array',
              maxItems: 64,
              description:
                'Tab stops in points; replaces the paragraph stops. Each is {posPt, align (left/right/center/decimal/bar), leader? (dot/hyphen/underscore)}. An empty array clears them.',
              items: {
                type: 'object',
                required: ['posPt', 'align'],
                additionalProperties: false,
                properties: {
                  posPt: { type: 'number', minimum: 0, maximum: 1584 },
                  align: { type: 'string', enum: ['left', 'right', 'center', 'decimal', 'bar'] },
                  leader: { type: 'string', enum: ['dot', 'hyphen', 'underscore'] }
                }
              }
            },
            charSpacingPt: { type: 'number', minimum: -10, maximum: 100 },
            fontSizePt: { type: 'number', minimum: 1, maximum: 400, multipleOf: 0.5 },
            bold: { type: 'boolean' },
            italic: { type: 'boolean' },
            underline: {
              anyOf: [{ type: 'boolean' }, { type: 'string', enum: [...UNDERLINE_STYLES] }]
            },
            underlineColor: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            strike: { type: 'boolean' },
            doubleStrike: { type: 'boolean' },
            highlight: { type: 'string', enum: HIGHLIGHT_COLORS },
            verticalAlign: { type: 'string', enum: ['baseline', 'superscript', 'subscript'] },
            textColor: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            shading: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            characterBorder: { type: 'boolean' },
            emphasisMark: { type: 'boolean' },
            outline: { type: 'boolean' },
            shadow: { type: 'boolean' },
            emboss: { type: 'boolean' },
            imprint: { type: 'boolean' },
            positionPt: { type: 'number', minimum: -100, maximum: 100 },
            hidden: { type: 'boolean' },
            kerningPt: { type: 'number', minimum: 0, maximum: 400 },
            noProof: { type: 'boolean' },
            rtl: { type: 'boolean' },
            webHidden: { type: 'boolean' },
            caps: { type: 'boolean' },
            smallCaps: { type: 'boolean' },
            specVanish: { type: 'boolean' },
            complexScript: { type: 'boolean' }
          }
        },
        setRunStyle: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description: RUN_STYLE_GUIDANCE,
          properties: {
            type: { const: 'setRunStyle' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            start: { type: 'integer', minimum: 0 },
            count: { type: 'integer', minimum: 1 },
            expectedText: {
              type: 'string',
              description:
                'Exact text of the partial range; omit together with start/count for a whole paragraph.'
            },
            clearFormatting: { const: true },
            bold: { type: 'boolean' },
            italic: { type: 'boolean' },
            underline: {
              anyOf: [{ type: 'boolean' }, { type: 'string', enum: [...UNDERLINE_STYLES] }]
            },
            underlineColor: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            strike: { type: 'boolean' },
            doubleStrike: { type: 'boolean' },
            highlight: { type: 'string', enum: HIGHLIGHT_COLORS },
            verticalAlign: { type: 'string', enum: ['baseline', 'superscript', 'subscript'] },
            textColor: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            shading: { type: 'string', pattern: '^(#[0-9a-fA-F]{6}|none)$' },
            characterBorder: { type: 'boolean' },
            emphasisMark: { type: 'boolean' },
            hidden: { type: 'boolean' },
            noProof: { type: 'boolean' },
            rtl: { type: 'boolean' },
            webHidden: { type: 'boolean' },
            fontSizePt: { type: 'number', minimum: 1, maximum: 400, multipleOf: 0.5 },
            fontLatin: { type: 'string', minLength: 1, maxLength: 64 },
            fontEa: { type: 'string', minLength: 1, maxLength: 64 },
            charSpacingPt: { type: 'number', minimum: -10, maximum: 100 },
            characterScale: { type: 'integer', minimum: 1, maximum: 600 },
            outline: { type: 'boolean' },
            shadow: { type: 'boolean' },
            emboss: { type: 'boolean' },
            imprint: { type: 'boolean' },
            positionPt: { type: 'number', minimum: -100, maximum: 100 },
            kerningPt: { type: 'number', minimum: 0, maximum: 400 },
            caps: { type: 'boolean' },
            smallCaps: { type: 'boolean' },
            specVanish: { type: 'boolean' },
            complexScript: { type: 'boolean' }
          }
        },
        setRuby: {
          type: 'object',
          required: ['type', 'blockId', 'start', 'count', 'rubyText'],
          additionalProperties: false,
          description: RUBY_GUIDANCE,
          properties: {
            type: { const: 'setRuby' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            start: { type: 'integer', minimum: 0 },
            count: { type: 'integer', minimum: 1 },
            expectedText: {
              type: 'string',
              description: 'Exact text of the range; checked before applying.'
            },
            rubyText: {
              anyOf: [{ type: 'string', minLength: 1, maxLength: 256 }, { type: 'null' }],
              description: 'Phonetic annotation; null removes the guide.'
            }
          }
        },
        setTextSegment: {
          type: 'object',
          required: ['type', 'blockId', 'segmentIndex', 'text'],
          additionalProperties: false,
          properties: {
            type: { const: 'setTextSegment' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            segmentIndex: { type: 'integer', minimum: 0 },
            text: { type: 'string' }
          }
        },
        insertParagraph: {
          type: 'object',
          required: ['type', 'text'],
          additionalProperties: false,
          properties: {
            type: { const: 'insertParagraph' },
            text: { type: 'string' },
            style: { type: 'string', minLength: 1, maxLength: 120 },
            afterBlockId: { type: 'string', pattern: '^(?:p[1-9]\\d{0,9})?$' },
            border: {
              const: 'horizontal',
              description: 'Insert the paragraph as a horizontal line; text must be empty.'
            },
            link: {
              type: 'string',
              description: 'Wrap the text in an internal #bookmark hyperlink.'
            },
            leftChars: {
              type: 'integer',
              minimum: 0,
              maximum: 16,
              description: 'Left indent in characters.'
            }
          }
        },
        updateTableOfContents: {
          type: 'object',
          required: ['type'],
          additionalProperties: false,
          description:
            'Rebuild the existing static table of contents from the current headings and keep its position: heading bookmarks are reused or added, and the entry paragraphs are replaced in place. Requires at least one heading and an existing table of contents. maxLevel (1–9) limits the listed headings to that depth.',
          properties: {
            type: { const: 'updateTableOfContents' },
            maxLevel: {
              type: 'integer',
              minimum: 1,
              maximum: 9,
              description: 'Deepest heading level to list; omit for every level.'
            }
          }
        },
        insertTableOfContents: {
          type: 'object',
          required: ['type'],
          additionalProperties: false,
          description:
            'Insert a static table of contents: bookmark every heading and add one hyperlinked entry paragraph per heading, indented by heading level. Requires at least one heading (a paragraph with a heading style or outline level). maxLevel (1–9) limits the listed headings to that depth. Inspect the saved revision to see the new entries.',
          properties: {
            type: { const: 'insertTableOfContents' },
            afterBlockId: {
              type: 'string',
              pattern: '^(?:p[1-9]\\d{0,9})?$',
              description: 'Insert the entries after this paragraph; omit to append to the body.'
            },
            position: {
              const: 'start',
              description: 'Insert the entries at the very start of the body, before any content.'
            },
            maxLevel: {
              type: 'integer',
              minimum: 1,
              maximum: 9,
              description: 'Deepest heading level to list; omit for every level.'
            }
          }
        },
        insertTable: {
          type: 'object',
          required: ['type', 'rows'],
          additionalProperties: false,
          properties: {
            type: { const: 'insertTable' },
            afterBlockId: { type: 'string', pattern: '^(?:p[1-9]\\d{0,9})?$' },
            rows: {
              anyOf: [
                {
                  type: 'array',
                  minItems: 1,
                  items: { type: 'array', minItems: 1, items: { type: 'string' } }
                },
                { type: 'integer', minimum: 1 }
              ]
            },
            columns: { type: 'integer', minimum: 1 }
          },
          if: { required: ['columns'] },
          then: { properties: { rows: { type: 'integer' } } },
          else: { properties: { rows: { type: 'array' } } }
        },
        deleteTable: {
          type: 'object',
          required: ['type', 'blockId'],
          additionalProperties: false,
          description:
            'Delete the whole Word table that contains blockId (a paragraph inside a table cell), including every row, cell and their paragraphs. The body always keeps a paragraph. A table that is the only content of another table’s cell is refused because that cell must keep a paragraph.',
          properties: {
            type: { const: 'deleteTable' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' }
          }
        },
        insertCaption: {
          type: 'object',
          required: ['type', 'label', 'text'],
          additionalProperties: false,
          description:
            'Insert a Caption-styled paragraph after an anchor block (or append to the body). The number is the next document-order count of the same label, written as literal text ("图 1", "表 2"), not a Word SEQ field; text is the description after the number and may be empty.',
          properties: {
            type: { const: 'insertCaption' },
            afterBlockId: { type: 'string', pattern: '^(?:p[1-9]\\d{0,9})?$' },
            label: { type: 'string', minLength: 1, maxLength: 32 },
            text: { type: 'string', maxLength: 1024 }
          }
        },
        setTextBody: {
          type: 'object',
          required: ['type', 'blockId', 'text'],
          additionalProperties: false,
          properties: {
            type: { const: 'setTextBody' },
            blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
            text: { type: 'string' }
          }
        }
      },
      paragraphWorkflow:
        'DOCX commands execute sequentially. To append a section, batch insertParagraph commands in reading order and omit afterBlockId on every command: each paragraph is appended to the document body. To fill the section under an existing heading, give every insertParagraph of the batch that heading as afterBlockId in reading order: paragraphs one batch inserts after the same anchor keep their command order. Do not guess new blockIds; inspect the saved revision before addressing new paragraphs. To update an existing paragraph use setTextBody with blockId and text; deleteParagraph accepts blockId. insertParagraph accepts optional link ("#bookmark") to wrap its text in an internal hyperlink and leftChars for a left indent. insertTableOfContents bookmarks every heading and appends one hyperlinked entry paragraph per heading, indented by heading level; it requires at least one heading and is meant to run once near the top of the document.',
      tableWorkflow:
        'Write a populated table alongside insertParagraph in the same batch with {type:"insertTable",rows:[["Header","Value"],["Item","1"]]}. Supply a rectangular array of strings and omit columns. For an intentionally blank table use integer rows and columns.',
      pictureTextWorkflow:
        'A paragraph with an editable picture exposes textSegments in native order, including empty text before/after pictures. Use setTextSegment {blockId,segmentIndex,text} for each entry you want to change; indexes are zero-based and stable while pictures remain unchanged. Text-only replaceTextRange may edit inside one segment; insertion at an image boundary is after the picture. Replacing across a picture requires separate segment commands. All picture XML and original image bytes remain unchanged. Inspect again after saving. Basic native hyperlinks remain editable. Use setHyperlink {blockId,start,count,expectedText,url} to add or change a link, or url:null to remove it without replacing text. Fields, text boxes and unsupported compound objects remain protected.'
    };
  }

  prepareEditorialDraft(content: Uint8Array): Uint8Array {
    const archive = new OoxmlPackage(content);
    return archive.replace(
      'word/styles.xml',
      new TextEncoder().encode(editorialStyles(WORD, archive.has('word/numbering.xml')))
    );
  }

  compose(content: Uint8Array, rawPlan: unknown): DocxResult {
    const plan = parseWordComposePlan(rawPlan);
    const archive = new OoxmlPackage(content);
    for (const block of plan.blocks)
      if (block.type === 'paragraph') block.style = paragraphStyleId(archive, block.style);
    let documentPart = ensureParagraphIDs(archive.part('word/document.xml'));
    if (plan.pageLayout)
      documentPart = applyPageLayout(documentPart, {
        type: 'setPageLayout',
        pageLayout: plan.pageLayout
      });
    const root = parseXml(documentPart);
    const body = child(root, 'body');
    if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
    const geometry = pageLayout(body);
    const availableTwips =
      ((geometry['widthPt'] as number) -
        (geometry['marginLeftPt'] as number) -
        (geometry['marginRightPt'] as number)) *
      20;
    const allocate = paragraphIdAllocator(paragraphIDs(root, body, documentPart));
    const prefix = body.prefix;
    const first = plan.blocks[0]!;
    const design = wordDraftDesign(archive);
    if (
      design.editorial &&
      first.type === 'paragraph' &&
      (!first.style || first.style === 'Normal') &&
      first.text.trim() === plan.title
    )
      first.style = 'Title';
    const hasTitle =
      first.type === 'paragraph' &&
      ((design.editorial && first.style === 'Title' && first.text.trim() !== '') ||
        (['Title', 'Heading1'].includes(first.style) && first.text.trim() === plan.title));
    const blocks: string[] = [];
    const styles = new Set<string>(['Title', 'Normal']);
    const title: WordComposeParagraph =
      hasTitle && first.type === 'paragraph'
        ? first
        : { type: 'paragraph', text: plan.title, style: 'Title' };
    if (design.editorial && title.style === 'Title' && title.fontSizePt === undefined)
      Object.assign(title, fitEditorialTitle(title.text, availableTwips));
    if (!hasTitle) blocks.push(composedParagraph(title, allocate(), prefix));
    for (const block of plan.blocks) {
      if (block.type === 'paragraph') {
        blocks.push(composedParagraph(block, allocate(), prefix));
        if (block.style) styles.add(block.style);
      } else
        blocks.push(
          composedTable(
            block.rows,
            allocate,
            prefix,
            authoredTableWidths(body, block.rows[0]!.length, availableTwips, design),
            design
          )
        );
    }
    const markup = blocks.join('');
    if (plan.replaceExisting && documentPart[body.openEnd - 2] !== 47) {
      const section = child(body, 'sectPr');
      documentPart = applyBytePatches(documentPart, [
        {
          start: body.openEnd,
          end: section?.start ?? body.closeStart,
          bytes: new TextEncoder().encode(markup)
        }
      ]);
    } else documentPart = insertAt(documentPart, body, undefined, markup);
    if (plan.pageLayout)
      documentPart = applyPageLayout(documentPart, {
        type: 'setPageLayout',
        pageLayout: plan.pageLayout
      });
    const updated = archive.replace('word/document.xml', documentPart);
    return this.inspect(ensureDocxListStyles(ensureDocxStyles(updated, [...styles]), [...styles]));
  }

  search(content: Uint8Array, find: string, blockId = ''): DocxResult {
    if (find === '' || !validWordText(find) || [...find].length > 256)
      throw new OfficeError('operationInvalid', 'Word search text is invalid.');
    const archive = new OoxmlPackage(content);
    const documentPart = archive.part('word/document.xml');
    const root = parseXml(documentPart);
    const body = child(root, 'body');
    if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
    const ids = paragraphIDs(root, body, documentPart);
    const scopes = namespaceScopes(root);
    const selected = new Set<string>();
    if (blockId !== '') {
      const blocks = this.inspect(content).metadata['blocks'] as Array<Record<string, unknown>>;
      for (const block of blocks) {
        if (block['blockId'] === blockId && block['type'] !== 'table')
          selected.add(block['blockId'] as string);
        if (block['table'] === blockId) selected.add(block['blockId'] as string);
      }
      if (selected.size === 0)
        throw new OfficeError('targetMissing', `Word block ${blockId} is missing.`);
    }
    const locations: Array<Record<string, unknown>> = [];
    let matchCount = 0;
    let replaceable = true;
    for (const paragraph of ids.keys()) {
      const id = ids.get(paragraph)!;
      if (blockId !== '' && !selected.has(id)) continue;
      const value = wordText(paragraph, scopes);
      const boundaries = new Set<number>([0, value.length]);
      for (const segment of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(value))
        boundaries.add(segment.index);
      let cursor = 0;
      while (cursor < value.length) {
        const start = value.indexOf(find, cursor);
        if (start < 0) break;
        const end = start + find.length;
        const safe =
          editableParagraph(paragraph) &&
          boundaries.has(start) &&
          boundaries.has(end) &&
          Boolean(
            rangeRegion(
              paragraphRegions(paragraph),
              [...value.slice(0, start)].length,
              [...find].length
            )
          );
        if (!safe) replaceable = false;
        matchCount += 1;
        if (locations.length < 100) {
          const startCharacter = [...value.slice(0, start)].length;
          locations.push({
            blockId: id,
            startCharacter,
            endCharacter: startCharacter + [...find].length,
            replaceable: safe
          });
        }
        cursor = end;
      }
    }
    return {
      document: content,
      metadata: {
        textSearch: {
          matchCount,
          matchesTruncated: false,
          locationsTruncated: matchCount > locations.length,
          replaceable,
          locations
        }
      }
    };
  }

  apply(
    content: Uint8Array,
    rawCommands: unknown,
    assets: ReadonlyMap<string, Uint8Array> = new Map()
  ): DocxResult {
    const commands = textCommands(rawCommands);
    let archive = new OoxmlPackage(content);
    let documentPart = ensureParagraphIDs(archive.part('word/document.xml'));
    if (
      commands.length > 1 &&
      commands.every((command): command is TextCommand => command.type === 'setTextBody')
    )
      documentPart = sizeNewTables(documentPart, wordDraftDesign(archive), commands);
    const lastAfter = new Map<string, InsertedBlock>();
    for (let index = 0; index < commands.length; index++) {
      const command = commands[index]!;
      if (
        [
          'deleteParagraph',
          'deleteParagraphRange',
          'replaceParagraphRange',
          'deleteTable',
          'deleteTableRow',
          'deleteTableColumn'
        ].includes(command.type)
      )
        documentPart = reserveParagraphIds(documentPart);
      if (command.type === 'insertParagraph' || command.type === 'insertTable') {
        const inserts: WordInsertion[] = [command];
        while (index + 1 < commands.length) {
          const next = commands[index + 1]!;
          if (
            (next.type !== 'insertParagraph' && next.type !== 'insertTable') ||
            (next.afterBlockId ?? '') !== (command.afterBlockId ?? '')
          )
            break;
          inserts.push(next);
          index++;
        }
        documentPart = applyInsertions(documentPart, archive, inserts, lastAfter);
        continue;
      }
      if (command.type === 'setParagraphStyle' && command.style)
        command.style = paragraphStyleId(archive, command.style);
      if (command.type === 'splitParagraph' && command.nextStyle)
        command.nextStyle = paragraphStyleId(archive, command.nextStyle);
      if (command.type === 'splitParagraph') {
        documentPart = splitParagraph(documentPart, command);
        continue;
      }
      if (command.type === 'setHyperlink') {
        const { paragraph } = paragraphById(documentPart, command.blockId);
        if (!editableParagraph(paragraph))
          throw new OfficeError('unsupportedFeature', 'Paragraph has protected fields or objects.');
        const updated = applyWordLink(
          archive,
          documentPart,
          paragraph,
          command,
          wordText,
          rangeRunCanSplit,
          textParts
        );
        documentPart = updated.document;
        archive = new OoxmlPackage(archive.replaceParts(updated.parts));
        continue;
      }
      if (command.type === 'setBookmark') {
        const { root, paragraph } = paragraphById(documentPart, command.blockId);
        if (!editableParagraph(paragraph))
          throw new OfficeError('unsupportedFeature', 'Paragraph has protected fields or objects.');
        // Word requires bookmark names and ids to be unique across the whole
        // document, not just within one paragraph; duplicates open as a corrupt
        // document. Reject a name already used by another paragraph (names
        // inside the target paragraph are left to applyWordBookmark, which owns
        // the same-paragraph check and error message), and collect every id in
        // use so the new marker never reuses one.
        const lower = command.name.toLowerCase();
        let takenElsewhere = false;
        const usedIds = new Set<number>();
        walkElements(root, (node) => {
          if (node.ns !== WORD || node.localName !== 'bookmarkStart') return;
          const id = Number(attr(node, 'id', WORD));
          if (Number.isSafeInteger(id)) usedIds.add(id);
          if (takenElsewhere) return;
          const name = attr(node, 'name', WORD);
          if (!name || name.toLowerCase() !== lower) return;
          if (paragraph.start <= node.start && node.end <= paragraph.end) return;
          takenElsewhere = true;
        });
        if (takenElsewhere)
          throw new OfficeError(
            'operationInvalid',
            `Bookmark "${command.name}" already exists in this document.`
          );
        documentPart = applyWordBookmark(
          documentPart,
          paragraph,
          command,
          wordText,
          rangeRunCanSplit,
          textParts,
          usedIds
        );
        continue;
      }
      if (
        command.type === 'insertImage' ||
        command.type === 'replaceImage' ||
        command.type === 'setImageProperties' ||
        command.type === 'deleteImage'
      ) {
        const { paragraph } = paragraphById(documentPart, command.blockId);
        if (!editableParagraph(paragraph) || directChildren(paragraph, WORD, 'hyperlink').length)
          throw new OfficeError(
            'unsupportedFeature',
            'Paragraph has protected fields, links or objects.'
          );
        const updated = applyWordImageCommand(archive, documentPart, paragraph, command, assets);
        documentPart = updated.document;
        archive = new OoxmlPackage(archive.replaceParts(updated.parts));
        continue;
      }
      if (command.type === 'deleteParagraphRange' || command.type === 'replaceParagraphRange') {
        documentPart = replaceParagraphRange(archive, documentPart, command);
        continue;
      }
      if (command.type === 'replaceAllText') {
        documentPart = bulkReplace(documentPart, command);
        continue;
      }
      if (command.type === 'setPageLayout') {
        documentPart = applyPageLayout(documentPart, command);
        continue;
      }
      if (command.type === 'insertSectionBreak') {
        documentPart = applySectionBreak(documentPart, command);
        continue;
      }
      if (command.type === 'insertColumnBreak') {
        documentPart = applyColumnBreak(documentPart, command);
        continue;
      }
      if (command.type === 'setTodo') {
        documentPart = applyTodo(documentPart, command);
        continue;
      }
      if (command.type === 'setDocumentBackground') {
        documentPart = applyDocumentBackground(documentPart, command);
        continue;
      }
      if (command.type === 'insertShape') {
        documentPart = applyShape(documentPart, command);
        continue;
      }
      if (command.type === 'insertTextBox') {
        documentPart = applyTextBox(documentPart, command);
        continue;
      }
      if (command.type === 'insertPageNumber' || command.type === 'removePageNumber') {
        const updated =
          command.type === 'removePageNumber'
            ? removeDefaultPageNumber(archive, documentPart, command.target)
            : applyDefaultPageNumber(archive, documentPart, command.target);
        documentPart = updated.document;
        archive = new OoxmlPackage(archive.replaceParts(updated.parts));
        continue;
      }
      if (command.type === 'insertHeaderFooter') {
        const updated = applyHeaderFooterText(archive, documentPart, command.target, command.text);
        documentPart = updated.document;
        archive = new OoxmlPackage(archive.replaceParts(updated.parts));
        continue;
      }
      if (command.type === 'insertPageField') {
        documentPart = applyPageField(documentPart, command);
        continue;
      }
      if (command.type === 'insertFootnote' || command.type === 'insertEndnote') {
        const updated = applyInsertNote(archive, documentPart, command);
        documentPart = updated.document;
        archive = new OoxmlPackage(archive.replaceParts(updated.parts));
        continue;
      }
      if (command.type === 'setParagraphStyle') {
        documentPart = applyParagraphFormatting(documentPart, command);
        continue;
      }
      if (command.type === 'setTableCellStyle') {
        documentPart = applyTableCellStyle(documentPart, command);
        continue;
      }
      if (command.type === 'setTableShading') {
        documentPart = applyTableShading(documentPart, command);
        continue;
      }
      if (command.type === 'setTableAutofit') {
        documentPart = applyTableAutofit(documentPart, command);
        continue;
      }
      if (command.type === 'distributeTableColumns') {
        documentPart = applyDistributeTableColumns(documentPart, command);
        continue;
      }
      if (command.type === 'setTableLayout') {
        documentPart = applyTableLayout(documentPart, command);
        continue;
      }
      if (command.type === 'setTableColumnWidth') {
        documentPart = applyTableColumnWidth(documentPart, command);
        continue;
      }
      if (command.type === 'setTableRowStyle') {
        documentPart = applyTableRowStyle(documentPart, command);
        continue;
      }
      if (
        command.type === 'insertTableRow' ||
        command.type === 'deleteTableRow' ||
        command.type === 'insertTableColumn' ||
        command.type === 'deleteTableColumn'
      ) {
        documentPart = applyTableStructure(documentPart, command);
        continue;
      }

      if (command.type === 'splitTable') {
        documentPart = applySplitTable(documentPart, command);
        continue;
      }

      if (command.type === 'setTableBorders') {
        documentPart = applyTableBorders(documentPart, command);
        continue;
      }
      if (command.type === 'setTableWidth') {
        documentPart = applyTableWidth(documentPart, command);
        continue;
      }
      if (command.type === 'setTableDefaultCellMargin') {
        documentPart = applyTableDefaultCellMargin(documentPart, command);
        continue;
      }

      if (command.type === 'setTableStyle') {
        documentPart = applyTableStyle(documentPart, archive, command);
        continue;
      }
      if (command.type === 'convertTableToText') {
        documentPart = applyConvertTableToText(documentPart, command);
        continue;
      }
      if (command.type === 'setParagraphList') {
        const listed = applyParagraphList(archive, documentPart, command);
        documentPart = listed.document;
        if (Object.keys(listed.parts).length)
          archive = new OoxmlPackage(archive.replaceParts(listed.parts));
        continue;
      }
      if (command.type === 'setRunStyle') {
        documentPart =
          command.start === undefined
            ? applyWholeRunStyle(documentPart, command.blockId, command)
            : applyRangeRunStyle(documentPart, command);
        continue;
      }
      if (command.type === 'setRuby') {
        documentPart = applyRuby(documentPart, command);
        continue;
      }
      if (command.type === 'setTextSegment') {
        const { paragraph } = paragraphById(documentPart, command.blockId);
        if (!editableParagraph(paragraph))
          throw new OfficeError(
            'operationUnsupported',
            'Paragraph has protected fields, links or objects.'
          );
        const regions = paragraphRegions(paragraph);
        const region = regions[command.segmentIndex];
        if (!region)
          throw new OfficeError(
            'targetMissing',
            'Word text segment is missing. Inspect the current textSegments first.'
          );
        const text = regions
          .map((entry, index) =>
            index === command.segmentIndex
              ? command.text
              : entry.segments.map((segment) => segment.text).join('')
          )
          .join('');
        if (!validWordText(text))
          throw new OfficeError(
            'operationInvalid',
            'Word 正文含有 XML 不支持的控制字符或无效 Unicode，文档未保存。'
          );
        if (regions.length === 1) documentPart = editParagraph(documentPart, command.blockId, text);
        else {
          const patches = regionTextPatches(documentPart, region, command.text);
          if (patches.length) documentPart = applyBytePatches(documentPart, patches);
        }
        continue;
      }
      if (command.type === 'deleteParagraph') {
        for (const [key, previous] of lastAfter)
          if (previous.blockId === command.blockId) lastAfter.delete(key);
        documentPart = applyDeleteParagraph(documentPart, command.blockId);
        continue;
      }
      if (command.type === 'deleteTable') {
        documentPart = applyDeleteTable(documentPart, command);
        continue;
      }
      if (command.type === 'insertCaption') {
        documentPart = applyCaption(documentPart, command);
        continue;
      }
      if (command.type === 'insertTableOfContents') {
        documentPart = applyTableOfContents(archive, documentPart, command);
        continue;
      }
      if (command.type === 'updateTableOfContents') {
        documentPart = applyUpdateTableOfContents(archive, documentPart, command);
        continue;
      }
      const root = parseXml(documentPart);
      const body = child(root, 'body');
      if (!body) throw new OfficeError('packageInvalid', 'Word document has no body.');
      const ids = paragraphIDs(root, body, documentPart);
      const paragraph = [...ids.entries()].find(([, id]) => id === command.blockId)?.[0];
      if (!paragraph)
        throw new OfficeError('targetMissing', `Word paragraph ${command.blockId} is missing.`);
      const original = [...wordText(paragraph)];
      let updated = command.text;
      if (command.type === 'replaceTextRange') {
        const start = command.start!;
        const count = command.count!;
        if (start > original.length || start + count > original.length)
          throw new OfficeError('operationInvalid', 'Word text range exceeds its paragraph.');
        updated =
          original.slice(0, start).join('') + command.text + original.slice(start + count).join('');
      }
      if (!validWordText(updated))
        throw new OfficeError(
          'operationInvalid',
          'Word 正文含有 XML 不支持的控制字符或无效 Unicode，文档未保存。'
        );
      documentPart = editParagraph(
        documentPart,
        command.blockId,
        updated,
        command.type === 'replaceTextRange' ? command : undefined
      );
    }
    const updated = archive.replace('word/document.xml', documentPart);
    const styles = commands
      .filter(
        (command): command is InsertParagraphCommand | ParagraphStyleCommand =>
          command.type === 'insertParagraph' || command.type === 'setParagraphStyle'
      )
      .map((command) => command.style)
      .filter((style): style is string => style !== undefined);
    for (const command of commands)
      if (command.type === 'splitParagraph' && command.nextStyle) styles.push(command.nextStyle);
    // The caption always uses the built-in Caption style; add it if the
    // document lacks it, so applying the style can never throw.
    if (commands.some((command) => command.type === 'insertCaption')) styles.push('Caption');
    if (
      commands.some(
        (command) =>
          (command.type === 'setHyperlink' && command.url) ||
          (command.type === 'insertParagraph' && command.link) ||
          command.type === 'insertTableOfContents' ||
          command.type === 'updateTableOfContents'
      )
    )
      styles.push('Hyperlink');
    // Entries carry a TOC<n> style so an existing TOC is recognisable even when
    // it holds a single entry. Register every level the document may produce.
    if (
      commands.some(
        (command) =>
          command.type === 'insertTableOfContents' || command.type === 'updateTableOfContents'
      )
    )
      for (let level = 1; level <= 9; level += 1) styles.push(`TOC${level}`);
    const styled = ensureDocxListStyles(ensureDocxStyles(updated, styles), styles);
    return this.inspect(styled);
  }

  create(title: string, template: string, variant?: string): DocxResult {
    if (isOfficeThemeId(template)) {
      const name = title.trim() || '未命名文档';
      if (
        [...name].some((symbol) => {
          const code = symbol.codePointAt(0)!;
          return code < 32 || code === 0xfffe || code === 0xffff;
        })
      )
        throw new OfficeError('operationInvalid', 'Word title contains invalid XML text.');
      const styles = officePlatform().style?.('docx', template);
      if (!styles) throw new OfficeError('operationInvalid', 'Word style set is not installed.');
      const colors = themeVariantColors(template, variant);
      const source = OFFICE_THEMES[template];
      let styled = styles;
      if (colors) {
        styled = recolorStoredPart(styled, 'word/styles.xml', (xml) =>
          recolorDocxStyles(xml, colors)
        );
        if (new OoxmlPackage(styled).has(DOCX_THEME_PART)) {
          styled = recolorStoredPart(styled, DOCX_THEME_PART, (xml) =>
            recolorDocxChrome(xml, source, colors)
          );
        }
        for (const part of DOCX_THEME_CHROME) {
          if (new OoxmlPackage(styled).has(part)) {
            styled = recolorStoredPart(styled, part, (xml) =>
              recolorDocxChrome(xml, source, colors)
            );
          }
        }
      }
      return this.inspect(applyShippedDocxTheme(packDocx(name, 'blank'), styled));
    }
    if (variant) throw new OfficeError('operationInvalid', 'Unknown Word template.');
    if (!['', 'blank', 'report', 'minutes'].includes(template))
      throw new OfficeError('operationInvalid', 'Unknown Word template.');
    const name = title.trim() || '未命名文档';
    if (
      [...name].some((symbol) => {
        const code = symbol.codePointAt(0)!;
        return code < 32 || code === 0xfffe || code === 0xffff;
      })
    )
      throw new OfficeError('operationInvalid', 'Word title contains invalid XML text.');
    const document = packDocx(name, template);
    return this.inspect(document);
  }

  createFromThemeBytes(title: string, themeBytes: Uint8Array): DocxResult {
    const name = title.trim() || '未命名文档';
    if (
      [...name].some((symbol) => {
        const code = symbol.codePointAt(0)!;
        return code < 32 || code === 0xfffe || code === 0xffff;
      })
    )
      throw new OfficeError('operationInvalid', 'Word title contains invalid XML text.');
    if (!new OoxmlPackage(themeBytes).has('word/styles.xml'))
      throw new OfficeError('packageInvalid', 'Word theme is missing styles.');
    return this.inspect(applyShippedDocxTheme(packDocx(name, 'blank'), themeBytes));
  }

  export(content: Uint8Array): DocxResult {
    const inspected = this.inspect(content);
    return { document: content, metadata: { kind: 'docx', title: inspected.metadata['title'] } };
  }

  render(content: Uint8Array, target = ''): Record<string, unknown> {
    if (target) {
      let selected: Record<string, unknown>;
      try {
        selected = JSON.parse(target);
      } catch {
        throw new OfficeError('operationInvalid', 'Word image target is invalid.');
      }
      if (
        !selected ||
        typeof selected !== 'object' ||
        Array.isArray(selected) ||
        Object.keys(selected).some((key) => !['blockId', 'imageId'].includes(key)) ||
        typeof selected['blockId'] !== 'string' ||
        typeof selected['imageId'] !== 'string'
      )
        throw new OfficeError(
          'operationInvalid',
          'Choose a blockId and imageId returned by inspect.'
        );
      const archive = new OoxmlPackage(content);
      const part = archive.part('word/document.xml');
      const root = parseXml(part),
        body = child(root, 'body');
      if (!body) throw new OfficeError('packageInvalid', 'Word document body is missing.');
      const ids = paragraphIDs(root, body, part);
      const paragraph = [...ids.entries()].find(([, id]) => id === selected['blockId'])?.[0];
      const reader = new WordImageReader(archive);
      if (
        !paragraph ||
        !reader
          .inspect(paragraph, namespaceScopes(root))
          .some((image) => image.imageId === selected['imageId'] && image.previewable)
      )
        throw new OfficeError(
          'targetMissing',
          'Embedded Word image is not in the selected paragraph.'
        );
      return {
        kind: 'docx-image',
        blockId: selected['blockId'],
        imageId: selected['imageId'],
        ...reader.render(selected['imageId'])
      };
    }
    return this.inspect(content).metadata;
  }

  inspect(content: Uint8Array): DocxResult {
    const archive = new OoxmlPackage(content);
    const documentPart = archive.part('word/document.xml');
    const root = parseXml(documentPart);
    if (root.ns !== WORD || root.localName !== 'document')
      throw new OfficeError('packageInvalid', 'Word document root is invalid.');
    const body = child(root, 'body');
    if (!body) throw new OfficeError('packageInvalid', 'Word document body is missing.');
    const ids = paragraphIDs(root, body, documentPart);
    const imageReader = new WordImageReader(archive);
    const sections = wordSections(body);
    const sectionIndex = (node: XmlElement): number => {
      const index = sections.findIndex((section) => section.end > node.start);
      return index < 0 ? Math.max(0, sections.length - 1) : index;
    };
    const linkTargets = wordLinkTargets(archive);
    const blocks: Array<Record<string, unknown>> = [];
    let design: WordDraftDesign | undefined;
    let tables = 0;
    let paragraphs = 0;
    let characters = 0;
    const appendContent = (
      container: XmlElement,
      owner?: { table: string; cell: WordCellView },
      depth = 0
    ) => {
      if (depth > 32)
        throw new OfficeError(
          'packageRejected',
          'Word content nesting exceeds the supported limit.'
        );
      for (const node of container.children) {
        if (node.kind !== 'element' || node.ns !== WORD) continue;
        if (node.localName === 'p') {
          const blockId = ids.get(node)!;
          const images = imageReader
            .inspect(node, scopes)
            .map((image) =>
              directChildren(node, WORD, 'hyperlink').length ? { ...image, editable: false } : image
            );
          blocks.push({
            ...paragraphView(node, blockId, owner ? 'cell' : 'paragraph', linkTargets, scopes),
            sectionIndex: sectionIndex(node),
            ...(images.length ? { images } : {}),
            ...(owner ? { table: owner.table, row: owner.cell.row, column: owner.cell.column } : {})
          });
          owner?.cell.children.push({ type: 'paragraph', blockId });
          paragraphs += 1;
          characters += [...wordText(node, scopes)].length;
        } else if (node.localName === 'tbl') {
          tables += 1;
          const blockId = `t${tables}`;
          design ??= wordDraftDesign(archive);
          const { view, sources } = wordTableGeometry(
            node,
            blockId,
            owner?.table,
            design.editorial
          );
          owner?.cell.children.push({ type: 'table', blockId });
          for (const { source, cell } of sources)
            appendContent(source, { table: blockId, cell }, depth + 1);
          blocks.push({ ...view, sectionIndex: sectionIndex(node) });
        } else if (['sdt', 'sdtContent', 'customXml'].includes(node.localName)) {
          appendContent(node, owner, depth + 1);
        }
      }
    };
    const scopes = namespaceScopes(root);
    {
      appendContent(body);
      let title = '';
      if (archive.has('docProps/core.xml')) {
        const core = parseXml(archive.part('docProps/core.xml'));
        const name = directChildren(core, DC, 'title')[0];
        if (name) title = nodeText(name).trim();
      }
      const styles = styleViews(archive, blocks);
      for (const item of [...styles, ...blocks]) {
        for (const key of ['format', 'textBaseFormat']) {
          const format = item[key] as Record<string, unknown> | undefined;
          if (!format) continue;
          const twips = format['_lineSpacingTwips'];
          delete format['_lineSpacingTwips'];
          // Fixed spacing reports its exact/atLeast rule in points, but the
          // renderer sizes line boxes from a percentage, so also resolve the
          // twips against the inherited font size. Without this a document set
          // to "fixed" line spacing would lose it in the editor.
          if (typeof twips === 'number') {
            const size = Number(format['fontSizePt']) || 12;
            format['lineSpacingPercent'] = (twips / 20 / size) * 100;
          }
        }
      }
      applyDocxListLabels(archive, blocks);
      const templateProfile = docxTemplateProfile(archive, body, scopes);
      return {
        document: content,
        metadata: {
          kind: 'docx',
          title,
          blocks,
          pageStories: wordPageStories(archive, sections, evenAndOddHeadersFlag(archive)),
          notes: wordNotes(archive),
          styles,
          pageLayout: pageLayout(body),
          ...(documentBackground(root) ? { documentBackground: documentBackground(root) } : {}),
          statistics: { paragraphs, tables, characters },
          issues: wordIssues(body, scopes),
          styleParts: archive.styleDigests(),
          // The editor maps a paragraph's numId back to its list format through
          // these definitions, so it needs them beside the blocks, not only
          // inside the template profile.
          ...(Array.isArray(templateProfile.numbering) && templateProfile.numbering.length
            ? { numbering: templateProfile.numbering }
            : {}),
          // Table styles are declared in styles.xml, not on any block, so the
          // editor reads the catalog here to offer a style picker.
          ...(Array.isArray(templateProfile.tableStyles) && templateProfile.tableStyles.length
            ? { tableStyles: templateProfile.tableStyles }
            : {}),
          templateProfile
        }
      };
    }
  }
}

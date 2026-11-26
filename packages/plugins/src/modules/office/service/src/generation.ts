import {
  openDocument,
  inspectDocument,
  assertOfficeControlBudget,
  parseZip,
  replaceZipParts,
  writeZip,
  zipFromParts,
  DECK_THEMES,
  OFFICE_THEME_IDS,
  SLIDE_LAYOUTS,
  readPartBytes,
  parseXml,
  directChildren,
  attr,
  applyBytePatches,
  type KernelHost
} from '@keeco/office-kernel';
import { newEntityId } from '@keeco/ids';
import { officePlatform } from './platform.js';

/**
 * Page-by-page generation state (P14-5b), ported from runtime/generation.go.
 * The outline and per-page progress live INSIDE the document package
 * (docProps/keecoGeneration.xml) and therefore inside the Document authority:
 * a restart recovers everything from the committed revision, never from a
 * session map or an in-memory counter.
 */

const GENERATION_PART = 'docProps/keecoGeneration.xml';
const MAX_GENERATION_BYTES = 8 * 1024 * 1024;

export interface GenerationStep {
  key: string;
  label: string;
  detail: string;
  completed: boolean;
  durationMs: number;
}

export interface GenerationPage {
  /** Digest of the accepted page request, for replay after a lost tool receipt. */
  requestDigest?: string;
  title: string;
  purpose: string;
  layout?: string;
  templateSlideId?: string;
  status: 'pending' | 'completed';
  version?: number;
  slideId?: string;
  /** Content of the bound slide when the page was bound or last generated. A page that
   * differs from it was edited by someone else and is not written over without `overwrite`. */
  fingerprint?: string;
  steps?: GenerationStep[];
}

/** A slide this generation copied from a prototype page. */
export interface GenerationCopy {
  slideId: string;
  of: string;
  /** Content of the copy when it was made. */
  fingerprint?: string;
}

export interface GenerationState {
  /** Exact accepted outline request; legacy packages may omit it. */
  outlineDigest?: string;
  id: string;
  title: string;
  format: string;
  status: 'planned' | 'generating' | 'completed';
  designMode?: 'preserveTemplate' | 'newTheme';
  theme?: string;
  replaceExisting: boolean;
  pages: GenerationPage[];
  completedPages: number;
  started?: boolean;
  sourceSlideIds?: string[];
  /** Document version before this generation began. Undo to it to drop the whole generation. */
  baseVersion?: number;
  /** Slides copied from prototype pages, in the order they were made. */
  copies?: GenerationCopy[];
}

export interface GenerationOutlinePage {
  title: string;
  purpose: string;
  layout?: string;
  templateSlideId?: string;
}

export interface GenerationOutline {
  title: string;
  designMode?: string;
  theme?: string;
  replaceExisting?: boolean;
  pages: GenerationOutlinePage[];
}

export class GenerationError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'GenerationError';
  }
}

export function readGeneration(content: Uint8Array, _host?: KernelHost): GenerationState | null {
  const parsed = parseZip(content);
  const entry = parsed.entries.find((item) => item.name === GENERATION_PART);
  if (!entry) return null;
  let raw: Uint8Array;
  if (entry.compressionMethod === 0) raw = entry.compressedData;
  else if (entry.compressionMethod === 8)
    raw = new Uint8Array(
      officePlatform().inflate(entry.compressedData, MAX_GENERATION_BYTES, entry.uncompressedSize)
    );
  else
    throw new GenerationError(
      'commandInvalid',
      'generation part has an unsupported compression method'
    );
  if (raw.byteLength > MAX_GENERATION_BYTES)
    throw new GenerationError('documentInvalid', '生成进度数据超过读取资源预算。');
  const text = new TextDecoder().decode(raw);
  const match = /<keecoGeneration[^>]*>([\s\S]*?)<\/keecoGeneration>/.exec(text);
  if (!match) throw new GenerationError('documentInvalid', 'generation part is corrupt');
  let state: GenerationState;
  try {
    state = JSON.parse(match[1]!) as GenerationState;
  } catch {
    throw new GenerationError('documentInvalid', 'generation part is corrupt');
  }
  if (
    !state ||
    typeof state.id !== 'string' ||
    state.id === '' ||
    !Array.isArray(state.pages) ||
    state.completedPages < 0 ||
    state.completedPages > state.pages.length
  )
    throw new GenerationError('documentInvalid', 'generation part is corrupt');
  return state;
}

export function writeGeneration(content: Uint8Array, state: GenerationState): Uint8Array {
  const json = JSON.stringify(state).replace(
    /[<>&]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
  const body = `<keecoGeneration xmlns="urn:keeco:office:generation:1">${json}</keecoGeneration>`;
  const part = new TextEncoder().encode(body);
  if (part.byteLength > MAX_GENERATION_BYTES)
    throw new GenerationError('commandInvalid', '生成进度数据超过保存资源预算；文档未保存。');
  const parsed =
    content.length === 0 ? { entries: [], comment: new Uint8Array() } : parseZip(content);
  const replacements: Record<string, Uint8Array> = { [GENERATION_PART]: part };
  const encoder = new TextEncoder();
  const register = (
    name: string,
    empty: string,
    fragment: (root: ReturnType<typeof parseXml>) => string | undefined
  ) => {
    const entry = parsed.entries.find((item) => item.name === name);
    const bytes = entry ? readPartBytes(entry, officePlatform().host) : encoder.encode(empty);
    const root = parseXml(bytes);
    const addition = fragment(root);
    if (!addition) return;
    const open = new TextDecoder().decode(bytes.slice(root.start, root.openEnd));
    replacements[name] = applyBytePatches(bytes, [
      open.endsWith('/>')
        ? {
            start: root.start,
            end: root.end,
            bytes: encoder.encode(`${open.slice(0, -2)}>${addition}</${root.rawName}>`)
          }
        : { start: root.closeStart, end: root.closeStart, bytes: encoder.encode(addition) }
    ]);
  };
  const relNamespace = 'http://schemas.openxmlformats.org/package/2006/relationships';
  register('_rels/.rels', `<Relationships xmlns="${relNamespace}"></Relationships>`, (root) => {
    const children = directChildren(root, relNamespace, 'Relationship');
    if (
      children.some(
        (node) =>
          attr(node, 'Target') === GENERATION_PART && attr(node, 'TargetMode') !== 'External'
      )
    )
      return;
    const ids = new Set(children.map((node) => attr(node, 'Id')));
    let suffix = 1;
    while (ids.has(`rIdKeecoGeneration${suffix}`)) suffix++;
    return `<Relationship xmlns="${relNamespace}" Id="rIdKeecoGeneration${suffix}" Type="urn:keeco:office:relationships:generation" Target="${GENERATION_PART}"/>`;
  });
  const typesNamespace = 'http://schemas.openxmlformats.org/package/2006/content-types';
  register('[Content_Types].xml', `<Types xmlns="${typesNamespace}"></Types>`, (root) => {
    if (
      directChildren(root, typesNamespace, 'Override').some(
        (node) => attr(node, 'PartName') === `/${GENERATION_PART}`
      )
    )
      return;
    return `<Override xmlns="${typesNamespace}" PartName="/${GENERATION_PART}" ContentType="application/vnd.keeco.office-generation+xml"/>`;
  });
  const { zip } = replaceZipParts(parsed, replacements);
  return writeZip(zip);
}

export function emptyPackage(): Uint8Array {
  return zipFromParts({});
}

export function generationOutlineFromPlan(plan: unknown): GenerationOutline {
  const value = plan as GenerationOutline;
  if (!value || typeof value !== 'object')
    throw new GenerationError('commandInvalid', 'outline must be an object');
  return value;
}

export function validateOutline(outline: GenerationOutline, sourceSlideIds?: string[]): void {
  if (
    typeof outline.title !== 'string' ||
    outline.title.trim() === '' ||
    !Array.isArray(outline.pages) ||
    outline.pages.length === 0
  )
    throw new GenerationError(
      'commandInvalid',
      'outline title must be non-empty and pages must be a non-empty array'
    );
  assertOfficeControlBudget(outline);
  if (
    outline.designMode !== undefined &&
    outline.designMode !== 'preserveTemplate' &&
    outline.designMode !== 'newTheme'
  )
    throw new GenerationError(
      'commandInvalid',
      'outline.designMode must be preserveTemplate or newTheme'
    );
  const designMode = outline.designMode ?? 'preserveTemplate';
  if (
    outline.theme !== undefined &&
    !Object.hasOwn(DECK_THEMES, outline.theme) &&
    !(OFFICE_THEME_IDS as readonly string[]).includes(outline.theme)
  )
    throw new GenerationError('commandInvalid', 'outline.theme must name a supported theme');
  if (outline.replaceExisting !== undefined && typeof outline.replaceExisting !== 'boolean')
    throw new GenerationError('commandInvalid', 'outline.replaceExisting must be boolean');
  if (designMode === 'preserveTemplate' && outline.theme !== undefined)
    throw new GenerationError(
      'commandInvalid',
      '新主题必须在 outline.designMode 中明确选择 newTheme；沿用模板不能指定 theme。'
    );
  if (designMode === 'preserveTemplate' && outline.replaceExisting)
    throw new GenerationError(
      'commandInvalid',
      '沿用模板会在现有页面上生成，不能同时 replaceExisting。'
    );
  for (const [index, page] of outline.pages.entries()) {
    if (
      !page ||
      typeof page !== 'object' ||
      typeof page.title !== 'string' ||
      page.title.trim() === '' ||
      typeof page.purpose !== 'string' ||
      page.purpose.trim() === '' ||
      [...page.purpose].length > 2000
    )
      throw new GenerationError(
        'commandInvalid',
        `outline.pages[${index}] needs a non-empty title and purpose (<=2000 chars)`
      );
    if (page.layout !== undefined && !(SLIDE_LAYOUTS as readonly string[]).includes(page.layout))
      throw new GenerationError(
        'commandInvalid',
        'outline.pages layout must name a supported layout'
      );
    if (designMode === 'preserveTemplate') {
      // The same page may serve several outline pages: it is a prototype of a layout, and
      // each further use is filled into a copy (see planTemplateLayout).
      if (
        !page.templateSlideId ||
        (sourceSlideIds && !sourceSlideIds.includes(page.templateSlideId)) ||
        page.layout
      )
        throw new GenerationError(
          'commandInvalid',
          '默认沿用模板：每页必须指定真实 templateSlideId，不能指定 layout。创建新设计时请明确设置 outline.designMode=newTheme。'
        );
    }
  }
}

export function newGenerationState(
  outline: GenerationOutline,
  sourceSlideIds: string[],
  baseVersion?: number
): GenerationState {
  const id = newEntityId();
  const designMode = outline.designMode === 'newTheme' ? 'newTheme' : 'preserveTemplate';
  const state: GenerationState = {
    id,
    title: outline.title,
    format: 'pptx',
    status: 'planned',
    designMode,
    replaceExisting: outline.replaceExisting === true,
    pages: [],
    completedPages: 0,
    sourceSlideIds: [...sourceSlideIds],
    ...(baseVersion !== undefined ? { baseVersion } : {}),
    ...(designMode === 'preserveTemplate' ? { copies: [] as GenerationCopy[] } : {})
  };
  if (designMode === 'newTheme') {
    state.theme = outline.theme && outline.theme !== '' ? outline.theme : 'briefing';
  }
  for (const page of outline.pages) {
    state.pages.push({
      title: page.title,
      purpose: page.purpose,
      ...(page.layout !== undefined ? { layout: page.layout } : {}),
      ...(page.templateSlideId !== undefined ? { templateSlideId: page.templateSlideId } : {}),
      status: 'pending'
    });
  }
  return state;
}

/** Initial replacement reuses the whole create cover only once. */
export function initialReplacement(state: GenerationState, index: number): boolean {
  return (
    !state.started &&
    state.completedPages === 0 &&
    index === 0 &&
    state.replaceExisting &&
    state.designMode !== 'preserveTemplate'
  );
}

export interface GenerationSlide {
  slideId: string;
  fingerprint: string;
}

/** Called inside the compute worker. Hash the native slide XML as well as editable
 * notes and chart data that live in separate parts. Reordering a slide keeps its digest. */
export function generationSlides(content: Uint8Array, host: KernelHost): GenerationSlide[] {
  const opened = openDocument(content, host);
  const view = inspectDocument(opened).slides;
  return view.map((slide) => {
    const xmlDigest = host.sha256(opened.parts.get(slide.partName)!);
    const relationships = slide.partName.replace(/([^/]+)$/, '_rels/$1.rels');
    const rels = opened.parts.get(relationships);
    const externalParts = [
      rels ? host.sha256(rels) : null,
      slide.notes,
      slide.elements.flatMap((element) => (element.chart ? [element.chart] : []))
    ];
    return {
      slideId: slide.slideId,
      fingerprint: host.sha256(
        new TextEncoder().encode(JSON.stringify([xmlDigest, ...externalParts]))
      )
    };
  });
}

export interface TemplateLayoutCommand {
  type: 'duplicateSlide' | 'deleteSlide' | 'moveSlide';
  slideId?: string;
  sourceSlideId?: string;
  clientRef?: string;
  afterSlideId?: string;
}

export interface TemplateLayoutPlan {
  /** Slide structure commands, in the order the kernel runs them. */
  commands: TemplateLayoutCommand[];
  /** The slide each outline page is bound to; undefined until its copy has been made. */
  bindings: Array<string | undefined>;
  /** Copies to make, in outline order. `allocatedIds[clientRef]` names the new slide. */
  copies: Array<{ page: number; of: string; clientRef: string }>;
  /** Copies no outline page uses any more and nobody changed since they were made. */
  unused: GenerationCopy[];
}

/**
 * Binds every outline page of a preserved template to one slide.
 *
 * A template page is a prototype of a layout. The first page that names it takes the page
 * itself, so a one-to-one outline changes nothing; each further page takes a copy this
 * generation made of it, or needs a new one. Pages the outline does not name are left alone:
 * only copies this generation made and nobody changed are removed when they fall out of use.
 * The positions the bound slides hold are refilled in outline order.
 *
 * New slides are addressed by the clientRef the kernel resolves after the commands run.
 */
export function planTemplateLayout(
  pages: ReadonlyArray<Pick<GenerationPage, 'templateSlideId' | 'slideId'>>,
  state: Pick<GenerationState, 'completedPages' | 'copies'>,
  slides: ReadonlyArray<{ slideId: string }>,
  fingerprints: ReadonlyMap<string, string>
): TemplateLayoutPlan {
  const present = new Set(slides.map((slide) => slide.slideId));
  const bound = new Set<string>();
  const bindings: Array<string | undefined> = [];
  for (let index = 0; index < state.completedPages; index += 1) {
    const slideId = pages[index]?.slideId;
    if (!slideId || !present.has(slideId))
      throw new GenerationError(
        'commandInvalid',
        `第 ${index + 1} 页已生成的页面已不在文档中，这份大纲无法继续。可以用 office.undo 回到生成前的版本。`
      );
    bindings[index] = slideId;
    bound.add(slideId);
  }
  const copies = (state.copies ?? []).filter((copy) => present.has(copy.slideId));
  const prototypes = new Set(pages.map((page) => page.templateSlideId));
  const made: TemplateLayoutPlan['copies'] = [];
  const order: string[] = [];
  for (const [index, page] of pages.entries()) {
    const prototype = page.templateSlideId!;
    let slideId = bindings[index];
    if (!slideId) {
      // Reserve explicitly named copies for pages that use them as prototypes.
      slideId =
        !bound.has(prototype) && present.has(prototype)
          ? prototype
          : copies.find(
              (copy) =>
                copy.of === prototype && !prototypes.has(copy.slideId) && !bound.has(copy.slideId)
            )?.slideId;
      if (slideId) {
        bindings[index] = slideId;
        bound.add(slideId);
      } else {
        const clientRef = `copy-${index + 1}`;
        made.push({ page: index, of: prototype, clientRef });
        slideId = clientRef;
      }
    }
    order.push(slideId);
  }
  const unused = copies.filter((copy) => !bound.has(copy.slideId));
  for (const copy of unused) {
    if (!copy.fingerprint || fingerprints.get(copy.slideId) !== copy.fingerprint) {
      const position = slides.findIndex((slide) => slide.slideId === copy.slideId) + 1;
      throw new GenerationError(
        'commandInvalid',
        `第 ${position} 页的复制页已被编辑。请在大纲中保留此页，或先将修改另存后手动移除此页。`
      );
    }
  }

  const commands: TemplateLayoutCommand[] = [];
  const current = slides.map((slide) => slide.slideId);
  for (const copy of made) {
    const afterSlideId = order[copy.page - 1];
    commands.push({
      type: 'duplicateSlide',
      sourceSlideId: copy.of,
      clientRef: copy.clientRef,
      ...(afterSlideId ? { afterSlideId } : {})
    });
    current.splice(
      afterSlideId ? current.indexOf(afterSlideId) + 1 : current.length,
      0,
      copy.clientRef
    );
  }
  for (const copy of unused) {
    commands.push({ type: 'deleteSlide', slideId: copy.slideId });
    current.splice(current.indexOf(copy.slideId), 1);
  }
  // Fill the previously selected positions first. Extra pages add positions at the end,
  // so copying a prototype ahead of an unlisted page does not displace that page.
  const removed = new Set(unused.map((copy) => copy.slideId));
  const positions = [
    ...slides.filter((slide) => !removed.has(slide.slideId)).map((slide) => slide.slideId),
    ...made.map((copy) => copy.clientRef)
  ];
  const selected = new Set(order);
  let cursor = 0;
  const target = positions.map((id) => (selected.has(id) ? order[cursor++]! : id));
  for (const [index, id] of target.entries()) {
    if (current[index] === id) continue;
    const afterSlideId = target[index - 1];
    commands.push({ type: 'moveSlide', slideId: id, ...(afterSlideId ? { afterSlideId } : {}) });
    current.splice(current.indexOf(id), 1);
    current.splice(index, 0, id);
  }
  return { commands, bindings, copies: made, unused };
}

/** Removes the generation bookkeeping from a package that leaves or joins the Document
 * authority: an exported deck, or one imported from elsewhere. */
export function stripGeneration(content: Uint8Array, host: KernelHost): Uint8Array {
  const parsed = parseZip(content);
  if (!parsed.entries.some((item) => item.name === GENERATION_PART)) return content;
  const replacements: Record<string, Uint8Array> = {};
  const register = (
    name: string,
    namespace: string,
    child: string,
    matches: (node: ReturnType<typeof parseXml>) => boolean
  ) => {
    const entry = parsed.entries.find((item) => item.name === name);
    if (!entry) return;
    const bytes = readPartBytes(entry, host);
    const patches = directChildren(parseXml(bytes), namespace, child)
      .filter(matches)
      .map((node) => ({ start: node.start, end: node.end, bytes: new Uint8Array() }));
    if (patches.length > 0) replacements[name] = applyBytePatches(bytes, patches);
  };
  const relNamespace = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const typesNamespace = 'http://schemas.openxmlformats.org/package/2006/content-types';
  register(
    '_rels/.rels',
    relNamespace,
    'Relationship',
    (node) =>
      attr(node, 'TargetMode') !== 'External' &&
      (attr(node, 'Type') === 'urn:keeco:office:relationships:generation' ||
        attr(node, 'Target')?.replace(/^(?:\.\/|\/)/, '') === GENERATION_PART)
  );
  register(
    '[Content_Types].xml',
    typesNamespace,
    'Override',
    (node) => attr(node, 'PartName') === `/${GENERATION_PART}`
  );
  const kept = {
    entries: parsed.entries.filter((item) => item.name !== GENERATION_PART),
    comment: parsed.comment
  };
  return writeZip(replaceZipParts(kept, replacements).zip);
}

/** applyCommands surfaces kernel failures; keep the shapes here testable. */
export function kernelApply(
  kernel: typeof import('@keeco/office-kernel'),
  content: Uint8Array,
  commands: unknown[],
  host: KernelHost
): Uint8Array {
  const opened = kernel.openDocument(content, host);
  return kernel.applyCommands(opened, commands as never, host).output;
}

export function parseWithKernel(
  kernel: typeof import('@keeco/office-kernel'),
  content: Uint8Array,
  host: KernelHost
) {
  return kernel.inspectDocument(openDocument(content, host));
}

export function zipFrom(parts: Record<string, Uint8Array>): Uint8Array {
  return zipFromParts(parts);
}

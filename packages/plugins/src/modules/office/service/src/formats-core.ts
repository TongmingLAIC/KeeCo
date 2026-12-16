import { inspectTemplateSlots } from './slots.js';
import { adaptiveCommands } from './adaptive-fill.js';
import { officePlatform } from './platform.js';
import {
  applyCommands,
  composeDeck,
  createPresentation,
  deckFromTheme,
  usesBriefingTheme,
  isOfficeThemeId,
  legacyThemeTarget,
  OFFICE_THEME_IDS,
  OFFICE_THEMES,
  recolorOfficeTheme,
  themeVariantColors,
  displayList,
  exportUnmodified,
  inspectDocument,
  openDocument,
  renderSvg,
  OfficeError,
  COMMAND_REGISTRY,
  DECK_THEMES,
  parseZip,
  parseXml,
  attr,
  SLIDE_LAYOUTS,
  type KernelHost
} from '@keeco/office-kernel';
import { assertDocumentResources, validDocumentSourceName } from '@keeco/document/portable';
import { decodeTextSource, TextFormatEngine } from './text-format.js';
import { DocxFormatEngine } from './docx-format.js';
import { XlsxFormatEngine } from './xlsx-format.js';
import type { PdfFormatEngine } from './pdf-format.js';

/** Per-format capabilities report only engines mounted in the compute host. */

import {
  FORMATS,
  formatForDocumentName,
  type OfficeFormat,
  type FormatDescriptor
} from './format-capabilities.js';
export {
  FORMATS,
  isOfficeFormat,
  type OfficeFormat,
  type FormatDescriptor
} from './format-capabilities.js';

export function isSourceFormat(format: OfficeFormat): format is 'markdown' | 'text' | 'code' {
  return format === 'markdown' || format === 'text' || format === 'code';
}

export function formatForFilename(name: string): OfficeFormat | null {
  return validDocumentSourceName(name) ? formatForDocumentName(name) : null;
}

/**
 * Legacy attachmentFormat trusts bytes over names: OOXML/PDF detect from the
 * content; markdown/text/code are accepted as their declared alias. A
 * filename extension, when present, must alias to the same format.
 */
export function resolveFormat(content: Uint8Array, stored: OfficeFormat | ''): OfficeFormat | null {
  assertDocumentResources(content.length, 'Office 格式识别');
  if (content.length === 0) return null;
  if (stored !== '' && isSourceFormat(stored)) {
    if (content[0] === 0x50 && content[1] === 0x4b) return null;
    if (content[0] === 0x25 && content[1] === 0x50 && content[2] === 0x44 && content[3] === 0x46)
      return null;
    try {
      decodeTextSource(content);
      return stored;
    } catch {
      return null;
    }
  }
  let detected: OfficeFormat | null = null;
  if (
    content.length > 4 &&
    content[0] === 0x25 &&
    content[1] === 0x50 &&
    content[2] === 0x44 &&
    content[3] === 0x46 &&
    content[4] === 0x2d
  )
    detected = 'pdf';
  else {
    try {
      const parts = new Set(parseZip(content).entries.map((entry) => entry.name));
      const matches = [
        parts.has('ppt/presentation.xml') ? 'pptx' : null,
        parts.has('word/document.xml') ? 'docx' : null,
        parts.has('xl/workbook.xml') ? 'xlsx' : null
      ].filter((format): format is OfficeFormat => format !== null);
      if (matches.length === 1) detected = matches[0]!;
    } catch {
      return null;
    }
  }
  return stored === '' || stored === detected ? detected : null;
}

export function resolveImportFormat(content: Uint8Array, name: string): OfficeFormat | null {
  const alias = formatForFilename(name);
  if (name.lastIndexOf('.') > 0 && alias === null) return null;
  const binary = resolveFormat(content, '');
  if (binary) return alias === null || alias === binary ? binary : null;
  return alias && isSourceFormat(alias) ? resolveFormat(content, alias) : null;
}

/**
 * The per-format document model seam from runtime/engine.go. PPTX routes to
 * the embedded kernel; each other format owns its implemented operations and
 * refuses incomplete ones without advertising a partial engine as ready.
 */
export interface EngineResult {
  document: Uint8Array;
  metadata: unknown;
}

/** Legacy render metadata: exactly one slide, svg inline, plus F3 coverage.
 *  The service also publishes the bytes as a preview attachment (Go did);
 *  HTTP callers consume `preview` and download, they do not rely on the
 *  inline copy. */
export interface RenderResult {
  svg: string;
  slideId: string;
  f3: 'pass' | 'fail';
  profile: string;
  coverage: { total: number; rendered: number; missing: string[]; unsupportedVisuals: string[] };
}

export interface FormatEngine {
  readonly descriptor: FormatDescriptor;
  capabilities(): unknown;
  create(title: string, theme: string, variant?: string): EngineResult;
  inspect(content: Uint8Array, host: KernelHost): EngineResult;
  apply(
    content: Uint8Array,
    commands: unknown,
    host: KernelHost,
    assets: Map<string, Uint8Array>
  ): EngineResult;
  compose(
    content: Uint8Array,
    plan: unknown,
    host: KernelHost,
    options?: { singleSlide?: boolean }
  ): EngineResult;
  export(content: Uint8Array, host: KernelHost): EngineResult;
  render(content: Uint8Array, target: string, host: KernelHost): RenderResult;
}

class PptxEngine implements FormatEngine {
  readonly descriptor = FORMATS.pptx;

  capabilities(): unknown {
    return {
      format: 'pptx',
      protocolVersion: 'office.commands.v1',
      themes: [...Object.keys(DECK_THEMES), ...OFFICE_THEME_IDS],
      layouts: SLIDE_LAYOUTS,
      commands: COMMAND_REGISTRY
    };
  }

  create(title: string, theme: string, variant?: string): EngineResult {
    const requested = theme.trim() === '' ? 'briefing' : theme;
    const legacy = isOfficeThemeId(requested) ? undefined : legacyThemeTarget(requested);
    const themeId = legacy?.themeId ?? (isOfficeThemeId(requested) ? requested : undefined);
    let content: Uint8Array;
    if (themeId) {
      const colors = themeVariantColors(themeId, legacy?.variantId ?? variant);
      const packaged = officePlatform().theme(themeId);
      content = deckFromTheme(colors ? recolorOfficeTheme(packaged, colors) : packaged, title);
    } else {
      content = createPresentation(title, theme === '' ? undefined : (theme as never));
    }
    return { document: content, metadata: inspectView(content) };
  }

  inspect(content: Uint8Array): EngineResult {
    // The kernel parses and validates; the canonical bytes of an unmodified
    // package are the input bytes themselves (raw local records preserved).
    return { document: content, metadata: inspectView(content) };
  }

  apply(
    content: Uint8Array,
    commands: unknown,
    host: KernelHost,
    assets: Map<string, Uint8Array>
  ): EngineResult {
    const assetHost: KernelHost = {
      ...host,
      asset(id: string): Uint8Array {
        const bytes = assets.get(id);
        if (!bytes) throw new Error(`office: asset ${id} is not authorized for this invocation`);
        return bytes;
      }
    };
    const opened = openDocument(content, assetHost);
    const output = applyCommands(opened, commands as never, assetHost);
    return {
      document: output.output,
      metadata: {
        inspect: inspectTemplateSlots(inspectDocument(openDocument(output.output, assetHost))),
        ...(Object.keys(output.allocatedIds).length > 0
          ? { allocatedIds: output.allocatedIds }
          : {})
      }
    };
  }

  compose(
    content: Uint8Array,
    plan: unknown,
    host: KernelHost,
    options?: { singleSlide?: boolean }
  ): EngineResult {
    const opened = openDocument(content, host);
    const sourceSlides = opened.model.slides.map((slide) => slide.slideId);
    const input = plan as import('@keeco/office-kernel').DeckPlan;
    const deck =
      input && Array.isArray(input.slides)
        ? { ...input, slides: input.slides.map((spec) => ({ ...spec })) }
        : input;
    if (deck.reuseTemplateSlides && Array.isArray(deck.slides)) {
      for (const spec of deck.slides) {
        const source = opened.model.slides.find((slide) => slide.slideId === spec.templateSlideId);
        if (!source) throw new Error('Template page is missing; inspect the current document.');
        if (spec.slots !== undefined) continue;
        const editable = source.elements.filter(
          (item) =>
            item.kind === 'shape' &&
            item.capability === 'editableVerified' &&
            item.paragraphs.length > 0
        );
        const title = spec.titleElementId
          ? editable.find((item) => item.elementId === spec.titleElementId)
          : (editable.find((item) => /title/i.test(item.name)) ?? editable[0]);
        const body = spec.bodyElementId
          ? editable.find((item) => item.elementId === spec.bodyElementId)
          : (editable.find((item) => item !== title && /(body|content|text)/i.test(item.name)) ??
            editable.find((item) => item !== title));
        if (!title || (spec.bullets !== undefined && (!body || body === title)))
          throw new Error(
            'Template text elements must belong to this page and title/body must be distinct.'
          );
        spec.titleElementId = title.elementId;
        if (spec.textBodies !== undefined) {
          if (
            !Array.isArray(spec.textBodies) ||
            spec.textBodies.some(
              (target) =>
                !target ||
                target.elementId === title.elementId ||
                !editable.some((item) => item.elementId === target.elementId)
            )
          )
            throw new Error(
              'Every textBodies target must be an inspected body frame on this template page, distinct from its title.'
            );
        } else if (body) spec.bodyElementId = body.elementId;
      }
    }
    const commands = composeDeck(
      deck.designMode === 'newTheme' && deck.theme === undefined && usesBriefingTheme(opened.parts)
        ? { ...deck, theme: 'briefing' }
        : deck,
      undefined,
      sourceSlides,
      opened.model,
      options?.singleSlide
        ? (slideId, spec) => {
            const view = inspectDocument(opened);
            return adaptiveCommands(
              view.slides.find((s) => s.slideId === slideId)!,
              view.pageHeightEmu,
              spec.title,
              spec.slots
            );
          }
        : undefined
    );
    const currentTheme = opened.parts.get('ppt/theme/theme1.xml');
    if (
      deck.designMode === 'newTheme' &&
      isOfficeThemeId(deck.theme ?? '') &&
      (!currentTheme ||
        attr(parseXml(currentTheme), 'name') !==
          OFFICE_THEMES[deck.theme as keyof typeof OFFICE_THEMES].name)
    ) {
      // A native theme in the generation plan is an explicit design choice.
      // Installing only a layout left the old master/colors in the saved deck.
      // Keep an existing variant when the chosen theme family already matches.
      commands.unshift({ type: 'rearrangeTheme', theme: deck.theme as keyof typeof OFFICE_THEMES });
    }
    const output = applyCommands(opened, commands, host, options);
    return {
      document: output.output,
      metadata: {
        inspect: inspectTemplateSlots(inspectDocument(openDocument(output.output, host)))
      }
    };
  }

  export(content: Uint8Array): EngineResult {
    return { document: exportUnmodified(openDocument(content, currentHost())), metadata: {} };
  }

  render(content: Uint8Array, target: string): RenderResult {
    const opened = openDocument(content, currentHost());
    // Legacy kernel contract: one slide per render, defaulting to the first;
    // an unknown slide is targetMissing, never a silent empty vector.
    const slideId = target !== '' ? target : (opened.model.slides[0]?.slideId ?? '');
    if (slideId === '' || !opened.model.slides.some((slide) => slide.slideId === slideId))
      throw new OfficeError('targetMissing', 'Slide not found.');
    const list = displayList(opened.model, slideId, opened.parts);
    return {
      svg: renderSvg(list),
      slideId,
      f3: list.coverage.missing.length === 0 ? 'pass' : 'fail',
      profile: list.profile,
      coverage: { ...list.coverage, unsupportedVisuals: list.unsupportedVisuals }
    };
  }
}

/** Base compute host: Node crypto/zlib; the service runs it inside the worker. */
const currentHost = (): KernelHost => officePlatform().host;

export const pptxEngine: FormatEngine = new PptxEngine();
export const docxEngine = new DocxFormatEngine();
export const xlsxEngine = new XlsxFormatEngine();
export function getPdfEngine(): PdfFormatEngine {
  const pdf = officePlatform().pdf;
  if (!pdf) throw new OfficeError('operationUnsupported', '此宿主尚未装配 PDF 文档处理。');
  return pdf;
}

export function engineForFormat(
  format: OfficeFormat
): FormatEngine | TextFormatEngine | DocxFormatEngine | XlsxFormatEngine | PdfFormatEngine {
  if (format === 'pptx') return pptxEngine;
  if (format === 'docx') return docxEngine;
  if (format === 'xlsx') return xlsxEngine;
  if (format === 'pdf') return getPdfEngine();
  if (isSourceFormat(format)) return new TextFormatEngine(format);
  throw new Error(`office: format ${format} engine is pending P14-5c`);
}

function inspectView(content: Uint8Array): unknown {
  return inspectTemplateSlots(inspectDocument(openDocument(content, currentHost())));
}

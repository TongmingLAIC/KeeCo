import { assertDocumentResources, type PdfRegion } from '@keeco/document';
import { OfficeError } from '@keeco/office-kernel';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parsePdfInspectTarget, type PdfInspectTarget } from './review-scope.js';
import { PDF_NOTE_COMMANDS } from './pdf-commands.js';

const pdfAssets = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

interface PdfResult {
  document: Uint8Array;
  metadata: Record<string, unknown>;
}

function invalid(message = 'PDF cannot be parsed within the supported limits.'): never {
  throw new OfficeError('packageInvalid', message);
}

function unsupported(operation: string): never {
  throw new OfficeError('operationUnsupported', `PDF ${operation} is not available yet.`);
}

function finitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function annotationText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && 'str' in value) {
    const text = (value as { str?: unknown }).str;
    if (typeof text === 'string') return text;
  }
  return '';
}

/** Only expose a whole PDF.js text item when its glyph box is wholly inside
 * the sealed display-space region. Partial overlap cannot safely reveal the
 * whole string because one item may span both sides of the review boundary. */
function positionedRegionText(
  item: { dir: string; transform: number[]; width: number },
  style: { vertical: boolean; ascent: number; descent: number } | undefined,
  viewport: readonly number[],
  region: PdfRegion
): 'inside' | 'outside' | 'partial' | 'unavailable' {
  const transform = item.transform;
  const ascent = style?.ascent;
  const descent = style?.descent;
  if (
    item.dir !== 'ltr' ||
    style?.vertical !== false ||
    typeof ascent !== 'number' ||
    typeof descent !== 'number' ||
    !Number.isFinite(ascent) ||
    !Number.isFinite(descent) ||
    ascent <= 0 ||
    descent > 0 ||
    !Number.isFinite(item.width) ||
    item.width <= 0 ||
    transform.length !== 6 ||
    viewport.length !== 6 ||
    !transform.every(Number.isFinite) ||
    !viewport.every(Number.isFinite)
  )
    return 'unavailable';
  const [va, vb, vc, vd, ve, vf] = viewport;
  const [ta, tb, tc, td, te, tf] = transform;
  const a = va! * ta! + vc! * tb!;
  const b = vb! * ta! + vd! * tb!;
  const c = va! * tc! + vc! * td!;
  const d = vb! * tc! + vd! * td!;
  const x = va! * te! + vc! * tf! + ve!;
  const y = vb! * te! + vd! * tf! + vf!;
  const advanceScale = Math.hypot(a, b);
  if (!Number.isFinite(advanceScale) || advanceScale <= 0) return 'unavailable';
  const dx = (a / advanceScale) * item.width;
  const dy = (b / advanceScale) * item.width;
  const corners: Array<[number, number]> = [
    [x + c * descent, y + d * descent],
    [x + c * ascent, y + d * ascent],
    [x + dx + c * descent, y + dy + d * descent],
    [x + dx + c * ascent, y + dy + d * ascent]
  ];
  if (corners.some(([px, py]) => !Number.isFinite(px) || !Number.isFinite(py)))
    return 'unavailable';
  const xs = corners.map(([px]) => px);
  const ys = corners.map(([, py]) => py);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  if (
    left >= region.xMinPt &&
    right <= region.xMaxPt &&
    top >= region.yMinPt &&
    bottom <= region.yMaxPt
  )
    return 'inside';
  if (
    right <= region.xMinPt ||
    left >= region.xMaxPt ||
    bottom <= region.yMinPt ||
    top >= region.yMaxPt
  )
    return 'outside';
  return 'partial';
}

/** A PDF outline entry with its resolved one-based target page (0 if unknown). */
interface PdfOutlineEntry {
  title: string;
  page: number;
  level: number;
}

const OUTLINE_LIMIT = 500;

/** Resolve a named or explicit destination to a one-based page number. */
async function outlinePage(pdf: PDFDocumentProxy, dest: unknown): Promise<number> {
  let target = dest;
  if (typeof target === 'string') target = await pdf.getDestination(target);
  if (!Array.isArray(target) || !target.length) return 0;
  const ref = target[0];
  try {
    // A page reference resolves through getPageIndex; a raw page number is 1-based.
    if (ref && typeof ref === 'object' && 'num' in ref && 'gen' in ref) {
      const index = await pdf.getPageIndex(ref as never);
      return Number.isInteger(index) && index >= 0 ? index + 1 : 0;
    }
    if (typeof ref === 'number' && Number.isInteger(ref) && ref >= 0) return ref + 1;
  } catch {
    return 0;
  }
  return 0;
}

/** Flatten the outline tree depth-first, bounded by entry count. Each entry's
 *  page is resolved from its destination; unresolved destinations read as 0. */
async function pdfOutline(pdf: PDFDocumentProxy): Promise<PdfOutlineEntry[]> {
  const raw = await pdf.getOutline();
  const entries: PdfOutlineEntry[] = [];
  const visit = async (nodes: unknown, level: number): Promise<void> => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (entries.length >= OUTLINE_LIMIT) return;
      const item = node as Record<string, unknown>;
      const title = typeof item['title'] === 'string' ? item['title'].trim() : '';
      const page = await (title ? outlinePage(pdf, item['dest']) : 0);
      if (title) entries.push({ title: title.slice(0, 200), page, level });
      if (entries.length >= OUTLINE_LIMIT) return;
      await visit(item['items'], title ? level + 1 : level);
    }
  };
  await visit(raw, 0);
  return entries;
}

async function withPdf<T>(
  content: Uint8Array,
  read: (pdf: PDFDocumentProxy) => Promise<T>
): Promise<T> {
  assertDocumentResources(content.length, 'PDF 读取');
  if (
    content.length < 8 ||
    content[0] !== 0x25 ||
    content[1] !== 0x50 ||
    content[2] !== 0x44 ||
    content[3] !== 0x46 ||
    content[4] !== 0x2d
  )
    invalid();
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({
    data: Uint8Array.from(content),
    enableXfa: false,
    useSystemFonts: false,
    disableFontFace: true,
    cMapUrl: join(pdfAssets, 'cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: join(pdfAssets, 'standard_fonts/'),
    wasmUrl: join(pdfAssets, 'wasm/'),
    stopAtErrors: true,
    maxImageSize: 32_000_000,
    verbosity: 0
  });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages < 1) invalid('PDF 没有页面。');
    return await read(pdf);
  } catch (error) {
    if (error instanceof OfficeError) throw error;
    invalid();
  } finally {
    await loading.destroy();
  }
}

/**
 * Bounded native PDF computation. Text notes and page rotation preserve the
 * original page content streams; signed or encrypted originals stay read-only.
 */
export class PdfFormatEngine {
  /** Bounded page images for model vision; original PDF bytes remain untouched. */
  async renderPages(content: Uint8Array, options: { fromPage?: number; count?: number } = {}) {
    const fromPage = options.fromPage ?? 1;
    const count = options.count ?? 1;
    if (
      !Number.isSafeInteger(fromPage) ||
      fromPage < 1 ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 4
    )
      invalid('Select one to four PDF pages per read.');
    return withPdf(content, async (pdf) => {
      if (fromPage > pdf.numPages) invalid('PDF page is out of range.');
      const { createCanvas, GlobalFonts } = await import('@napi-rs/canvas');
      // Node canvas cannot resolve the browser's local() CJK substitutions.
      // Alias the standard unembedded Simplified Chinese font to a real host
      // family, preferring a regular face. Embedded font paths remain PDF.js's.
      const families = GlobalFonts.families;
      const candidates = [
        'Noto Serif CJK SC',
        'Noto Serif SC',
        'Source Han Serif SC',
        'Songti SC',
        'SimSun',
        'AR PL UMing CN',
        'Arial Unicode MS',
        'PingFang SC',
        'Noto Sans CJK SC',
        'Noto Sans SC',
        'Hiragino Sans GB'
      ];
      const available = candidates.flatMap((name) => {
        const family = families.find((item) => item.family === name);
        return family ? [family] : [];
      });
      const fallback =
        available.find((family) =>
          family.styles.some((style) => style.weight === 400 && style.style === 'normal')
        ) ?? available[0];
      if (fallback) {
        for (const name of ['STSong', 'STSongStd']) {
          if (!GlobalFonts.has(name)) GlobalFonts.setAlias(fallback.family, name);
        }
      }
      const pages: Array<{ page: number; width: number; height: number; png: string }> = [];
      for (
        let pageNumber = fromPage;
        pageNumber < fromPage + count && pageNumber <= pdf.numPages;
        pageNumber++
      ) {
        const page = await pdf.getPage(pageNumber);
        const natural = page.getViewport({ scale: 1 });
        if (!finitePositive(natural.width) || !finitePositive(natural.height)) invalid();
        const viewport = page.getViewport({
          scale: Math.min(2, 2048 / Math.max(natural.width, natural.height))
        });
        const width = Math.ceil(viewport.width),
          height = Math.ceil(viewport.height);
        const canvas = createCanvas(width, height);
        await page.render({
          canvas: canvas as unknown as HTMLCanvasElement,
          canvasContext: canvas.getContext('2d') as unknown as CanvasRenderingContext2D,
          viewport
        }).promise;
        pages.push({
          page: pageNumber,
          width,
          height,
          png: canvas.toBuffer('image/png').toString('base64')
        });
        page.cleanup();
      }
      return {
        pageCount: pdf.numPages,
        pages,
        nextPage: fromPage + pages.length <= pdf.numPages ? fromPage + pages.length : null,
        coverage: fromPage === 1 && pages.length === pdf.numPages ? 'complete' : 'partial'
      };
    });
  }

  capabilities(): Record<string, unknown> {
    return {
      format: 'pdf',
      protocolVersion: 'office.commands.v1',
      commands: [...PDF_NOTE_COMMANDS],
      editable: true,
      composable: false,
      creatable: false,
      readonly: false,
      commandSchemas: {
        addPdfNote: {
          type: 'object',
          required: ['type', 'page', 'xPt', 'yPt', 'text'],
          additionalProperties: false,
          properties: {
            type: { const: 'addPdfNote' },
            page: { type: 'integer', minimum: 1 },
            xPt: { type: 'number' },
            yPt: { type: 'number' },
            text: { type: 'string', minLength: 1 },
            clientRef: { type: 'string' }
          }
        },
        setPdfNote: {
          type: 'object',
          required: ['type', 'page', 'annotationId', 'text'],
          additionalProperties: false,
          properties: {
            type: { const: 'setPdfNote' },
            page: { type: 'integer', minimum: 1 },
            annotationId: { type: 'string' },
            text: { type: 'string', minLength: 1 }
          }
        },
        removePdfNote: {
          type: 'object',
          required: ['type', 'page', 'annotationId'],
          additionalProperties: false,
          properties: {
            type: { const: 'removePdfNote' },
            page: { type: 'integer', minimum: 1 },
            annotationId: { type: 'string' }
          }
        },
        rotatePdfPage: {
          type: 'object',
          required: ['type', 'page', 'degrees'],
          additionalProperties: false,
          properties: {
            type: { const: 'rotatePdfPage' },
            page: { type: 'integer', minimum: 1 },
            degrees: { enum: [90, 180, 270, -90] }
          }
        },
        deletePdfPage: {
          type: 'object',
          required: ['type', 'page'],
          additionalProperties: false,
          properties: {
            type: { const: 'deletePdfPage' },
            page: { type: 'integer', minimum: 1 }
          }
        },
        insertPdfPage: {
          type: 'object',
          required: ['type', 'page'],
          additionalProperties: false,
          properties: {
            type: { const: 'insertPdfPage' },
            page: { type: 'integer', minimum: 1 }
          }
        }
      },
      note: 'PDF supports native Text notes, page rotation, deleting a page and inserting a blank page after a page (sized to match it). xPt/yPt are PDF crop-page coordinates in points, with the native bottom-left origin. Use page and annotationId from inspect for updates/removal. Signed/encrypted files are read-only. Deleting the last remaining page is refused. Body editing, OCR and PDF creation are not supported.'
    };
  }

  create(): never {
    return unsupported('create');
  }

  async inspect(content: Uint8Array, rawTarget?: PdfInspectTarget): Promise<PdfResult> {
    const target = parsePdfInspectTarget(rawTarget);
    if (target === undefined)
      throw new OfficeError('operationInvalid', 'Invalid PDF inspect target.');
    const { pdfWriteState } = await import('./pdf-edits.js');
    const writable = await pdfWriteState(content);
    return withPdf(content, async (pdf) => {
      const pages: Array<Record<string, unknown>> = [];
      const text: string[] = [];
      let textLength = 0;
      let firstTextOffset: number | undefined;
      const textTruncated = false;
      let regionPositionStatus: 'available' | 'partial' | 'unavailable' = 'unavailable';
      if (target && target.page > pdf.numPages)
        throw new OfficeError(
          'targetMissing',
          `PDF 共 ${pdf.numPages} 页，请求的第 ${target.page} 页不存在。`
        );
      const firstPage = target?.page ?? 1;
      const lastPage = target?.page ?? pdf.numPages;
      for (let number = firstPage; number <= lastPage; number += 1) {
        const page = await pdf.getPage(number);
        const xMin = page.view[0]!;
        const yMin = page.view[1]!;
        const xMax = page.view[2]!;
        const yMax = page.view[3]!;
        if (
          !Number.isFinite(xMin) ||
          !Number.isFinite(yMin) ||
          !Number.isFinite(xMax) ||
          !Number.isFinite(yMax) ||
          !finitePositive(xMax - xMin) ||
          !finitePositive(yMax - yMin)
        )
          invalid('PDF page geometry is invalid.');
        const viewport = page.getViewport({ scale: 1 });
        if (!finitePositive(viewport.width) || !finitePositive(viewport.height))
          invalid('PDF display geometry is invalid.');
        const rawAnnotations = await page.getAnnotations();
        assertDocumentResources(Buffer.byteLength(JSON.stringify(rawAnnotations)), 'PDF 注释读取');
        const annotations = rawAnnotations.map((raw) => {
          const item = raw as unknown as Record<string, unknown>;
          const rect = Array.isArray(item['rect']) ? item['rect'] : [];
          return {
            annotationId: typeof item['id'] === 'string' ? item['id'] : '',
            objectNumber:
              typeof item['id'] === 'string' && /^\d+R$/.test(item['id'])
                ? Number.parseInt(item['id'], 10)
                : 0,
            type: typeof item['subtype'] === 'string' ? item['subtype'] : 'unknown',
            text: annotationText(item['contentsObj'] ?? item['contents']),
            rect: rect.length === 4 && rect.every((value) => Number.isFinite(value)) ? rect : [],
            editable:
              writable.editable &&
              item['subtype'] === 'Text' &&
              typeof item['id'] === 'string' &&
              /^\d+R(?:\d+)?$/.test(item['id']) &&
              !(Number(item['annotationFlags'] ?? 0) & (64 | 128 | 512))
          };
        });
        const pageMetadata: Record<string, unknown> = {
          page: number,
          widthPt: xMax - xMin,
          heightPt: yMax - yMin,
          displayWidthPt: viewport.width,
          displayHeightPt: viewport.height,
          viewBox: [xMin, yMin, xMax, yMax],
          rotation: page.rotate,
          annotations
        };
        pages.push(pageMetadata);
        if (
          !textTruncated &&
          (target === null || target.page === number) &&
          !target?.annotationId
        ) {
          const extracted = await page.getTextContent();
          const region = target?.page === number ? target.region : undefined;
          let positioned = 0;
          let uncertain = 0;
          let hasText = false;
          for (const item of extracted.items) {
            if (!('str' in item) || typeof item.str !== 'string' || item.str === '') continue;
            if (region) {
              const location = positionedRegionText(
                item,
                extracted.styles[item.fontName],
                viewport.transform,
                region
              );
              if (location === 'unavailable' || location === 'partial') uncertain += 1;
              else positioned += 1;
              if (location !== 'inside') continue;
            }
            if (text.length > 0) {
              text.push(' ');
              textLength++;
            }
            if (!hasText && item.str.trim()) {
              hasText = true;
              if (target === null) {
                // Match UTF-16 offsets in the joined, trimmed text used for attachment reads.
                const start = textLength + item.str.length - item.str.trimStart().length;
                firstTextOffset ??= start;
                pageMetadata['textOffset'] = start - firstTextOffset;
              }
            }
            text.push(item.str);
            textLength += item.str.length;
          }
          if (target === null) pageMetadata['hasExtractableText'] = hasText;
          if (region) {
            regionPositionStatus =
              positioned === 0 && uncertain > 0
                ? 'unavailable'
                : uncertain > 0
                  ? 'partial'
                  : 'available';
            pageMetadata['text'] = text.join('').trim();
            pageMetadata['truncated'] = textTruncated;
            pageMetadata['textPositionStatus'] = regionPositionStatus;
          }
        }
        if (target?.page === number && !target.region && !target.annotationId) {
          if (target.endCharacter !== undefined) {
            // Keep this coordinate space untrimmed: leading/trailing whitespace
            // and synthetic item separators participate in the scalar offsets.
            const characters = [...text.join('')];
            if (target.endCharacter > characters.length)
              throw new OfficeError(
                'operationInvalid',
                'PDF text selection is outside the selected page.'
              );
            pageMetadata['text'] = characters
              .slice(target.startCharacter, target.endCharacter)
              .join('');
            pageMetadata['startCharacter'] = target.startCharacter;
            pageMetadata['endCharacter'] = target.endCharacter;
            pageMetadata['annotations'] = [];
          } else pageMetadata['text'] = text.join('').trim();
          pageMetadata['truncated'] = textTruncated;
          pageMetadata['textPositionStatus'] = 'unavailable';
        }
        page.cleanup();
      }
      const metadata = await pdf.getMetadata();
      const info = metadata.info as Record<string, unknown>;
      if (target !== null) {
        const selected = pages.find((page) => page['page'] === target.page);
        if (!selected) throw new OfficeError('targetMissing', 'PDF page not found.');
        if (target.region) {
          if (
            target.region.xMaxPt > (selected['displayWidthPt'] as number) ||
            target.region.yMaxPt > (selected['displayHeightPt'] as number)
          )
            throw new OfficeError('operationInvalid', 'PDF region is outside the selected page.');
          selected['annotations'] = [];
        }
        if (target.annotationId) {
          const annotation = (selected['annotations'] as Array<Record<string, unknown>>).find(
            (item) => item['annotationId'] === target.annotationId
          );
          if (!annotation) throw new OfficeError('targetMissing', 'PDF annotation not found.');
          selected['annotations'] = [annotation];
        }
      }
      const outline = target === null ? await pdfOutline(pdf) : [];
      return {
        document: content,
        metadata: {
          kind: 'pdf',
          title: typeof info['Title'] === 'string' ? info['Title'] : '',
          pageCount: pdf.numPages,
          pages,
          ...(outline.length ? { outline } : {}),
          ...writable,
          annotationEditable: writable.editable,
          pageRotationEditable: writable.editable,
          pageStructureEditable: writable.editable,
          ...(target === null ? { text: text.join('').trim() } : { partial: true, target }),
          textExtraction:
            target === null
              ? 'pdfjs'
              : target.endCharacter !== undefined
                ? 'pdfjsCharactersV1'
                : target.region
                  ? regionPositionStatus === 'unavailable'
                    ? 'unavailable'
                    : 'pdfjsRegion'
                  : target.annotationId
                    ? 'unavailable'
                    : 'pdfjsPage',
          textTruncated,
          statistics: { pages: pdf.numPages }
        }
      };
    });
  }

  async apply(content: Uint8Array, commands: unknown): Promise<PdfResult> {
    const { applyPdfEdits } = await import('./pdf-edits.js');
    const output = await applyPdfEdits(content, commands);
    const inspected = await this.inspect(output.content);
    return {
      ...inspected,
      metadata: { ...inspected.metadata, createdPdfNotes: output.createdNotes }
    };
  }

  compose(): never {
    return unsupported('compose');
  }

  async export(content: Uint8Array): Promise<PdfResult> {
    await withPdf(content, async () => undefined);
    return { document: content, metadata: { kind: 'pdf', title: '' } };
  }

  async render(content: Uint8Array): Promise<{ pdfBytes: Uint8Array }> {
    await withPdf(content, async () => undefined);
    return { pdfBytes: content };
  }
}

import { newEntityId } from '@keeco/ids';
import { assertDocumentResources, DocumentResourceError } from '@keeco/document/portable';
import { OfficeError, assertOfficeControlBudget } from '@keeco/office-kernel';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  EncryptedPDFError,
  degrees,
  type PDFObject,
  type PDFPage
} from 'pdf-lib';

const name = PDFName.of;
const LOCKED_FLAGS = 64 | 128 | 512;
export const PDF_NOTE_COMMANDS = [
  'addPdfNote',
  'setPdfNote',
  'removePdfNote',
  'rotatePdfPage',
  'deletePdfPage',
  'insertPdfPage'
] as const;

export type PdfWriteState = { editable: boolean; readOnlyCode?: string; readOnlyReason?: string };
function unsupported(message: string): never {
  throw new OfficeError('operationUnsupported', message);
}
function invalid(message = 'Invalid PDF annotation command.'): never {
  throw new OfficeError('operationInvalid', message);
}

async function load(content: Uint8Array) {
  assertDocumentResources(content.length, 'Office 文件处理');
  return PDFDocument.load(content, {
    updateMetadata: false,
    throwOnInvalidObject: true,
    ignoreEncryption: false
  });
}
function writeState(pdf: PDFDocument): PdfWriteState {
  const objects = pdf.context.enumerateIndirectObjects();
  assertDocumentResources(objects.length * 256, 'PDF 编辑对象索引');
  if (pdf.getPageCount() < 1)
    return {
      editable: false,
      readOnlyCode: 'unsupported',
      readOnlyReason: 'PDF 没有可编辑页面。'
    };
  // Signature fields/values may be direct dictionaries nested in AcroForm or
  // Perms. Inspect direct containers too; indirect targets are already roots.
  const pending = objects.map(([, object]) => object);
  const seen = new Set<PDFObject>();
  while (pending.length) {
    const object = pending.pop()!;
    if (seen.has(object)) continue;
    seen.add(object);
    assertDocumentResources(seen.size * 128, 'PDF 签名检查');
    if (object instanceof PDFDict) {
      if (
        object.get(name('FT'))?.toString() === '/Sig' ||
        object.get(name('Type'))?.toString() === '/Sig' ||
        object.has(name('ByteRange'))
      )
        return {
          editable: false,
          readOnlyCode: 'signed',
          readOnlyReason: 'Signed PDF files are read-only.'
        };
      for (const value of object.values()) pending.push(value);
    } else if (object instanceof PDFArray) {
      for (const value of object.asArray()) pending.push(value);
    }
  }
  return { editable: true };
}
export async function pdfWriteState(content: Uint8Array): Promise<PdfWriteState> {
  try {
    return writeState(await load(content));
  } catch (error) {
    if (error instanceof DocumentResourceError)
      return { editable: false, readOnlyCode: 'resource_budget', readOnlyReason: error.message };
    return {
      editable: false,
      readOnlyCode: error instanceof EncryptedPDFError ? 'encrypted' : 'unsupported',
      readOnlyReason:
        error instanceof EncryptedPDFError
          ? 'Encrypted PDF files are read-only.'
          : 'This PDF can be read but cannot be safely edited.'
    };
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    // eslint-disable-next-line no-control-regex -- Reject control characters in native note strings.
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)
  )
    invalid('PDF 注释文字不能为空或含有无效控制字符。');
  return value;
}
function annotationRefId(ref: PDFRef) {
  return `${ref.objectNumber}R${ref.generationNumber || ''}`;
}
function annotations(page: PDFPage): PDFArray | undefined {
  return page.node.lookupMaybe(name('Annots'), PDFArray);
}
function noteTarget(
  pdf: PDFDocument,
  page: PDFPage,
  id: unknown
): { ref: PDFRef; note: PDFDict; index: number } {
  if (typeof id !== 'string' || !/^\d+R(?:\d+)?$/.test(id))
    invalid('Use the annotationId returned by inspect.');
  const list = annotations(page);
  const index =
    list?.asArray().findIndex((item) => item instanceof PDFRef && annotationRefId(item) === id) ??
    -1;
  if (!list || index < 0)
    throw new OfficeError('targetMissing', 'PDF note not found on the selected page.');
  const ref = list.get(index);
  if (!(ref instanceof PDFRef)) invalid();
  const note = pdf.context.lookup(ref, PDFDict);
  if (note.get(name('Subtype'))?.toString() !== '/Text')
    unsupported('Only PDF text notes can be edited.');
  const flags = note.lookupMaybe(name('F'), PDFNumber)?.asNumber() ?? 0;
  if (flags & LOCKED_FLAGS) unsupported('This PDF note is locked or read-only.');
  const occurrences = pdf.getPages().reduce(
    (sum, item) =>
      sum +
      (annotations(item)
        ?.asArray()
        .filter((entry) => entry === ref).length ?? 0),
    0
  );
  if (occurrences !== 1) unsupported('Shared PDF annotations cannot be edited independently.');
  return { ref, note, index };
}
function writableAnnotations(page: PDFPage): PDFArray {
  // Detach a possibly shared Annots array; editing one page must not affect another.
  const array = annotations(page)?.clone(page.doc.context) ?? page.doc.context.obj([]);
  page.node.set(name('Annots'), array);
  return array;
}

/** Edit native annotation dictionaries without drawing on any page content stream. */
export async function applyPdfEdits(
  content: Uint8Array,
  raw: unknown
): Promise<{ content: Uint8Array; createdNotes: { clientRef: string; annotationId: string }[] }> {
  assertOfficeControlBudget(raw);
  if (!Array.isArray(raw) || raw.length < 1) invalid('PDF edits require at least one command.');
  let pdf: PDFDocument;
  try {
    pdf = await load(content);
  } catch {
    return unsupported('This PDF cannot be safely edited.');
  }
  const status = writeState(pdf);
  if (!status.editable) unsupported(status.readOnlyReason!);
  const createdNotes: { clientRef: string; annotationId: string }[] = [];
  for (const value of raw) {
    if (!record(value) || typeof value['type'] !== 'string') invalid();
    const type = value['type'];
    if (!PDF_NOTE_COMMANDS.includes(type as (typeof PDF_NOTE_COMMANDS)[number]))
      unsupported(`Unsupported PDF command: ${type}.`);
    const fields =
      type === 'addPdfNote'
        ? ['type', 'page', 'xPt', 'yPt', 'text', 'clientRef']
        : type === 'setPdfNote'
          ? ['type', 'page', 'annotationId', 'text']
          : type === 'removePdfNote'
            ? ['type', 'page', 'annotationId']
            : type === 'deletePdfPage' || type === 'insertPdfPage'
              ? ['type', 'page']
              : ['type', 'page', 'degrees'];
    if (Object.keys(value).some((key) => !fields.includes(key)))
      invalid('Unknown PDF command field.');
    const number = value['page'];
    if (
      typeof number !== 'number' ||
      !Number.isSafeInteger(number) ||
      number < 1 ||
      number > pdf.getPageCount()
    )
      throw new OfficeError('targetMissing', 'PDF page not found.');
    if (type === 'deletePdfPage') {
      if (pdf.getPageCount() <= 1) unsupported('A PDF must keep at least one page.');
      pdf.removePage(number - 1);
      continue;
    }
    if (type === 'insertPdfPage') {
      // Insert a blank page after the referenced page, matching its size so the
      // new page fits the document; the caret then lands on the blank page.
      const anchor = pdf.getPage(number - 1);
      pdf.insertPage(number, [anchor.getWidth(), anchor.getHeight()]);
      continue;
    }
    const page = pdf.getPage(number - 1);
    if (type === 'addPdfNote') {
      const contents = text(value['text']);
      if (
        value['clientRef'] !== undefined &&
        (typeof value['clientRef'] !== 'string' || value['clientRef'].length > 128)
      )
        invalid('PDF note clientRef must be a string of at most 128 characters.');
      const x = value['xPt'],
        y = value['yPt'];
      const media = page.getMediaBox(),
        crop = page.getCropBox();
      const left = Math.max(media.x, crop.x),
        bottom = Math.max(media.y, crop.y);
      const right = Math.min(media.x + media.width, crop.x + crop.width),
        top = Math.min(media.y + media.height, crop.y + crop.height);
      if (
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        right <= left ||
        top <= bottom ||
        x < left ||
        x > right ||
        y < bottom ||
        y > top
      )
        invalid('PDF note position is outside the page.');
      // PDF.js uses a 22pt icon anchored to the rect's top left.
      // Keep that complete icon inside the visible crop box at page edges.
      if (right - left < 22 || top - bottom < 22)
        unsupported('PDF page is too small for a text note.');
      const width = 22,
        height = 22;
      const noteX = Math.min(x, right - width),
        noteY = Math.min(y, top - height);
      const created = PDFString.fromDate(new Date());
      const note = pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        P: page.ref,
        Rect: [noteX, noteY, noteX + width, noteY + height],
        Contents: PDFHexString.fromText(contents),
        NM: PDFString.of(newEntityId()),
        T: PDFHexString.fromText('KeeCo'),
        Name: 'Comment',
        Open: false,
        C: [1, 0.85, 0.2],
        F: 4,
        M: created,
        CreationDate: created
      });
      const list = writableAnnotations(page);
      assertDocumentResources((list.size() + 1) * 256, 'PDF 注释编辑');
      const ref = pdf.context.register(note);
      list.push(ref);
      if (typeof value['clientRef'] === 'string') {
        createdNotes.push({ clientRef: value['clientRef'], annotationId: annotationRefId(ref) });
      }
    } else if (type === 'setPdfNote') {
      const { note } = noteTarget(pdf, page, value['annotationId']);
      note.set(name('Contents'), PDFHexString.fromText(text(value['text'])));
      note.delete(name('RC'));
      note.set(name('M'), PDFString.fromDate(new Date()));
    } else if (type === 'removePdfNote') {
      const { ref, note, index } = noteTarget(pdf, page, value['annotationId']);
      if (
        note.has(name('StructParent')) ||
        pdf.context
          .enumerateIndirectObjects()
          .some(([, obj]) => obj instanceof PDFDict && obj.get(name('IRT')) === ref)
      )
        unsupported('PDF notes with replies or structure links cannot be removed yet.');
      const list = writableAnnotations(page);
      list.remove(index);
      for (let index = list.size() - 1; index >= 0; index--) {
        const child = pdf.context.lookup(list.get(index));
        if (
          child instanceof PDFDict &&
          child.get(name('Subtype'))?.toString() === '/Popup' &&
          child.get(name('Parent')) === ref
        )
          list.remove(index);
      }
    } else {
      const rotation = value['degrees'];
      if (typeof rotation !== 'number' || ![90, 180, 270, -90].includes(rotation))
        invalid('PDF rotation must be 90, 180, 270 or -90 degrees.');
      page.setRotation(degrees((page.getRotation().angle + rotation + 360) % 360));
    }
  }
  const output = await pdf.save({
    useObjectStreams: false,
    updateFieldAppearances: false,
    addDefaultPage: false
  });
  assertDocumentResources(output.length, 'Office 文件处理');
  return { content: output, createdNotes };
}

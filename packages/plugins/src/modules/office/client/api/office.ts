import { apiErrorFromResponse, apiRequest, apiResponse } from '@keeco/shared/api/client';
import { downloadAgentAttachment } from '@keeco/shared/api/agentAttachments';
import { sha256Hex } from '@keeco/shared/crypto/sha256';
import {
  type OfficeInspectResult,
  type PdfRegion,
  type OfficeDocument,
  type OfficeProposalSummary,
  type OfficeCapabilities,
  type OfficeOperation,
  type OfficeSelection,
  type OfficeReviewScope,
  type OfficeModificationAnnotation
} from '@keeco/shared/api/types/office';

export async function fetchOfficeCapabilities(): Promise<OfficeCapabilities> {
  const view = await invokeOffice('capabilities', {});
  const payload = (view.result ?? {}) as OfficeCapabilities & { inspect?: OfficeCapabilities };
  return payload.inspect ? { ...payload, ...payload.inspect } : payload;
}

const OFFICE_PLUGIN_INSTALLATION = 'deployment:keeco.office.office';

export const officeAnnotationSelections = (
  annotation: Pick<OfficeModificationAnnotation, 'selection' | 'selections'>
): OfficeSelection[] => annotation.selections ?? [annotation.selection];

export function sameOfficeSelections(
  left: readonly OfficeSelection[],
  right: readonly OfficeSelection[],
  locationOnly = false
) {
  const same = locationOnly ? sameOfficeSelectionLocation : sameOfficeSelection;
  return (
    left.length === right.length && left.every((selection, index) => same(selection, right[index]!))
  );
}

export function officeAnnotationMatches(
  annotation: OfficeModificationAnnotation,
  selection: OfficeSelection
) {
  return officeAnnotationSelections(annotation).some((target) =>
    sameOfficeSelection(target, selection)
  );
}

/** The document owner prepares the authoritative ID; normal collaboration CAS persists it. */
export async function prepareOfficeAnnotation(
  selection: OfficeSelection,
  text: string,
  selections?: OfficeSelection[]
) {
  return apiRequest<OfficeModificationAnnotation>(
    `/api/v1/documents/${encodeURIComponent(selection.documentId)}/collaboration/annotation-drafts`,
    {
      method: 'POST',
      body: { selection, text, ...(selections && selections.length > 1 ? { selections } : {}) }
    }
  );
}

const officeSelectionFields = [
  'documentId',
  'version',
  'digest',
  'format',
  'slideId',
  'elementId',
  'blockId',
  'sheetId',
  'cell',
  'range',
  'startCharacter',
  'endCharacter',
  'page',
  'region',
  'annotationId'
] as const satisfies readonly (keyof OfficeSelection)[];

function sameOfficeRegion(left?: PdfRegion, right?: PdfRegion): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.coordinateSpace === right.coordinateSpace &&
      left.xMinPt === right.xMinPt &&
      left.yMinPt === right.yMinPt &&
      left.xMaxPt === right.xMaxPt &&
      left.yMaxPt === right.yMaxPt)
  );
}

export function sameOfficeSelection(left: OfficeReviewScope, right: OfficeReviewScope): boolean {
  return officeSelectionFields.every((field) =>
    field === 'region' ? sameOfficeRegion(left.region, right.region) : left[field] === right[field]
  );
}

export function sameOfficeSelectionLocation(
  left: OfficeReviewScope,
  right: OfficeReviewScope
): boolean {
  return officeSelectionFields
    .filter((field) => field !== 'version' && field !== 'digest')
    .every((field) =>
      field === 'region'
        ? sameOfficeRegion(left.region, right.region)
        : left[field] === right[field]
    );
}

export async function invokeOffice(
  operation: OfficeOperation,
  input: Record<string, unknown>,
  requestKey?: string,
  signal?: AbortSignal,
  projectId?: string
): Promise<OfficeDocument> {
  const installation = encodeURIComponent(OFFICE_PLUGIN_INSTALLATION);
  const tool = encodeURIComponent(operation);
  const view = await apiRequest<OfficeDocument>(
    projectId
      ? `/api/v1/projects/${encodeURIComponent(projectId)}/templates/${tool}`
      : `/api/self/v1/plugins/${installation}/tools/${tool}`,
    {
      method: 'POST',
      body: { input },
      headers: requestKey ? { 'Idempotency-Key': requestKey } : undefined,
      signal
    }
  );
  if (operation === 'render') return loadOfficeRenderPreview(view, signal);
  // Format engines may return their inspect view directly, whereas the PPT
  // kernel wraps it. Present one typed shape to all editor consumers.
  const result = view.result as (OfficeDocument['result'] & OfficeInspectResult) | undefined;
  if (result?.kind && !result.inspect) return { ...view, result: { ...result, inspect: result } };
  return view;
}

export async function loadOfficeRenderPreview(
  view: OfficeDocument,
  signal?: AbortSignal
): Promise<OfficeDocument> {
  if (view.result?.preview) {
    const preview = view.result.preview;
    if (
      !preview.attachmentId ||
      !['image/svg+xml', 'application/pdf', 'image/png', 'image/jpeg'].includes(
        preview.mediaType
      ) ||
      !/^[a-f0-9]{64}$/.test(preview.digest) ||
      !Number.isSafeInteger(preview.sizeBytes) ||
      preview.sizeBytes < 1
    ) {
      throw new Error('文档预览引用无效');
    }
    const response = await apiResponse('/api/self/v1/agent-attachments/download', {
      method: 'GET',
      query: { attachmentId: preview.attachmentId },
      signal
    });
    if (!response.ok) throw await apiErrorFromResponse(response);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== preview.sizeBytes) {
      throw new Error('文档预览数据不完整');
    }
    const actualDigest = await sha256Hex(bytes);
    if (actualDigest !== preview.digest) throw new Error('文档预览校验失败');
    return {
      ...view,
      result: {
        ...view.result,
        ...(preview.mediaType === 'image/svg+xml'
          ? { svg: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
          : preview.mediaType === 'application/pdf'
            ? { pdfBytes: bytes }
            : { imageBytes: bytes, imageMediaType: preview.mediaType })
      }
    };
  }
  const result = view.result as (OfficeDocument['result'] & OfficeInspectResult) | undefined;
  return result?.kind && !result.inspect
    ? { ...view, result: { ...result, inspect: result } }
    : view;
}

export async function listOfficeProposals(
  documentId: string,
  signal?: AbortSignal
): Promise<OfficeProposalSummary[]> {
  const view = await invokeOffice('listproposals', { documentId }, undefined, signal);
  const proposals = (view as unknown as { proposals?: OfficeProposalSummary[] }).proposals;
  return Array.isArray(proposals)
    ? proposals.map((proposal) => {
        const candidate = proposal.candidate as
          | (OfficeInspectResult & {
              inspect?: OfficeInspectResult;
              reviewScopes?: OfficeReviewScope[];
            })
          | undefined;
        const reviewScopes = proposal.reviewScopes ?? candidate?.reviewScopes;
        return {
          ...proposal,
          candidate: candidate?.inspect ?? candidate,
          ...(reviewScopes?.length ? { reviewScopes } : {})
        };
      })
    : [];
}

export async function downloadOfficeAttachment(id: string, name: string): Promise<void> {
  return downloadAgentAttachment(id, name);
}
export type {
  DocumentFormat,
  OfficeElement,
  OfficeSlide,
  DocxBlock,
  XlsxSheet,
  XlsxCellFormat,
  OfficeInspectResult,
  PdfPage,
  PdfRegion,
  OfficeDocument,
  OfficeProposalSummary,
  OfficeThemeInfo,
  OfficeCapabilities,
  OfficeOperation,
  OfficeCommand,
  OfficeSelection,
  OfficeReviewScope,
  OfficeModificationAnnotation,
  OfficeAnnotationSaveResult
} from '@keeco/shared/api/types/office';

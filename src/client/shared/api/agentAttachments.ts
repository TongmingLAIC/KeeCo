import { apiErrorFromResponse, apiQuery, apiRequest, apiResponse } from './client';
import type { AgentAttachmentTextWindow, AgentAttachmentView } from './types';
import type { FileEntry } from './types/files';

export function uploadAgentAttachment(file: File): Promise<AgentAttachmentView> {
  const form = new FormData();
  form.append('file', file, file.name);
  return apiRequest<AgentAttachmentView>('/api/self/v1/agent-attachments', {
    rawBody: form
  });
}

/** Meeting identity is a request claim; the trusted host validates it before publication. */
export function uploadMeetingAudio(
  file: File,
  sessionId: string,
  captureId: string
): Promise<AgentAttachmentView> {
  const form = new FormData();
  form.append('file', file, file.name);
  return apiRequest<AgentAttachmentView>('/api/self/v1/agent-attachments', {
    rawBody: form,
    query: { meetingSessionId: sessionId, meetingCaptureId: captureId }
  });
}

export function getAgentAttachment(
  attachmentId: string,
  signal?: AbortSignal
): Promise<AgentAttachmentView> {
  return apiQuery<AgentAttachmentView>('/api/self/v1/agent-attachments/detail', {
    query: { attachmentId },
    signal
  });
}

export function getAgentAttachmentTextWindow(
  attachmentId: string,
  contentDigest: string,
  parseDigest: string,
  offset: number,
  limit = 20_000
): Promise<AgentAttachmentTextWindow> {
  return apiQuery<AgentAttachmentTextWindow>('/api/self/v1/agent-attachments/text', {
    query: { attachmentId, contentDigest, parseDigest, offset, limit }
  });
}

export function retryAgentAttachmentParsing(attachmentId: string): Promise<AgentAttachmentView> {
  return apiRequest<AgentAttachmentView>('/api/self/v1/agent-attachments/parse/retry', {
    method: 'POST',
    query: { attachmentId }
  });
}

/** Stored bytes for an in-page preview; callers bound the size by metadata first. */
export async function readAgentAttachmentBlob(
  attachmentId: string,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<Blob> {
  const response = await apiResponse('/api/self/v1/agent-attachments/download', {
    method: 'GET',
    query: { attachmentId },
    signal
  });
  return readAttachmentResponse(response, maxBytes);
}

export async function readCatalogAttachmentBlob(
  entry: Pick<FileEntry, 'id' | 'localFile'>,
  signal?: AbortSignal,
  maxBytes?: number
) {
  if (!entry.localFile) return readAgentAttachmentBlob(entry.id, signal, maxBytes);
  return readAttachmentResponse(
    await apiResponse('/api/v1/files/local-content', {
      method: 'GET',
      query: { id: entry.id },
      signal
    }),
    maxBytes
  );
}

async function readAttachmentResponse(response: Response, maxBytes?: number) {
  if (!response.ok) throw await apiErrorFromResponse(response);
  if (!maxBytes) return response.blob();
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('文件超过预览大小限制');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('无法读取文件');
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('文件超过预览大小限制');
      }
      chunks.push(new Uint8Array(value));
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, { type: response.headers.get('content-type') ?? '' });
}

// Downloads use the same authenticated, client-scoped transport as metadata.
// Navigating to the API URL loses those headers and replaces the collaboration.
export async function downloadAgentAttachment(
  attachmentId: string,
  name?: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const filename = name ?? (await getAgentAttachment(attachmentId, signal)).name;
  const blob = await readAgentAttachmentBlob(attachmentId, signal);
  saveAttachment(blob, filename, signal);
}

export async function downloadCatalogAttachment(
  entry: Pick<FileEntry, 'id' | 'localFile' | 'name'>,
  signal?: AbortSignal
) {
  saveAttachment(await readCatalogAttachmentBlob(entry, signal), entry.name, signal);
}

function saveAttachment(blob: Blob, filename: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

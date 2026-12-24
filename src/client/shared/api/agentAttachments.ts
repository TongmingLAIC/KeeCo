import { apiErrorFromResponse, apiQuery, apiRequest, apiResponse } from './client';
import type { AgentAttachmentTextWindow, AgentAttachmentView } from './types';
import type { FileEntry } from './types/files';
import { getSessionGeneration, isSessionAttemptPending } from './session';
import { readHostBridge } from '../host/hostBridge';
import { interfaceCopy } from '../interfaceCopy';

export async function uploadAgentAttachment(
  file: File,
  signal?: AbortSignal
): Promise<AgentAttachmentView> {
  signal?.throwIfAborted();
  const host = readHostBridge()?.localFiles;
  if (host) {
    if (!host.authorizeOriginal)
      throw new Error(interfaceCopy('请重启或更新桌面客户端后再引用本机文件。'));
    const generation = getSessionGeneration();
    const requireSameSession = () => {
      signal?.throwIfAborted();
      if (isSessionAttemptPending() || getSessionGeneration() !== generation)
        throw new Error(interfaceCopy('账号已切换，请重新选择文件。'));
    };
    requireSameSession();
    const selection = await host.authorizeOriginal(file).catch((reason: unknown) => {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (message.includes('local_file_denied'))
        throw new Error(interfaceCopy('已取消文件授权，未添加附件。'));
      if (message.includes('local_file_changed'))
        throw new Error(interfaceCopy('无法读取原文件，请检查文件位置和访问权限。'));
      if (message.includes('local_path_invalid'))
        throw new Error(interfaceCopy('该文件受系统保护，无法引用。'));
      throw new Error(interfaceCopy('未能取得原文件的读取权限，请重新选择。'));
    });
    requireSameSession();
    // Only a memory-backed File (for example, a pasted screenshot) has no OS source.
    if (selection !== null) {
      if (!/^fsel_[a-f0-9]{32}$/.test(selection.token))
        throw new Error(interfaceCopy('文件授权无效，请重新选择。'));
      const result = await apiRequest<AgentAttachmentView>('/api/self/v1/agent-attachments', {
        method: 'POST',
        signal,
        body: { originalToken: selection.token, mediaType: file.type || 'application/octet-stream' }
      });
      requireSameSession();
      return { ...result, originalFile: true };
    }
  }
  const form = new FormData();
  form.append('file', file, file.name);
  return apiRequest<AgentAttachmentView>('/api/self/v1/agent-attachments', {
    rawBody: form,
    signal
  });
}

export function discardUnsentOriginal(id: string) {
  return apiRequest('/api/v1/artifacts/' + encodeURIComponent(id), {
    method: 'DELETE',
    query: { unreferencedOriginal: '1' }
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

/** Callers bound the size by metadata before requesting a preview. */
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

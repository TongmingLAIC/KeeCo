import { projectFilePathSchema } from '@keeco/contracts';
import { readCatalogAttachmentBlob } from '../../shared/api/agentAttachments';
import { apiQuery } from '../../shared/api/client';
import type { FileEntry } from '../../shared/api/types/files';
import {
  artifactImageType,
  artifactKind,
  filePreviewByteLimit
} from '../../shared/domain/artifactPayload';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';

export { deviceFileReference, deviceImages, isDeviceImage } from '../plugins/deviceAttachments';

export const mediaId = /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

function fileSource(src: string) {
  const id = /^\/api\/v1\/files\/local-content\?id=([\da-f-]{36})$/.exec(src)?.[1];
  if (id && mediaId.test(id)) return { id };
  const match =
    /^\/api\/v1\/projects\/([\da-f-]{36})\/files\/content\?path=([^&#]+)&expectedVersion=([1-9]\d*)&expectedDigest=([\da-f]{64})&sessionId=([\da-f-]{36})$/.exec(
      src
    );
  if (!match) return;
  const [, projectId, encoded, version, digest, sessionId] = match;
  if (
    !projectId ||
    !mediaId.test(projectId) ||
    !sessionId ||
    !mediaId.test(sessionId) ||
    !Number.isSafeInteger(Number(version))
  )
    return;
  try {
    const path = decodeURIComponent(encoded!);
    if (projectFilePathSchema.safeParse(path).success && artifactKind(path) === 'image')
      return { projectId, path, version: Number(version), digest: digest!, sessionId };
  } catch {
    return;
  }
}

export const isFileImage = (src: string) => !!fileSource(src);

export const fileImages = {
  async readBlob(src: string, signal: AbortSignal) {
    const source = fileSource(src);
    if (!source) throw new Error(copy('图片无法显示'));
    if (source.projectId) {
      const { sessionProjects } = await import('../plugins/sessionProjects');
      const { projectId, path, version, digest, sessionId } = source;
      if (!sessionProjects) throw new Error(copy('图片无法显示'));
      const blob = await sessionProjects.readProjectFileBlob(
        projectId,
        path,
        version,
        signal,
        digest,
        sessionId
      );
      if (blob.size > filePreviewByteLimit('image'))
        throw new Error(copy('文件超过当前预览大小限制，无法渲染。'));
      return blob.slice(0, blob.size, artifactImageType(path));
    }
    const entry = await apiQuery<FileEntry>('/api/v1/files/entry', {
      query: { kind: 'attachment', id: source.id },
      signal
    });
    const kind = artifactKind(entry.name, entry.mediaType);
    if (
      entry.kind !== 'attachment' ||
      entry.id !== source.id ||
      !entry.localFile ||
      (kind !== 'image' && kind !== 'svg')
    )
      throw new Error(copy('图片无法显示'));
    const blob = await readCatalogAttachmentBlob(entry, signal, filePreviewByteLimit(kind));
    return blob.slice(0, blob.size, artifactImageType(entry.name, entry.mediaType));
  }
};

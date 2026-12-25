import { artifactKind } from '@keeco/shared/domain/artifactPayload';
import type { SessionResources } from '@keeco/shared/pluginUI/sessionResources';

export const annotationStoragePrefix = 'tlaic.office-modification-annotations.v1:';
export const previewStoragePrefix = 'tlaic.office-preview.v1:';

export const officeSessionResources: SessionResources = {
  scopeStoragePrefixes: [previewStoragePrefix, annotationStoragePrefix],
  generatedNotice({ documentId, name, mediaType }) {
    if (!documentId || !['word', 'sheet', 'slides'].includes(artifactKind(name, mediaType))) return;
    const file = { documentId, name: name || 'Office 文档' };
    return { key: `office:${documentId}`, title: file.name, detail: '文档已生成', file };
  }
};

import type { SessionDocumentFile } from './sessionDocuments';

export interface GeneratedResourceNotice {
  key: string;
  title: string;
  detail: string;
  file: SessionDocumentFile;
}

export interface SessionResources {
  scopeStoragePrefixes?: readonly string[];
  generatedNotice?(description: {
    documentId?: string;
    name?: string;
    mediaType?: string;
  }): GeneratedResourceNotice | undefined;
}

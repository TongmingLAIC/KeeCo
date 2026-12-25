import { createElement, lazy } from 'react';
import type { BytesFormat } from './officeBytesReader';
import type { FileBytesPreviewProps, FilePreviewPlugin } from '@keeco/shared/pluginUI/filePreviews';
import type { OfficeDocument } from '@keeco/shared/api/types/office';

export const officeSnapshotKinds = ['pdf', 'word', 'sheet', 'slides'];

const BytesPreview = lazy(() =>
  import('./OfficeBytesPreview').then(({ OfficeBytesPreview }) => ({ default: OfficeBytesPreview }))
);
function bytesViewer(format: BytesFormat) {
  return ({ bytes, actions, onFailure }: FileBytesPreviewProps) =>
    createElement(BytesPreview, { bytes, actions, onFailure, format });
}
const byteViewers = new Map([
  ['word', bytesViewer('docx')],
  ['sheet', bytesViewer('xlsx')],
  ['slides', bytesViewer('pptx')]
]);

export const officeFilePreviews: FilePreviewPlugin = {
  bytes: (name, _mediaType, kind) =>
    /\.(doc|xls|ppt)$/i.test(name) ? undefined : byteViewers.get(kind),
  editor: {
    opensDocument: true,
    matches: (entry, kind) =>
      entry.kind === 'document' ||
      (!entry.localFile && (kind === 'html' || officeSnapshotKinds.includes(kind))),
    View: lazy(() => import('./OfficeFilePreview'))
  },
  branding: {
    word: { tabExtensions: ['doc', 'docx'] },
    sheet: {
      mobileLabel: '电子表格',
      tabExtensions: ['xls', 'xlsx', 'csv']
    },
    slides: { tabExtensions: ['ppt', 'pptx'] },
    pdf: { tabExtensions: ['pdf'] }
  },
  snapshot: {
    kinds: officeSnapshotKinds,
    opensDocument: true,
    async read({ apiRequest, sessionId, resourceId, versionRef, operation, target, signal }) {
      if (operation !== 'inspect' && operation !== 'render') {
        throw new Error('unsupported_snapshot_operation');
      }
      return apiRequest<OfficeDocument>(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/resource-office-view`,
        {
          method: 'POST',
          body: { ...target, resourceId, versionRef, operation },
          signal
        }
      );
    }
  }
};

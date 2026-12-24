import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { WorkspaceFactories } from '@keeco/shared/pluginUI/workspaceServices';
import type { ReadOfficeSnapshot } from '@keeco/shared/api/office-snapshot';
import { invokeOffice } from '../api/office';

const services = {
  'source.editor': () => async () => {
    const { OfficeCodeEditor } = await import('../OfficeCodeEditor');
    return { default: OfficeCodeEditor };
  },
  'document.snapshot': () => ({
    supports: (format?: string) => ['docx', 'pptx', 'xlsx'].includes(format ?? ''),
    load: async () => ({
      default: (await import('../OfficeSnapshotContent')).OfficeSnapshotContent
    }),
    read: (
      operation: 'inspect' | 'render',
      documentId: string,
      version: number,
      target?: Parameters<ReadOfficeSnapshot>[1],
      signal?: AbortSignal
    ) =>
      invokeOffice(operation, { ...target, documentId, targetVersion: version }, undefined, signal)
  })
};
declare module '@keeco/shared/pluginUI/workspaceServices' {
  interface WorkspaceServices {
    'source.editor': ReturnType<(typeof services)['source.editor']>;
    'document.snapshot': ReturnType<(typeof services)['document.snapshot']>;
  }
}
export default { value: services } satisfies Contribution<WorkspaceFactories>;

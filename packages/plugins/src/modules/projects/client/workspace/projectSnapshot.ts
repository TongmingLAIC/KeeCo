import type { ReadOfficeSnapshot as ReadSnapshot } from '@keeco/shared/api/office-snapshot';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';

export const snapshot = optionalWorkspaceService<{
  supports(format?: string): boolean;
  load(): Promise<{
    default: import('react').ComponentType<{ view: OfficeDocument; read: ReadSnapshot }>;
  }>;
  read(
    operation: 'inspect' | 'render',
    id: string,
    version: number,
    target?: Parameters<ReadSnapshot>[1],
    signal?: AbortSignal
  ): Promise<OfficeDocument>;
}>('document.snapshot');

import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import type { MenuProps } from '@keeco/components/basic';
import { apiQuery, apiRequest } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

import type { FileEntry } from '@keeco/shared/api/types/files';
export type { FileEntry } from '@keeco/shared/api/types/files';

export { fileAccessFailure } from '@keeco/shared/domain/fileAccess';

export type FileList = {
  directoriesReady: boolean;
  nativeOpen?: boolean;
  syncVersion?: string;
  access?: { manage: boolean; commands?: boolean };
  ancestors: { id: string; name: string }[];
  hasMore: boolean;
  data: FileEntry[];
};
export function readFileDirectory(
  parentId: string,
  offset: number,
  signal: AbortSignal,
  type: 'all' | 'document' | 'attachment' = 'all',
  query = ''
) {
  return apiQuery<FileList>('/api/v1/files', {
    query: { parentId: parentId || undefined, offset, type, query },
    signal
  });
}

export function nativeFileMenu(
  entry: FileEntry | undefined,
  onError: (message: string) => void
): MenuProps['items'] {
  if (!entry) return [];
  const { id, kind } = entry;
  const open = (reveal: boolean) => {
    onError('');
    void apiRequest('/api/v1/files/open-native', { body: { id, kind, reveal } }).catch((error) =>
      onError(error instanceof Error ? error.message : interfaceCopy('文件无法打开'))
    );
  };
  const reveal = {
    key: 'native-reveal',
    label: interfaceCopy('在系统文件管理器中显示'),
    onClick: () => open(true)
  };
  if (kind === 'folder') return [reveal];
  return [
    { key: 'native-open', label: interfaceCopy('用本机应用打开'), onClick: () => open(false) },
    reveal
  ];
}
export function FileEntryArtwork({ entry, size = 24 }: { entry: FileEntry; size?: 24 | 48 }) {
  return (
    <FileTypeIcon
      name={entry.name}
      mediaType={entry.mediaType}
      folder={entry.kind === 'folder'}
      size={size}
    />
  );
}

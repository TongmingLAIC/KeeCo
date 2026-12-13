import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileDirectoryNavigator } from './FileDirectoryNavigator';
import type { ExplorerEntry } from './directoryEntries';
import { documentDirectories, documentDirectoryPath } from './documentDirectories';
import { MaterialDetailHeader } from '../resourceDocument/MaterialsCatalog';

export const changeBadges = {
  added: 'A',
  modified: 'M',
  removed: 'D',
  renamed: 'R',
  copied: 'C',
  changed: '•'
};
export const changeLabels = {
  get added() {
    return interfaceCopy('新增');
  },
  get modified() {
    return interfaceCopy('修改');
  },
  get removed() {
    return interfaceCopy('删除');
  },
  get renamed() {
    return interfaceCopy('重命名');
  },
  get copied() {
    return interfaceCopy('复制');
  },
  get changed() {
    return interfaceCopy('变更');
  }
};
export function ChangeFileNavigator({
  files,
  selectedPath,
  onSelect,
  onRefresh,
  notice,
  emptyText,
  preview,
  onReturn
}: {
  files: { path: string; status: keyof typeof changeBadges }[];
  selectedPath?: string;
  onSelect(path: string): void;
  onRefresh(): void;
  notice?: ReactNode;
  emptyText?: string;
  preview?: ReactNode;
  onReturn(): void;
}) {
  const language = useInterfaceLanguage();
  const [directory, setDirectory] = useState('');
  useEffect(() => {
    if (selectedPath) setDirectory(selectedPath.split('/').slice(0, -1).join('/'));
  }, [selectedPath]);
  const directories = useMemo(
    () =>
      documentDirectories(
        files.map(({ path, status }) => ({
          key: path,
          name: path.split('/').at(-1)!,
          folder: false,
          ariaLabel: path,
          badge: changeBadges[status],
          badgeLabel: changeLabels[status]
        }))
      ),
    [files, language]
  );
  const directoryPath = useMemo(() => documentDirectoryPath(directory), [directory]);
  const load = useCallback(
    async (parent: ExplorerEntry | null) => ({ entries: directories.get(parent?.key ?? '') ?? [] }),
    [directories]
  );
  return (
    <FileDirectoryNavigator
      label={interfaceCopy('变更文件（{{v0}}）', { v0: files.length })}
      directoryPath={directoryPath}
      load={load}
      selectedKey={selectedPath}
      onFolder={(entry) => setDirectory(entry.key)}
      onRoot={() => setDirectory('')}
      onOpen={(entry) => onSelect(entry.key)}
      onReturn={onReturn}
      onRefresh={onRefresh}
      preview={
        selectedPath &&
        preview && (
          <>
            <MaterialDetailHeader
              title={selectedPath.split('/').at(-1)!}
              meta={selectedPath}
              onBack={onReturn}
            />
            {preview}
          </>
        )
      }
      notice={notice}
      emptyText={emptyText}
    />
  );
}

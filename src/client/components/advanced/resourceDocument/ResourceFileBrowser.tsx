import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileDirectoryNavigator } from '../fileExplorer/FileDirectoryNavigator';
import type { ExplorerEntry } from '../fileExplorer/directoryEntries';
import { documentDirectories, documentDirectoryPath } from '../fileExplorer/documentDirectories';
import { MaterialDetailHeader } from './MaterialsCatalog';

export interface ResourceFileEntry {
  path: string;
}

function parentDirectory(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

export function ResourceFileBrowser({
  files,
  selectedPath,
  onSelect,
  children
}: {
  files: ResourceFileEntry[];
  selectedPath?: string;
  onSelect: (path: string) => void;
  children: ReactNode;
}) {
  useInterfaceLanguage();
  const [directory, setDirectory] = useState(() => parentDirectory(selectedPath ?? ''));
  const [showPreview, setShowPreview] = useState(Boolean(selectedPath));
  const directories = useMemo(
    () =>
      documentDirectories(
        files.map(({ path }) => ({
          key: path,
          name: path.split('/').at(-1)!,
          folder: false
        }))
      ),
    [files]
  );
  const directoryPath = useMemo(() => documentDirectoryPath(directory), [directory]);
  const load = useCallback(
    async (parent: ExplorerEntry | null) => ({ entries: directories.get(parent?.key ?? '') ?? [] }),
    [directories]
  );
  useEffect(() => {
    if (!selectedPath) return;
    setDirectory(parentDirectory(selectedPath));
    setShowPreview(true);
  }, [selectedPath]);
  const closePreview = () => setShowPreview(false);
  return (
    <FileDirectoryNavigator
      label={interfaceCopy('文档文件')}
      directoryPath={directoryPath}
      load={load}
      onFolder={(entry) => setDirectory(entry.key)}
      onRoot={() => setDirectory('')}
      onOpen={(entry) => {
        onSelect(entry.key);
        setShowPreview(true);
      }}
      selectedKey={selectedPath}
      onReturn={closePreview}
      preview={
        showPreview &&
        selectedPath && (
          <>
            <MaterialDetailHeader
              title={selectedPath.split('/').at(-1)!}
              meta={selectedPath}
              onBack={closePreview}
            />
            {children}
          </>
        )
      }
    />
  );
}

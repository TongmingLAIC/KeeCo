import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import type { DirectoryDrag } from '@keeco/components/advanced/fileExplorer/DirectoryDrag';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { fileEntryKey } from '@keeco/shared/pluginUI/fileNavigation';
import { useCatalogClipboard } from './FileCatalogClipboard';
import { FILE_CATALOG_CHANGED, useFileCatalogOperation } from './fileCatalogOperations';
import type { FileEntry } from './FileEntries';

const dragType = 'application/x-keeco-catalog-move';
type DragNotice = { tone: 'error' | 'success'; message: string };
const CatalogDrag = createContext<
  (DirectoryDrag<FileEntry, readonly string[]> & { notice: DragNotice | undefined }) | null
>(null);

export function FileCatalogDragProvider({ children }: { children: ReactNode }) {
  const operation = useFileCatalogOperation();
  const [, setClipboard] = useCatalogClipboard();
  const source = useRef<{ token: string; entries: readonly FileEntry[] } | null>(null);
  const mounted = useRef(false);
  const moving = useRef(false);
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<DragNotice>();
  const end = useCallback(() => {
    source.current = null;
    setActive(false);
  }, []);
  useEffect(() => {
    mounted.current = true;
    window.addEventListener('dragend', end, true);
    window.addEventListener(FILE_CATALOG_CHANGED, end);
    return () => {
      mounted.current = false;
      source.current = null;
      window.removeEventListener('dragend', end, true);
      window.removeEventListener(FILE_CATALOG_CHANGED, end);
    };
  }, [end]);

  function start(entries: readonly FileEntry[], transfer: DataTransfer) {
    if (!entries.length || moving.current) return false;
    const token = createClientCorrelationToken();
    // Transfer only the gesture nonce. The scoped workspace owns the source entries.
    transfer.setData(dragType, token);
    transfer.effectAllowed = 'move';
    source.current = { token, entries };
    setActive(true);
    return true;
  }
  function canDrop(path: readonly string[], transfer?: DataTransfer) {
    const parentId = path.at(-1) ?? null;
    return Boolean(
      source.current &&
      !moving.current &&
      (!transfer || transfer.types.includes(dragType)) &&
      source.current.entries.every(
        (entry) =>
          (entry.parentId ?? null) !== parentId &&
          (entry.kind !== 'folder' || !path.includes(entry.id))
      )
    );
  }
  function drop(path: readonly string[], transfer: DataTransfer) {
    const drag = source.current;
    if (!drag || !canDrop(path, transfer) || transfer.getData(dragType) !== drag.token)
      return false;
    end();
    moving.current = true;
    setNotice(undefined);
    setBusy(true);
    void move(drag.entries, path.at(-1) ?? null);
    return true;
  }
  async function move(entries: readonly FileEntry[], parentId: string | null) {
    const moved = new Set<string>();
    try {
      for (const entry of entries) {
        if (!mounted.current) return;
        if (!(await operation('move', entry, parentId)))
          throw new Error(interfaceCopy('操作已取消'));
        moved.add(fileEntryKey(entry));
      }
      if (mounted.current)
        setNotice({
          tone: 'success',
          message: interfaceCopy('已移动 {{v0}} 个项目', { v0: moved.size })
        });
    } catch (reason) {
      if (!mounted.current) return;
      const message = reason instanceof Error ? reason.message : interfaceCopy('移动失败');
      setNotice({
        tone: 'error',
        message: moved.size
          ? interfaceCopy('已完成 {{v0}} 项，其余 {{v1}} 项未完成：{{v2}}', {
              v0: moved.size,
              v1: entries.length - moved.size,
              v2: message
            })
          : message
      });
    } finally {
      moving.current = false;
      if (mounted.current) {
        setBusy(false);
        if (moved.size)
          setClipboard((value) => {
            if (!value?.cut) return value;
            const items = value.items.filter((entry) => !moved.has(fileEntryKey(entry)));
            return items.length ? { items, cut: true } : undefined;
          });
      }
    }
  }
  return (
    <CatalogDrag.Provider value={{ active, busy, start, end, canDrop, drop, notice }}>
      {children}
    </CatalogDrag.Provider>
  );
}

export function useFileCatalogDrag() {
  return useContext(CatalogDrag);
}

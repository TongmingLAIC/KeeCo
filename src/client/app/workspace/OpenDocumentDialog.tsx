import { ContentState } from '@keeco/components/basic/ContentState';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { readFileDirectory, type FileEntry, type FileList } from './FileEntries';
import './OpenDocumentDialog.css';

/** A transient open action. File management belongs to the Files application. */
export function OpenDocumentDialog({
  onOpen,
  onClose
}: {
  onOpen: (entry: FileEntry) => boolean | Promise<boolean>;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [folderId, setFolderId] = useState('');
  const [offset, setOffset] = useState(0);
  const [query, setQuery] = useState('');
  const [directory, setDirectory] = useState<FileList>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; entry?: FileEntry }>();
  const [retry, setRetry] = useState(0);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);
    void readFileDirectory(folderId, offset, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted)
          setDirectory((current) =>
            offset && current ? { ...value, data: [...current.data, ...value.data] } : value
          );
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError({
            message: cause instanceof Error ? cause.message : interfaceCopy('文件暂时无法加载')
          });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [folderId, offset, retry]);
  const navigate = (id: string) => {
    if (id === folderId || openingRef.current) return;
    setFolderId(id);
    setOffset(0);
    setDirectory(undefined);
    setQuery('');
  };
  const open = async (entry: FileEntry) => {
    if (openingRef.current) return;
    if (entry.kind === 'folder') {
      navigate(entry.id);
      return;
    }
    openingRef.current = true;
    setOpening(true);
    setError(undefined);
    try {
      if (await onOpen(entry)) {
        if (mounted.current) onClose();
      } else if (mounted.current)
        setError({ entry, message: interfaceCopy('文档未打开，请重试或选择其他文档。') });
    } catch (cause) {
      if (mounted.current)
        setError({
          entry,
          message: cause instanceof Error ? cause.message : interfaceCopy('文档未打开，请重试。')
        });
    } finally {
      openingRef.current = false;
      if (mounted.current) setOpening(false);
    }
  };
  const items =
    directory?.data.filter((entry) =>
      entry.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
    ) ?? [];
  const ancestors = directory?.ancestors ?? [];
  return (
    <Modal
      open
      title={interfaceCopy('打开文档')}
      overlaySize="standard"
      footer={null}
      onCancel={onClose}
      closable={!opening}
      keyboard={!opening}
      mask={{ closable: !opening }}
      destroyOnHidden
    >
      <div className="open-document-picker" aria-busy={loading || opening}>
        <div className="open-document-browser" inert={opening}>
          <DocumentBrowser
            label={interfaceCopy('产物')}
            path={ancestors}
            items={items.map((entry) => ({
              id: `${entry.kind}:${entry.id}`,
              name: entry.name,
              mediaType: entry.mediaType,
              folder: entry.kind === 'folder',
              type: interfaceCopy(
                entry.kind === 'folder' ? '文件夹' : entry.kind === 'document' ? '文档' : '附件'
              ),
              entry
            }))}
            onNavigate={navigate}
            onOpen={(item) => {
              if (!loading) void open(item.entry);
            }}
            directorySearch={{ value: query, change: setQuery }}
            onRefresh={() => {
              setOffset(0);
              setRetry((value) => value + 1);
            }}
            rememberScroll={false}
            loading={loading}
            error={error?.message}
            errorAction={
              <Button
                onClick={() =>
                  error?.entry ? void open(error.entry) : setRetry((value) => value + 1)
                }
              >
                {interfaceCopy('重试')}
              </Button>
            }
            emptyText={interfaceCopy(query ? '当前已加载的文件中没有匹配项' : '这里还没有文件')}
            footer={
              directory?.hasMore && (
                <Button
                  type="text"
                  disabled={loading || Boolean(error && !error.entry)}
                  onClick={() => setOffset((value) => value + 100)}
                >
                  {interfaceCopy('加载更多文件')}
                </Button>
              )
            }
          />
        </div>
        {opening && <ContentState busy title={interfaceCopy('正在打开文档…')} />}
      </div>
    </Modal>
  );
}

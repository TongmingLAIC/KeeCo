import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { FolderOpen, RefreshCw, Smartphone } from 'lucide-react';
import {
  mobileDeviceActions,
  mobileFolderEntry,
  mobileFolderRecord
} from '@keeco/contracts/mobile-device';
import {
  MOBILE_ATTACHMENT_CHUNK_BYTES,
  MOBILE_ATTACHMENT_MAX_BYTES
} from '@keeco/contracts/mobile-attachments';
import { Button, StatusNotice } from '@keeco/components/basic';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { DocumentNavigationGuard } from '@keeco/components/advanced/DocumentNavigationGuard';
import { FileVisualPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import {
  describeMobileDevice,
  performMobileDeviceAction,
  readDeviceFile,
  updateDeviceFile,
  type DeviceFile,
  type DeviceFileLocation
} from '@keeco/shared/api/mobileDevice';
import { getSessionGeneration } from '@keeco/shared/api/session';
import { pollWhileVisible } from '@keeco/shared/hooks/pollWhileVisible';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { formatFileSize, formatMaterialTime } from '@keeco/shared/domain/fileMetadata';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { LocalTextPreview } from './LocalTextPreview';

type Folder = { name: string; ref: string; path?: string };
type Item = {
  id: string;
  name: string;
  folder: boolean;
  address: Folder;
  exceedsPreviewLimit?: boolean;
  size?: string;
  modified?: string;
};
type Selection = { location: DeviceFileLocation; file: DeviceFile; entry?: FileEntry };

async function loadFile(location: DeviceFileLocation, signal: AbortSignal): Promise<Selection> {
  const file = await readDeviceFile(location, signal);
  const { blob, name, digest } = file;
  if (!file.writable || blob.size > MOBILE_ATTACHMENT_CHUNK_BYTES) return { location, file };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal.throwIfAborted();
  let preview: string;
  try {
    preview = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { location, file };
  }
  if (preview.includes('\0')) return { location, file };
  return {
    location,
    file,
    entry: {
      id: JSON.stringify([location.ref, location.path]),
      kind: 'attachment',
      version: null,
      name,
      mediaType: blob.type,
      sizeBytes: blob.size,
      localDigest: digest,
      preview
    }
  };
}

async function list(folder: Folder | undefined, cursor: string | undefined, signal: AbortSignal) {
  const query = {
    ...(cursor ? { cursor } : {}),
    ...(folder ? { ref: folder.ref, ...(folder.path ? { path: folder.path } : {}) } : {})
  };
  const result = await performMobileDeviceAction(
    folder ? 'folder.list' : 'folders.read',
    query,
    signal
  );
  if (result.status === 'cancelled') return;
  if (result.status !== 'completed' || !result.records) throw new Error(copy('文件暂时无法读取'));
  const items: Item[] = result.records.map((raw) => {
    if (!folder) {
      const root = mobileFolderRecord.parse(raw);
      return { id: root.ref, name: root.name, folder: true, address: root };
    }
    const file = mobileFolderEntry.parse(raw);
    return {
      id: file.path,
      name: file.name,
      folder: file.kind === 'folder',
      exceedsPreviewLimit: (file.sizeBytes ?? 0) > MOBILE_ATTACHMENT_MAX_BYTES,
      address: { name: file.name, ref: folder.ref, path: file.path },
      ...(file.sizeBytes === undefined ? {} : { size: formatFileSize(file.sizeBytes) }),
      ...(file.modifiedAt ? { modified: formatMaterialTime(file.modifiedAt) } : {})
    };
  });
  return { items, cursor: result.cursor };
}

export function MobileLocalFilesBrowser() {
  const location = useLocation();
  const navigate = useNavigate();
  const [requested] = useState(
    () => mobileDeviceActions['folder.fetch'].safeParse(location.state?.deviceFile).data
  );
  const [directory, setDirectory] = useState<{
    path: Folder[];
    items: Item[];
    cursor?: string | undefined;
  }>({ path: [], items: [] });
  const [selection, setSelection] = useState<Selection>();
  const [busy, setBusy] = useState(false);
  const [canOpenFiles, setCanOpenFiles] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  const opened = useRef(false);
  const closeGuard = useRef<(() => boolean | Promise<boolean>) | undefined>(undefined);
  const registerCloseGuard = useCallback((guard: typeof closeGuard.current) => {
    closeGuard.current = guard;
  }, []);
  const canLeave = useCallback(() => closeGuard.current?.() ?? true, []);
  useEffect(() => {
    if (!selection) return;
    const generation = getSessionGeneration();
    return pollWhileVisible(async (signal) => {
      const current = () =>
        !signal.aborted && !closeGuard.current && generation === getSessionGeneration();
      if (!current()) return;
      try {
        const latest = await loadFile(selection.location, signal);
        if (current() && latest.file.digest !== selection.file.digest) setSelection(latest);
      } catch (reason) {
        if (!current()) return;
        setSelection(undefined);
        setError(reason instanceof Error ? reason.message : copy('文件暂时无法读取'));
      }
    });
  }, [selection]);
  const close = async () => {
    if (requested && selection?.location === requested) return navigate(-1);
    if (await canLeave()) {
      pending.current?.abort();
      setSelection(undefined);
      setError('');
    }
  };
  const run = useCallback(
    async <T,>(work: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void) => {
      if (pending.current) return;
      const controller = new AbortController();
      pending.current = controller;
      const generation = getSessionGeneration();
      const current = () => !controller.signal.aborted && generation === getSessionGeneration();
      setError('');
      setBusy(true);
      try {
        const value = await work(controller.signal);
        if (current()) apply(value);
      } catch (reason) {
        if (current())
          setError(reason instanceof Error ? reason.message : copy('文件暂时无法读取'));
      } finally {
        if (controller === pending.current) {
          pending.current = undefined;
          setBusy(false);
        }
      }
    },
    []
  );
  const browse = useCallback(
    (path: Folder[], cursor?: string) =>
      run(
        (signal) => list(path.at(-1), cursor, signal),
        (page) => {
          if (page)
            setDirectory((previous) => ({
              path,
              items: cursor ? [...previous.items, ...page.items] : page.items,
              cursor: page.cursor
            }));
        }
      ),
    [run]
  );
  useEffect(() => {
    const controller = new AbortController();
    void describeMobileDevice(controller.signal)
      .then((device) => {
        if (!controller.signal.aborted) setCanOpenFiles(!!device.canOpenFiles);
      })
      .catch(() => undefined);
    if (!opened.current) {
      if (requested)
        void run(
          (signal) => loadFile(requested, signal),
          (value) => {
            opened.current = true;
            setSelection(value);
          }
        );
      else void browse([]);
    }
    return () => {
      controller.abort();
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [browse, requested, run]);
  const grant = () =>
    run(
      async (signal) => {
        const result = await performMobileDeviceAction('folder.grant', {}, signal);
        if (result.status === 'cancelled') return;
        if (result.status !== 'completed' || !mobileFolderRecord.safeParse(result.data).success)
          throw new Error(copy('文件暂时无法读取'));
        return list(undefined, undefined, signal);
      },
      (page) => {
        if (page) setDirectory({ path: [], ...page });
      }
    );
  const openSystem = (location: DeviceFileLocation) =>
    run(
      (signal) => updateDeviceFile(location, { mode: 'open' }, signal),
      () => {}
    );
  const open = (item: Item) => {
    if (item.folder) return void browse([...directory.path, item.address]);
    const { ref, path } = item.address;
    if (!path) return;
    if (item.exceedsPreviewLimit && canOpenFiles) return void openSystem({ ref, path });
    void run((signal) => loadFile({ ref, path }, signal), setSelection);
  };
  const readBlob = useCallback(
    async (signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!selection) throw new Error(copy('文件暂时无法读取'));
      return selection.file.blob;
    },
    [selection]
  );
  const notice = error && (
    <StatusNotice as="p" role="alert" tone="error">
      {error}
      {!selection && requested && canOpenFiles && (
        <Button type="link" onClick={() => void openSystem(requested)}>
          {copy('在系统中打开')}
        </Button>
      )}
    </StatusNotice>
  );
  const label = copy('本机文件');
  const choose = (
    <Button type="link" icon={<FolderOpen size={16} />} disabled={busy} onClick={grant}>
      {copy('选择文件夹')}
    </Button>
  );
  return (
    <>
      <DocumentNavigationGuard active={!!selection} canLeave={canLeave} />
      <DocumentBrowser
        presentation="workbench"
        label={label}
        root={{ name: label, icon: Smartphone }}
        items={directory.items}
        columns={['modified', 'size']}
        path={directory.path.map((folder, index) => ({ name: folder.name, id: String(index) }))}
        onNavigate={(id) => void browse(id === '' ? [] : directory.path.slice(0, Number(id) + 1))}
        onOpen={open}
        itemMenu={(item) => {
          if (!canOpenFiles || !item || item.folder || !item.address.path) return [];
          const { ref, path } = item.address;
          return [
            {
              key: 'open-original',
              label: copy('在系统中打开'),
              disabled: busy,
              onClick: () => void openSystem({ ref, path })
            }
          ];
        }}
        onRefresh={() => browse(directory.path)}
        loading={busy}
        notice={
          <>
            {directory.path.length === 0 && choose}
            {notice}
          </>
        }
        emptyText={copy(directory.path.length ? '此文件夹为空' : '已授权的文件夹')}
        footer={
          directory.cursor && (
            <Button disabled={busy} onClick={() => void browse(directory.path, directory.cursor)}>
              {copy('加载更多')}
            </Button>
          )
        }
        preview={
          selection && {
            key: JSON.stringify([
              selection.location.ref,
              selection.location.path,
              selection.file.digest
            ]),
            onReturn: () => void close(),
            content: (
              <>
                <MaterialDetailHeader
                  title={selection.file.name}
                  onBack={() => void close()}
                  meta={directory.path.map((folder) => folder.name).join(' / ')}
                  actions={
                    <>
                      {!selection.entry && (
                        <Button
                          aria-label={copy('重新读取文件')}
                          icon={<RefreshCw size={16} />}
                          disabled={busy}
                          onClick={() =>
                            void run((signal) => loadFile(selection.location, signal), setSelection)
                          }
                        />
                      )}
                      {selection.file.canOpen && (
                        <Button disabled={busy} onClick={() => void openSystem(selection.location)}>
                          {copy('在系统中打开')}
                        </Button>
                      )}
                    </>
                  }
                />
                {notice}
                {selection.entry ? (
                  <LocalTextPreview
                    entry={selection.entry}
                    registerCloseGuard={registerCloseGuard}
                    original={{
                      async load(signal) {
                        const { entry } = await loadFile(selection.location, signal);
                        if (!entry) throw new Error(copy('原文件已变化，请重新选择。'));
                        return entry;
                      },
                      async save(expectedDigest, text, signal) {
                        const localDigest = await updateDeviceFile(
                          selection.location,
                          { mode: 'replace', expectedDigest, text },
                          signal
                        );
                        if (!localDigest) throw new Error(copy('保存失败'));
                        return { localDigest, sizeBytes: new TextEncoder().encode(text).length };
                      }
                    }}
                  />
                ) : (
                  <FileVisualPreview
                    sourceKey={selection.file.digest}
                    name={selection.file.name}
                    mediaType={selection.file.blob.type}
                    sizeBytes={selection.file.blob.size}
                    loadBlob={readBlob}
                  />
                )}
              </>
            )
          }
        }
      />
    </>
  );
}

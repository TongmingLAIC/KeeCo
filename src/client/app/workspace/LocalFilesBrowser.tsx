import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { DesktopLocalEntry, DesktopLocalFilePage } from '@keeco/contracts';
import { Button, Modal, Input, PrimaryActionButton, type MenuProps } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  compareFileOrder,
  formatFileSize,
  formatMaterialTime,
  type FileOrder
} from '@keeco/shared/domain/fileMetadata';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { FileSystemToolbarSelect } from '@keeco/components/advanced/fileExplorer/FileSystemToolbarSelect';
import { FolderOpen, FolderPlus, Monitor, ShieldCheck, ShieldOff, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FileSystemCreateMenu } from './FileSystemExplorer';
import { FileVisualPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { MaterialDetailHeader } from './MaterialsCatalog';
import { folderShortcutLabel, useLocalFolders } from './LocalFolders';
import {
  absoluteDirectoryAddress,
  directoryAddressParts,
  directoryAddressPath
} from '@keeco/components/advanced/fileExplorer/directoryAddress';

function failure(reason: unknown) {
  const message = reason instanceof Error ? reason.message : '';
  return interfaceCopy(
    message.includes('local_name_exists')
      ? '同名项目已存在，请换一个名称。'
      : message.includes('local_file_too_large')
        ? '文件超过当前预览大小限制，无法渲染。'
        : message.includes('local_file_changed')
          ? '文件在读取期间发生变化，请重新打开。'
          : message.includes('local_path_link')
            ? '请用「打开文件夹」选择链接指向的位置。'
            : message.includes('local_open_failed')
              ? '未能打开文件，请检查默认应用后重试。'
              : '无法访问，请检查文件是否仍在原处及系统访问权限，然后刷新或重新选择文件夹。'
  );
}

export function LocalFilesBrowser() {
  const workspace = useLocalFolders();
  const { selected: folder, host, shortcuts = [] } = workspace ?? {};
  const token = folder?.token;
  const parts = folder?.parts;
  const [directory, setDirectory] = useState<{
    token: string;
    parts: string[];
    entries: DesktopLocalEntry[];
    next?: DesktopLocalFilePage['next'];
    error?: string;
  }>();
  const [revision, setRevision] = useState(0);
  const [reading, setReading] = useState(false);
  const [limit, setLimit] = useState(200);
  const [sort, setSort] = useState<FileOrder>('name');
  const [fileType, setFileType] = useState<'all' | 'document' | 'file'>('all');
  const [message, setMessage] = useState<{
    token?: string | undefined;
    text: string;
    error?: boolean;
  }>();
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<{ token: string; parts: string[]; name: string }>();
  const visiblePreview = preview?.token === token && preview?.parts === parts ? preview : undefined;
  const closePreview = () => setPreview(undefined);
  const readPreview = useCallback(
    async (signal: AbortSignal) => {
      if (!host?.read || !visiblePreview) throw new Error(interfaceCopy('文件暂时无法读取'));
      signal.throwIfAborted();
      try {
        const data = await host.read(visiblePreview.token, [
          ...visiblePreview.parts,
          visiblePreview.name
        ]);
        signal.throwIfAborted();
        return new Blob([new Uint8Array(data.bytes)]);
      } catch (reason) {
        signal.throwIfAborted();
        throw new Error(failure(reason), { cause: reason });
      }
    },
    [host, visiblePreview]
  );
  const [creating, setCreating] = useState<{ token: string; parts: string[]; origin: string[] }>();
  const [trustRequest, setTrustRequest] = useState<string>();
  const [folderName, setFolderName] = useState('');
  const readPage = useCallback(
    async (
      location: string[],
      cursor?: DesktopLocalFilePage['next']
    ): Promise<DesktopLocalFilePage> => {
      if (!host || !token) return { entries: [], next: null };
      if (host.listPage)
        return host.listPage(token, location, ...(cursor ? ([cursor] as const) : []));
      const entries = await host.list(token, location);
      const names = new Intl.Collator(undefined, { numeric: true });
      return {
        entries: [...entries].sort(
          (a, b) =>
            Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
            names.compare(a.name, b.name)
        ),
        next: null
      };
    },
    [host, token]
  );
  const acting = useRef(false);
  const listing = directory?.token === token && directory?.parts === parts ? directory : undefined;
  const busy = pending || Boolean(workspace?.choosing);

  useEffect(() => {
    if (!host || !token || !parts) return;
    let active = true;
    setTrustRequest(undefined);
    setReading(true);
    setDirectory((current) =>
      current?.token === token && current.parts === parts && !current.error ? current : undefined
    );
    setMessage(undefined);
    void readPage(parts)
      .then((page) => {
        if (!active) return;
        setLimit(200);
        setDirectory({ token, parts, ...page });
      })
      .catch((reason) => {
        if (active) setDirectory({ token, parts, entries: [], error: failure(reason) });
      })
      .finally(() => {
        if (active) setReading(false);
      });
    return () => {
      active = false;
    };
  }, [host, token, parts, readPage, revision]);

  async function run(work: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    setPending(true);
    setMessage(undefined);
    try {
      await work();
    } catch (reason) {
      setMessage({ token, text: failure(reason), error: true });
    } finally {
      acting.current = false;
      setPending(false);
    }
  }

  const choose = () => {
    if (workspace) void run(workspace.choose);
  };
  const text = message?.token === token ? message : undefined;
  const rootLabel = interfaceCopy('此电脑');
  const openFolder = {
    key: 'open-local-folder',
    label: interfaceCopy('打开文件夹'),
    icon: <FolderOpen size={16} />,
    disabled: busy,
    onClick: choose
  };
  if (!workspace || !folder || !host)
    return (
      <DocumentBrowser
        presentation="workbench"
        label={rootLabel}
        root={{ name: rootLabel, icon: Monitor }}
        columns={['modified', 'type', 'size']}
        columnLabels={{ modified: interfaceCopy('修改时间') }}
        locationPicker
        items={shortcuts.map((root) => ({
          id: root.token,
          name: folderShortcutLabel(root, shortcuts),
          folder: true,
          type: interfaceCopy('文件夹')
        }))}
        onNavigate={() => workspace?.select(null)}
        onOpen={(item) => workspace?.select(item.id)}
        directoryMenu={host && shortcuts.length ? [openFolder] : undefined}
        notice={
          text?.error && (
            <StatusNotice tone="error" role="alert">
              {text.text}
            </StatusNotice>
          )
        }
        rememberScroll={false}
        emptyText={
          host
            ? interfaceCopy('选择此电脑上的文件夹以浏览其中的文件。')
            : interfaceCopy('请在桌面版中打开本机文件。')
        }
        emptyActions={
          host &&
          shortcuts.length === 0 && (
            <PrimaryActionButton
              icon={<FolderOpen size={18} aria-hidden />}
              disabled={busy}
              onClick={choose}
            >
              {interfaceCopy('打开文件夹')}
            </PrimaryActionButton>
          )
        }
      />
    );

  const navigate = (next: string[]) => workspace.update(folder.token, { parts: next });
  const folderAddress = folder.path ?? folder.name;
  const separator = /^[a-z]:|^\\\\/i.test(folderAddress) ? '\\' : '/';
  const currentAddress = [
    folder.parts.length && folderAddress.endsWith(separator)
      ? folderAddress.slice(0, -1)
      : folderAddress,
    ...folder.parts
  ].join(separator);
  const navigateAddress = async (value: string, signal: AbortSignal) => {
    const path = directoryAddressPath(value);
    if (!path) throw new Error(interfaceCopy('输入文件夹路径'));
    const absolute = absoluteDirectoryAddress(path);
    let root = folder;
    let next: string[];
    if (absolute) {
      const windows = /^[a-z]:|^\/\//i.test(absolute);
      const compare = (part: string) => (windows ? part.toLowerCase() : part);
      const match = shortcuts
        .flatMap((candidate) => {
          const name = candidate.path ?? (candidate.isVolumeRoot ? candidate.name : '');
          const base = absoluteDirectoryAddress(name.replaceAll('\\', '/'))?.replace(/\/$/, '');
          if (
            base === undefined ||
            !(
              compare(absolute) === compare(base) ||
              compare(absolute).startsWith(compare(base + '/'))
            )
          )
            return [];
          return [{ candidate, base }];
        })
        .sort((left, right) => right.base.length - left.base.length)[0];
      if (!match) throw new Error(interfaceCopy('请先用「打开文件夹」选择目标目录。'));
      root = match.candidate;
      next = directoryAddressParts(absolute.slice(match.base.length));
    } else if (path === folder.name || path.startsWith(folder.name + '/')) {
      next = directoryAddressParts(path.slice(folder.name.length));
    } else {
      next = directoryAddressParts(path, folder.parts);
    }

    try {
      if (/^[a-z]:|^\\\\/i.test(root.path ?? root.name)) {
        const canonical: string[] = [];
        for (const part of next) {
          signal.throwIfAborted();
          const entries = await host.list(root.token, canonical);
          const directories = entries.filter((entry) => entry.kind === 'directory');
          const match =
            directories.find((entry) => entry.name === part) ??
            directories.find((entry) => entry.name.toLowerCase() === part.toLowerCase());
          if (!match) throw new Error('local_folder_missing');
          canonical.push(match.name);
        }
        next = canonical;
      }
      signal.throwIfAborted();
      await host.list(root.token, next);
    } catch (reason) {
      signal.throwIfAborted();
      throw new Error(failure(reason), { cause: reason });
    }
    signal.throwIfAborted();
    setPreview(undefined);
    workspace.update(root.token, { parts: next });
    workspace.select(root.token);
  };
  const entries = listing?.entries ?? [];
  const complete = Boolean(listing && !listing.next && !listing.error);
  const availableOrders: FileOrder[] = ['name'];
  if (complete && entries.some((entry) => entry.modifiedAt)) availableOrders.push('modified');
  if (complete && entries.some((entry) => entry.sizeBytes !== undefined))
    availableOrders.push('size');
  const currentSort = availableOrders.includes(sort) ? sort : 'name';
  const currentType = complete ? fileType : 'all';
  const compare = compareFileOrder(currentSort);
  const visibleEntries = complete
    ? entries
        .filter(
          (entry) =>
            currentType === 'all' ||
            entry.kind === 'directory' ||
            (currentType === 'document') === (entry.kind === 'document')
        )
        .toSorted(
          (left, right) =>
            Number(right.kind === 'directory') - Number(left.kind === 'directory') ||
            compare(left, right)
        )
    : entries;
  const systemAction = (name: string) =>
    folder.trusted &&
    host.supportsDocumentOpen !== false &&
    entries.some((entry) => entry.name === name && entry.kind === 'document')
      ? interfaceCopy('在系统中打开')
      : interfaceCopy('在系统中定位文件');
  const openSystem = (name: string) =>
    void run(async () => {
      const result = await host.open(folder.token, [...folder.parts, name]);
      setMessage({
        token,
        text: interfaceCopy(
          result === 'opened' ? '已用默认应用打开文件。' : '已在系统文件管理器中定位文件。'
        )
      });
    });
  const changeTrust = (trusted: boolean) =>
    void run(async () => {
      const result = await host.setTrust(folder.token, trusted);
      workspace.update(result.token, { trusted: result.trusted });
      setTrustRequest(undefined);
    });
  const previewFile = (name: string) =>
    setPreview({ token: folder.token, parts: folder.parts, name });
  const startCreate = (target: string[]) => {
    setMessage(undefined);
    setFolderName('');
    setCreating({ token: folder.token, parts: target, origin: folder.parts });
  };
  const otherFolders = shortcuts.filter((root) => root.token !== folder.token);
  const directoryMenu: MenuProps['items'] = [
    openFolder,
    ...(otherFolders.length
      ? [
          {
            key: 'local-folders',
            label: interfaceCopy('已打开的文件夹'),
            icon: <FolderOpen size={16} />,
            children: otherFolders.map((root) => ({
              key: root.token,
              label: folderShortcutLabel(root, shortcuts),
              onClick: () => {
                setPreview(undefined);
                workspace.select(root.token);
              }
            }))
          }
        ]
      : []),
    ...(host.revealFolder
      ? [
          {
            key: 'local-reveal',
            label: interfaceCopy('在系统中定位文件夹'),
            icon: <FolderOpen size={16} />,
            disabled: busy,
            onClick: () => void run(() => host.revealFolder!(folder.token, folder.parts))
          }
        ]
      : []),
    ...(host.supportsDocumentOpen !== false
      ? [
          {
            key: 'local-trust',
            label: interfaceCopy(folder.trusted ? '撤销信任' : '信任此文件夹'),
            icon: folder.trusted ? <ShieldOff size={16} /> : <ShieldCheck size={16} />,
            disabled: busy,
            onClick: () => {
              if (folder.trusted) return changeTrust(false);
              setMessage(undefined);
              setTrustRequest(folder.token);
            }
          }
        ]
      : []),
    {
      key: 'local-close',
      label: interfaceCopy('关闭文件夹 {{v0}}', { v0: folder.name }),
      icon: <X size={16} />,
      disabled: busy,
      onClick: () => void run(() => workspace.close(folder.token))
    }
  ];
  const creatingHere =
    creating?.token === folder.token && creating.origin === folder.parts && folder.trusted;
  const resultNotice = text && (
    <StatusNotice tone={text.error ? 'error' : 'success'} role={text.error ? 'alert' : 'status'}>
      {text.text}
    </StatusNotice>
  );
  const previewKey = JSON.stringify([folder.token, folder.parts, visiblePreview?.name]);
  return (
    <>
      <DocumentBrowser
        presentation="workbench"
        key={folder.token}
        label={rootLabel}
        root={{ name: rootLabel, icon: Monitor }}
        columns={['modified', 'type', 'size']}
        columnLabels={{ modified: interfaceCopy('修改时间') }}
        addressValue={currentAddress}
        onNavigateAddress={navigateAddress}
        preview={
          visiblePreview && {
            key: previewKey,
            onReturn: closePreview,
            content: (
              <>
                <MaterialDetailHeader
                  title={visiblePreview.name}
                  onBack={closePreview}
                  meta={[folder.name, ...visiblePreview.parts].join(' / ')}
                  actions={
                    <>
                      <Button onClick={() => previewFile(visiblePreview.name)}>
                        {interfaceCopy('重新读取文件')}
                      </Button>
                      <Button disabled={busy} onClick={() => openSystem(visiblePreview.name)}>
                        {systemAction(visiblePreview.name)}
                      </Button>
                    </>
                  }
                />
                {resultNotice}
                <FileVisualPreview
                  key={previewKey}
                  sourceKey={previewKey}
                  name={visiblePreview.name}
                  mediaType=""
                  loadBlob={readPreview}
                />
              </>
            )
          }
        }
        items={(host.listPage ? visibleEntries : visibleEntries.slice(0, limit)).map((entry) => ({
          ...entry,
          id: entry.name,
          folder: entry.kind === 'directory',
          canPreview: entry.kind !== 'link',
          size: entry.sizeBytes === undefined ? undefined : formatFileSize(entry.sizeBytes),
          modified: entry.modifiedAt ? formatMaterialTime(entry.modifiedAt) : undefined,
          type: interfaceCopy(
            entry.kind === 'directory'
              ? '文件夹'
              : entry.kind === 'link'
                ? '符号链接'
                : entry.kind === 'document'
                  ? '文档'
                  : '文件'
          )
        }))}
        sort={{
          value: currentSort,
          onChange: setSort,
          available: availableOrders,
          disabled: availableOrders.length < 2
        }}
        typeFilter={
          <FileSystemToolbarSelect
            label={interfaceCopy('文件类型')}
            value={currentType}
            onChange={setFileType}
            disabled={!complete || entries.length === 0}
            options={[
              { value: 'all', label: interfaceCopy('全部类型') },
              { value: 'document', label: interfaceCopy('文档') },
              { value: 'file', label: interfaceCopy('其他文件') }
            ]}
          />
        }
        directoryMenu={directoryMenu}
        renderCreateMenu={
          host.createFolder && folder.trusted
            ? () => (
                <FileSystemCreateMenu
                  disabled={busy}
                  items={[
                    {
                      key: 'create-local-folder',
                      label: interfaceCopy('新建文件夹'),
                      icon: <FolderPlus size={16} />,
                      onClick: () => startCreate(folder.parts)
                    }
                  ]}
                />
              )
            : undefined
        }
        path={[
          { id: '0', name: folder.name },
          ...folder.parts.map((name, index) => ({ id: String(index + 1), name }))
        ]}
        onNavigate={(id) => {
          if (id === '') {
            setPreview(undefined);
            workspace.select(null);
          } else {
            navigate(folder.parts.slice(0, Number(id)));
          }
        }}
        onOpen={(item) => {
          const next = [...folder.parts, item.name];
          if (item.kind === 'directory') navigate(next);
          else if (host.read && item.kind !== 'link') previewFile(item.name);
          else openSystem(item.name);
        }}
        onPreview={host.read ? (item) => previewFile(item.name) : undefined}
        itemMenu={(item) => {
          if (!item) return [];
          if (!item.folder) {
            return [
              {
                key: 'system-open',
                label: systemAction(item.name),
                disabled: busy,
                onClick: () => openSystem(item.name)
              }
            ];
          }
          const target = [...folder.parts, item.name];
          return [
            ...(host.createFolder && folder.trusted
              ? [
                  {
                    key: 'create-folder',
                    label: interfaceCopy('新建文件夹'),
                    disabled: busy,
                    onClick: () => startCreate(target)
                  }
                ]
              : []),
            ...(host.revealFolder
              ? [
                  {
                    key: 'reveal',
                    label: interfaceCopy('在系统中定位文件夹'),
                    disabled: busy,
                    onClick: () => void run(() => host.revealFolder!(folder.token, target))
                  }
                ]
              : [])
          ];
        }}
        loading={!listing}
        refreshing={reading && Boolean(listing)}
        error={listing?.error}
        notice={creatingHere || trustRequest === folder.token ? undefined : resultNotice}
        onRefresh={() => setRevision((value) => value + 1)}
        rememberScroll={false}
        emptyText={interfaceCopy('此文件夹为空')}
        footer={
          ((!host.listPage && limit < visibleEntries.length) || listing?.next) && (
            <Button
              disabled={busy || reading}
              onClick={() => {
                if (!listing?.next || !host.listPage) {
                  setLimit(limit + 200);
                  return;
                }
                const cursor = listing.next;
                void run(async () => {
                  const page = await readPage(folder.parts, cursor);
                  setDirectory((current) =>
                    current === listing
                      ? {
                          ...listing,
                          entries: [...listing.entries, ...page.entries],
                          next: page.next
                        }
                      : current
                  );
                });
              }}
            >
              {interfaceCopy('加载更多')}
            </Button>
          )
        }
      />
      <Modal
        open={trustRequest === folder.token && !folder.trusted}
        confirmationTone="warning"
        overlaySize="compact"
        title={interfaceCopy('是否信任此文件夹？')}
        okText={interfaceCopy('信任此文件夹')}
        cancelText={interfaceCopy('仅浏览')}
        confirmLoading={pending}
        onCancel={() => !busy && setTrustRequest(undefined)}
        onOk={() => {
          if (!busy && trustRequest === folder.token && !folder.trusted) changeTrust(true);
        }}
      >
        <p>
          {interfaceCopy(
            '仅浏览可预览和定位文件。信任后，还可用默认应用打开原文件，并在确认后新建文件夹。'
          )}
        </p>
        <p>
          {interfaceCopy('所选目录')}{' '}
          <strong>{[folder.parentName, folder.name].filter(Boolean).join(' / ')}</strong>
        </p>
        <StatusNotice tone="info">{interfaceCopy('此决定适用于当前目录及其子目录。')}</StatusNotice>
        {text?.error && resultNotice}
      </Modal>
      <Modal
        open={creatingHere}
        overlaySize="compact"
        confirmationTone="warning"
        title={interfaceCopy('在此位置新建文件夹？')}
        okText={interfaceCopy('创建')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={pending}
        okButtonProps={{
          disabled:
            !folderName.trim() ||
            /[/\\]/.test(folderName) ||
            ['.', '..'].includes(folderName.trim())
        }}
        onCancel={() => {
          if (busy) return;
          setCreating(undefined);
          setMessage(undefined);
        }}
        onOk={() =>
          void run(async () => {
            if (
              creatingHere &&
              (await host.createFolder?.(folder.token, creating.parts, folderName.trim()))
            ) {
              setRevision((value) => value + 1);
              setCreating(undefined);
            }
          })
        }
      >
        <p>{interfaceCopy('新目录会写入本机。')}</p>
        {creatingHere && (
          <p>
            {interfaceCopy('位置')}{' '}
            <strong>
              {[folder.parentName, folder.name, ...creating.parts].filter(Boolean).join(' / ')}
            </strong>
          </p>
        )}
        <Input
          autoFocus
          aria-label={interfaceCopy('文件夹名称')}
          value={folderName}
          maxLength={255}
          onChange={(event) => {
            setFolderName(event.target.value);
            setMessage(undefined);
          }}
        />
        {text?.error && (
          <StatusNotice as="p" tone="error" role="alert">
            {text.text}
          </StatusNotice>
        )}
      </Modal>
    </>
  );
}

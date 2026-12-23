import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { Button, Form, Input, Modal, Select } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { fetchOfficeCapabilities, invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeCapabilities } from '@keeco/shared/api/types/office';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { useDraftFilePanelHref } from '@keeco/shared/pluginUI/filePanels';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { FILE_CATALOG_CHANGED } from '@keeco/shared/host/fileCatalogEvents';

const formatLabels: Record<string, string> = {
  docx: 'Word',
  xlsx: 'Excel',
  pptx: 'PowerPoint',
  markdown: 'Markdown',
  text: '文本',
  code: '代码'
};
export function NewDocumentButton({
  onOpen,
  placeInFolder,
  folderLabel,
  renderTrigger,
  subtle = false
}: {
  subtle?: boolean;
  folderLabel?: string;
  renderTrigger?: (showDialog: () => void) => ReactNode;
  placeInFolder?: (entry: FileEntry) => Promise<FileEntry>;
  onOpen(entry: FileEntry): boolean | Promise<boolean>;
}) {
  const location = useLocation();
  const draftHref = useDraftFilePanelHref();
  const readOnly = useFileReadOnlyPresentation();
  const [open, setOpen] = useState(false),
    [title, setTitle] = useState(''),
    [format, setFormat] = useState('docx');
  const [formats, setFormats] = useState<NonNullable<OfficeCapabilities['formatCapabilities']>>([]);
  const [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const pending = useRef<
    | {
        input: { title: string; format: string };
        key: string;
        entry?: FileEntry;
        place?: (entry: FileEntry) => Promise<FileEntry>;
        uncertain?: boolean;
      }
    | undefined
  >(undefined);
  const working = useRef(false);
  async function load() {
    setLoading(true);
    setError('');
    try {
      const choices =
        (await fetchOfficeCapabilities()).formatCapabilities?.filter(
          (item) => item.creatable && formatLabels[item.format]
        ) ?? [];
      setFormats(choices);
      if (!choices.some((item) => item.format === format)) setFormat(choices[0]?.format ?? '');
      if (!choices.length) setError(interfaceCopy('当前没有可新建的文档格式。'));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : interfaceCopy('文档服务暂不可用。'));
    } finally {
      setLoading(false);
    }
  }
  async function save() {
    if (
      working.current ||
      !title.trim() ||
      !format ||
      !formats.some((item) => item.format === format)
    )
      return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      if (!pending.current)
        pending.current = {
          input: { title: title.trim(), format },
          place: placeInFolder,
          key: createClientCorrelationToken()
        };
      const request = pending.current;
      if (!request.entry) {
        const result = await invokeOffice('create', request.input, request.key);
        if (!result.documentId || !result.name || !result.format)
          throw new Error(interfaceCopy('文档保存结果不完整，请重试。'));
        request.entry = {
          id: result.documentId,
          kind: 'document',
          name: result.name,
          version: result.version,
          mediaType: formats.find((item) => item.format === result.format)?.mediaType ?? ''
        };
        window.dispatchEvent(new Event(FILE_CATALOG_CHANGED));
      }
      if (request.place) {
        try {
          request.entry = await request.place(request.entry);
          delete request.place;
        } catch (cause) {
          throw new Error(interfaceCopy('文档已保存至根目录。移入目标文件夹失败，请重试。'), {
            cause
          });
        }
      }
      if (!(await onOpen(request.entry)))
        throw new Error(interfaceCopy('文档已保存，打开失败，请重试。'));
      pending.current = undefined;
      setOpen(false);
      setTitle('');
    } catch (reason) {
      const request = pending.current;
      const invalid =
        reason &&
        typeof reason === 'object' &&
        'status' in reason &&
        (reason.status === 400 || reason.status === 422);
      if (request && !request.entry && !request.uncertain && invalid) pending.current = undefined;
      else if (request && !request.entry) request.uncertain = true;
      setError(reason instanceof Error ? reason.message : interfaceCopy('文档创建失败，请重试。'));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  if (readOnly) return null;
  function showDialog() {
    setOpen(true);
    void load();
  }
  return (
    <>
      {renderTrigger ? (
        renderTrigger(showDialog)
      ) : (
        <Button
          type={subtle ? 'text' : 'primary'}
          icon={subtle ? <Plus size={16} aria-hidden /> : undefined}
          onClick={showDialog}
        >
          {interfaceCopy(subtle ? '创建' : '新建')}
        </Button>
      )}
      <Modal
        open={open}
        title={interfaceCopy('新建文档')}
        overlaySize="prompt"
        okText={interfaceCopy(
          pending.current?.place && pending.current.entry
            ? '重试移动'
            : pending.current?.entry
              ? '打开文档'
              : pending.current
                ? '重试创建'
                : '创建'
        )}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        okButtonProps={{ disabled: loading || !title.trim() || !formats.length }}
        onOk={() => void save()}
        onCancel={() => {
          if (!busy) setOpen(false);
        }}
      >
        {draftHref && !busy && !pending.current && (
          <Link
            to={draftHref}
            state={{ materialsReturn: location.pathname + location.search }}
            onClick={() => setOpen(false)}
          >
            {interfaceCopy('从模板新建')}
          </Link>
        )}
        <Form layout="vertical">
          <Form.Item label={interfaceCopy('名称')}>
            <Input
              aria-label={interfaceCopy('名称')}
              autoFocus
              value={title}
              disabled={busy || !!pending.current}
              onChange={(event) => setTitle(event.target.value)}
              onPressEnter={() => void save()}
            />
          </Form.Item>
          <Form.Item label={interfaceCopy('格式')}>
            <Select
              aria-label={interfaceCopy('格式')}
              value={format}
              disabled={busy || loading || !!pending.current}
              options={formats.map((item) => ({
                value: item.format,
                label: formatLabels[item.format]
              }))}
              onChange={setFormat}
            />
          </Form.Item>
        </Form>
        <p>
          {interfaceCopy('位置')}：{folderLabel || interfaceCopy('会话产物')}
        </p>
        {loading && <ContentState busy title={interfaceCopy('正在加载文档格式…')} />}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
            {pending.current?.uncertain &&
              !pending.current.entry &&
              interfaceCopy(' 创建结果尚未确认，重试将恢复本次文档。')}
          </StatusNotice>
        )}
        {!loading && !formats.length && (
          <Button onClick={() => void load()}>{interfaceCopy('重试')}</Button>
        )}
      </Modal>
    </>
  );
}

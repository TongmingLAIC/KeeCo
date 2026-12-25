import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Button as ControlButton, CloseButton } from '@keeco/components/basic/Controls';
import { Dropdown } from '@keeco/components/basic';
import { BookOpen, Download, MoreHorizontal, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  downloadAgentAttachment,
  getAgentAttachment,
  getAgentAttachmentTextWindow,
  retryAgentAttachmentParsing
} from '@keeco/shared/api/agentAttachments';
import { ApiError } from '@keeco/shared/api/errors';
import type { AgentAttachmentView } from '@keeco/shared/api/types';
import {
  attachmentDisplayName,
  documentFormatOf,
  isPreviewableFormat
} from './attachmentPresentation';
import {
  attachmentTypeBadge,
  formatAttachmentSize
} from '@keeco/components/advanced/composerAttachments';
import { useOpenSessionDocument } from '@keeco/shared/pluginUI/sessionDocuments';
import './MessageFileCard.css';

/** Reader position pinned to the content+parse version it was opened with. */
interface AttachmentReaderPin {
  offset: number;
  contentDigest: string;
  parseDigest: string;
}

interface AttachmentReaderState {
  chunks: string[];
  nextOffset: number;
  hasMore: boolean;
  contentDigest: string;
  parseDigest: string;
  extractedCharacters: number;
  sourceTruncated: boolean;
}

function readerPinKey(attachmentId: string): string {
  return `keeco.attachment.reader.${attachmentId}`;
}

function readStoredPin(attachmentId: string): AttachmentReaderPin | null {
  try {
    const raw = sessionStorage.getItem(readerPinKey(attachmentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AttachmentReaderPin>;
    if (
      typeof parsed.offset !== 'number' ||
      !Number.isInteger(parsed.offset) ||
      parsed.offset < 0 ||
      typeof parsed.contentDigest !== 'string' ||
      typeof parsed.parseDigest !== 'string' ||
      parsed.contentDigest === '' ||
      parsed.parseDigest === ''
    ) {
      return null;
    }
    return {
      offset: parsed.offset,
      contentDigest: parsed.contentDigest,
      parseDigest: parsed.parseDigest
    };
  } catch {
    return null;
  }
}

function storeReaderPin(attachmentId: string, pin: AttachmentReaderPin): void {
  try {
    sessionStorage.setItem(readerPinKey(attachmentId), JSON.stringify(pin));
  } catch {
    /* Storage outages (private mode) must not break reading itself. */
  }
}

function clearStoredPin(attachmentId: string): void {
  try {
    sessionStorage.removeItem(readerPinKey(attachmentId));
  } catch {
    /* Nothing pinned is an acceptable failure here. */
  }
}

/** The server refuses a pinned read whose version changed with a typed 409. */
function attachmentVersionConflict(error: unknown): 'content' | 'parse' | null {
  if (!(error instanceof ApiError) || !error.isConflict) return null;
  const body = error.body as { error?: { code?: unknown } } | null | undefined;
  const code = body?.error?.code;
  if (code === 'attachment_content_changed') return 'content';
  if (code === 'attachment_parse_changed') return 'parse';
  return null;
}

export function MessageFileCard({
  attachmentId,
  fallbackName
}: {
  attachmentId: string;
  fallbackName: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [file, setFile] = useState<AgentAttachmentView>();
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState('');
  // Full-text reader (G5 recovery: same content digest + same parse version
  // across refresh/switch; the position rides the pinned digests).
  const [readerOpen, setReaderOpen] = useState(false);
  const [reader, setReader] = useState<AttachmentReaderState>();
  const [readerLoading, setReaderLoading] = useState(false);
  const [readerError, setReaderError] = useState('');
  const [versionStale, setVersionStale] = useState<'content' | 'parse' | null>(null);
  const reading = useRef(false);
  const readerEpoch = useRef(0);
  const openDocument = useOpenSessionDocument();
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setFile(undefined);
    // A reused card instance must not carry another attachment's reader.
    readerEpoch.current += 1;
    reading.current = false;
    setReaderOpen(false);
    setReader(undefined);
    setReaderLoading(false);
    setReaderError('');
    setVersionStale(null);
    const load = () => {
      void getAgentAttachment(attachmentId)
        .then((value) => {
          if (!active) return;
          setFile(value);
          if (value.status === 'pending') timer = setTimeout(load, 3000);
        })
        .catch(() => {
          /* Missing metadata must not prevent an authenticated download. */
        });
    };
    load();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [attachmentId]);
  const name = attachmentDisplayName(file, fallbackName);
  const format = documentFormatOf(name, file?.mediaType);
  const previewable = isPreviewableFormat(format);
  const structuredOffice = format === 'docx' || format === 'xlsx' || format === 'pptx';
  const badge = attachmentTypeBadge(name);
  const size = file?.sizeBytes ? formatAttachmentSize(file.sizeBytes) : undefined;
  const updatedAt = attachmentUpdatedAt(file?.createdAt);
  const parseStatus =
    file?.status === 'failed'
      ? file.parseDiagnostic === 'parser_unavailable'
        ? '解析器暂不可用'
        : '解析失败'
      : file?.status === 'pending'
        ? '待解析'
        : file?.status === 'partial'
          ? file.parseDiagnostic === 'visual_only'
            ? '图像已保留，文字未识别'
            : file.parseDiagnostic === 'text_extraction_limit' && format === 'pdf'
              ? '全文提取超出上限，可按页读取'
              : file.parseDiagnostic === 'text_unavailable'
                ? structuredOffice
                  ? '全文文字不可用，可按结构读取'
                  : '原件已保留，未提取到文字'
                : file.parseDiagnostic === 'text_extraction_failed' && structuredOffice
                  ? '全文提取失败，可按结构读取'
                  : '原件已保留，内容未解析'
          : file?.status === 'ready' &&
              (file.parseRoute === 'pptx_xml_fallback' ||
                file.parseDiagnostic === 'pptx_xml_text_fallback')
            ? '已用幻灯片文字回退'
            : file?.status === 'ready' && file.parseRoute === 'pdf_visible_crop_bbox'
              ? '文字按可见页面提取'
              : '';
  const metadata = [
    format === 'other' ? '' : format.toUpperCase(),
    size,
    parseStatus,
    updatedAt
  ].filter(Boolean);
  const download = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await downloadAgentAttachment(attachmentId, name);
    } catch {
      setError('文件下载失败，请重试。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const retryParsing = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setRetrying(true);
    setError('');
    try {
      const updated = await retryAgentAttachmentParsing(attachmentId);
      setFile(updated);
      if (updated.status === 'failed') setError('文件仍无法解析，原件可继续下载。');
      if (updated.status === 'partial') {
        const office = documentFormatOf(updated.name, updated.mediaType);
        setError(
          office === 'pdf' && updated.parseDiagnostic === 'text_extraction_limit'
            ? '全文提取仍超出上限，可打开原件或按页读取。'
            : (office === 'docx' || office === 'xlsx' || office === 'pptx') &&
                (updated.parseDiagnostic === 'text_unavailable' ||
                  updated.parseDiagnostic === 'text_extraction_failed')
              ? '全文文字仍不可用，可打开原件或按结构读取。'
              : '原件仍可下载，当前解析器未提供正文。'
        );
      }
    } catch {
      setError('重新解析失败，原件仍可下载。');
    } finally {
      pending.current = false;
      setBusy(false);
      setRetrying(false);
    }
  };
  const open = () => {
    if (previewable) openDocument({ attachmentId, name });
    else void download();
  };
  // ---- Full-text reader (G5 recovery: same content digest + same parse
  // version across refresh/switch; the position rides the pinned digests). ----
  const readable = file?.status === 'ready' && format !== 'other';
  const loadReaderWindow = async (offset: number, append: boolean) => {
    if (reading.current) return;
    reading.current = true;
    setReaderLoading(true);
    setReaderError('');
    setVersionStale(null);
    // A stored pin keeps the paged read on the exact version the reader last
    // saw; an unpinned first read starts fresh at the requested offset.
    const pin = readStoredPin(attachmentId);
    const epoch = readerEpoch.current;
    try {
      const view = await getAgentAttachmentTextWindow(
        attachmentId,
        pin?.contentDigest ?? '',
        pin?.parseDigest ?? '',
        offset
      );
      // The card may have switched to another attachment mid-flight.
      if (epoch !== readerEpoch.current) return;
      storeReaderPin(attachmentId, {
        offset: view.offset,
        contentDigest: view.contentDigest,
        parseDigest: view.parseDigest
      });
      // The wire contract ends the stream with nextOffset 0 — hasMore is not
      // a server-produced field, so never trust it for paging decisions.
      const more = view.nextOffset !== 0;
      setReader((previous) =>
        previous && append
          ? {
              ...previous,
              chunks: [...previous.chunks, view.content],
              nextOffset: view.nextOffset,
              hasMore: more,
              contentDigest: view.contentDigest,
              parseDigest: view.parseDigest,
              extractedCharacters: view.extractedCharacters,
              sourceTruncated: view.sourceTruncated
            }
          : {
              chunks: [view.content],
              nextOffset: view.nextOffset,
              hasMore: more,
              contentDigest: view.contentDigest,
              parseDigest: view.parseDigest,
              extractedCharacters: view.extractedCharacters,
              sourceTruncated: view.sourceTruncated
            }
      );
    } catch (error) {
      if (epoch !== readerEpoch.current) return;
      const conflict = attachmentVersionConflict(error);
      if (conflict) setVersionStale(conflict);
      else setReaderError('全文读取失败，请重试。');
    } finally {
      reading.current = false;
      if (epoch === readerEpoch.current) setReaderLoading(false);
    }
  };
  const openReader = () => {
    setReaderOpen(true);
    // Resume: the stored pin's offset is where the last window began — a
    // refresh continues the same version from the same position.
    if (!reader) void loadReaderWindow(readStoredPin(attachmentId)?.offset ?? 0, false);
  };
  const rereadCurrentVersion = () => {
    clearStoredPin(attachmentId);
    setReader(undefined);
    void loadReaderWindow(0, false);
  };
  const retryReader = () => {
    void loadReaderWindow(
      reader ? reader.nextOffset : (readStoredPin(attachmentId)?.offset ?? 0),
      Boolean(reader)
    );
  };
  return (
    <section
      className="message-file-attachment"
      aria-label={interfaceCopy('文件：{{v0}}', { v0: name })}
    >
      <div className="message-file-card">
        <ControlButton
          type="text"
          presentation="selectable-row"
          htmlType="button"
          className="message-file-card-main"
          onClick={open}
          disabled={busy}
          aria-label={`${previewable ? '打开' : '下载'} ${name}`}
          aria-busy={busy || undefined}
        >
          <span className={`message-file-card-icon is-${badge.tone}`} aria-hidden>
            {badge.letter}
          </span>
          <span className="message-file-card-info">
            <strong title={name}>{name}</strong>
            <small>
              {retrying
                ? interfaceCopy('解析中…')
                : busy
                  ? interfaceCopy('下载中…')
                  : metadata.length
                    ? metadata.map((value, index) => <span key={index}>{value}</span>)
                    : interfaceCopy('文件')}
            </small>
          </span>
        </ControlButton>
        <div className="message-file-card-actions">
          {file?.status === 'failed' || file?.status === 'pending' || file?.status === 'partial' ? (
            <ControlButton
              htmlType="button"
              disabled={busy}
              aria-label={interfaceCopy('重新解析 {{v0}}', { v0: name })}
              onClick={() => void retryParsing()}
            >
              <RotateCcw size={17} aria-hidden />
            </ControlButton>
          ) : null}
          {readable ? (
            <ControlButton
              htmlType="button"
              disabled={busy}
              aria-label={interfaceCopy('读取全文 {{v0}}', { v0: name })}
              onClick={openReader}
            >
              <BookOpen size={17} aria-hidden />
            </ControlButton>
          ) : null}
          {previewable ? (
            <ControlButton
              htmlType="button"
              disabled={busy}
              aria-label={interfaceCopy('下载 {{v0}}', { v0: name })}
              onClick={() => void download()}
            >
              <Download size={17} aria-hidden />
            </ControlButton>
          ) : null}
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                ...(previewable ? [{ key: 'open', label: interfaceCopy('打开') }] : []),
                ...(readable ? [{ key: 'read', label: interfaceCopy('读取全文') }] : []),
                ...(file?.status === 'failed' ||
                file?.status === 'pending' ||
                file?.status === 'partial'
                  ? [{ key: 'retry', label: interfaceCopy('重新解析') }]
                  : []),
                { key: 'download', label: interfaceCopy('下载') }
              ],
              onClick: ({ key }) => {
                if (key === 'open') open();
                else if (key === 'read') openReader();
                else if (key === 'retry') void retryParsing();
                else void download();
              }
            }}
          >
            <ControlButton
              htmlType="button"
              aria-label={interfaceCopy('更多文件操作 {{v0}}', { v0: name })}
            >
              <MoreHorizontal size={17} aria-hidden />
            </ControlButton>
          </Dropdown>
        </div>
      </div>
      {readerOpen ? (
        <div
          className="message-file-reader"
          role="region"
          aria-label={interfaceCopy('全文：{{v0}}', { v0: name })}
        >
          <div className="message-file-reader-head">
            <strong>{interfaceCopy('全文读取')}</strong>
            <div className="message-file-reader-head-actions">
              {reader ? (
                <span className="message-file-reader-meta">
                  {interfaceCopy('已读 {{v0}} / 共 {{v1}} 字符', {
                    v0: reader.chunks.join('').length,
                    v1: reader.extractedCharacters
                  })}
                  {reader.sourceTruncated ? interfaceCopy(' · 来源解析已截断') : ''}
                </span>
              ) : null}
              <CloseButton
                label={interfaceCopy('关闭全文 {{v0}}', { v0: name })}
                iconSize={16}
                onClick={() => setReaderOpen(false)}
              />
            </div>
          </div>
          {reader ? (
            <pre className="message-file-reader-content">{reader.chunks.join('')}</pre>
          ) : readerLoading ? (
            <ContentState
              busy
              title={interfaceCopy('读取中…')}
              className="message-file-reader-status"
            />
          ) : null}
          {reader?.hasMore ? (
            <ControlButton
              htmlType="button"
              className="message-file-reader-more"
              disabled={readerLoading}
              onClick={() => void loadReaderWindow(reader.nextOffset, true)}
            >
              {interfaceCopy('继续读取')}
            </ControlButton>
          ) : null}
          {versionStale ? (
            <StatusNotice as="div" tone="error" className="message-file-reader-stale" role="alert">
              <span>
                {versionStale === 'content'
                  ? interfaceCopy('文件内容已更新，原读取位置基于旧版本。')
                  : interfaceCopy('文件解析版本已更新，原读取位置基于旧版本。')}
              </span>
              <ControlButton
                htmlType="button"
                disabled={readerLoading}
                onClick={rereadCurrentVersion}
              >
                {interfaceCopy('按当前版本重新读取')}
              </ControlButton>
            </StatusNotice>
          ) : null}
          {readerError ? (
            <StatusNotice as="div" tone="error" className="message-file-reader-error" role="alert">
              <span>{readerError}</span>
              <ControlButton htmlType="button" disabled={readerLoading} onClick={retryReader}>
                {interfaceCopy('重试')}
              </ControlButton>
            </StatusNotice>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <StatusNotice as="span" tone="error" className="message-file-card-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </section>
  );
}

function attachmentUpdatedAt(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `更新于 ${new Intl.DateTimeFormat(interfaceLocale(), {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date)}`;
}

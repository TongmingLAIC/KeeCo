import { LoadingLogo } from '@keeco/components/basic/LoadingLogo';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowUpRight, Download, Expand, ImageDown, Headphones, Link2, Play } from 'lucide-react';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { Button, Modal } from '@keeco/components/basic';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { FileMediaPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import type { PluginDeliveryAttachment } from '@keeco/contracts';
import { formatByteSize, resourceTypeLabel } from '../../shared/domain/artifactPayload';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import { getAgentAttachment, readAgentAttachmentBlob } from '../../shared/api/agentAttachments';
import { mediaId, isFileImage, fileImages, deviceImages } from './sessionImageSources';
import { canSaveDeviceAttachment, saveDeviceAttachment } from '../plugins/deviceAttachments';
import { useRemoteSession } from './SessionAccess';
import { createRemoteSessionAttachments } from '../plugins/sessionTransport';
import './sessionMedia.css';
import { hostCapability } from '../../shared/host/hostCapabilities';

export interface DeliveryMedia extends Partial<PluginDeliveryAttachment> {
  artifactId: string;
  attachments?: PluginDeliveryAttachment[];
  evidenceId?: string;
  name?: string;
}

export const attachmentDownloadUrl = (id: string) =>
  '/api/v1/agent-attachments/download?attachmentId=' + encodeURIComponent(id);
export function attachmentLinkId(href?: string) {
  const id = /^\/api\/(?:self\/)?v1\/agent-attachments\/download\?attachmentId=(.+)$/.exec(
    href ?? ''
  )?.[1];
  return id && mediaId.test(id) ? id : undefined;
}
const nativeAttachments = {
  get: getAgentAttachment,
  readBlob: readAgentAttachmentBlob,
  download: (id: string) => saveDeviceAttachment('download', id),
  savePhoto: (id: string) => saveDeviceAttachment('savePhoto', id)
};

export function useMediaTransport() {
  const remote = useRemoteSession();
  const paired = useMemo(() => (remote ? createRemoteSessionAttachments(remote) : null), [remote]);
  return paired ?? (hostCapability('mobileRuntime') ? nativeAttachments : null);
}
export function useMediaUrl(
  id: string | undefined,
  transport: { readBlob(id: string, signal: AbortSignal): Promise<Blob> } | null,
  requested: boolean | number
): { url?: string; error?: string } {
  const [result, setResult] = useState<{
    id: string;
    transport: typeof transport;
    requested: typeof requested;
    url?: string;
    error?: string;
  }>();
  useEffect(() => {
    if (!transport || !id || !requested) return;
    const controller = new AbortController();
    let url: string | undefined;
    let loading = false;
    const read = async () => {
      if (loading) return;
      loading = true;
      try {
        const blob = await transport.readBlob(id, controller.signal);
        if (controller.signal.aborted) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        setResult({ id, transport, requested, url });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (url) URL.revokeObjectURL(url);
        url = undefined;
        setResult({
          id,
          transport,
          requested,
          error: error instanceof Error ? error.message : copy('附件读取失败')
        });
      } finally {
        loading = false;
      }
    };
    const refresh = () => {
      if (!document.hidden) void read();
    };
    void read();
    if (transport === fileImages || transport === deviceImages) {
      window.addEventListener('focus', refresh);
      document.addEventListener('visibilitychange', refresh);
    }
    return () => {
      controller.abort();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, transport, requested]);
  if (!id) return {};
  if (!transport) return { url: attachmentDownloadUrl(id) };
  return result?.id === id && result.transport === transport && result.requested === requested
    ? result
    : {};
}

export function AttachmentDownload({
  id,
  name,
  onBrowserDownload,
  children
}: {
  id: string;
  name?: string;
  onBrowserDownload?: () => void;
  children?: ReactNode;
}) {
  const transport = useMediaTransport();
  const [error, setError] = useState('');
  const label = children ? undefined : copy('下载') + (name ?? copy('附件'));
  const contents = children ?? <Download size={17} aria-hidden="true" />;
  if (!transport)
    return (
      <a
        className={children ? undefined : 'sess-media-action'}
        href={attachmentDownloadUrl(id)}
        download={name ?? true}
        onClick={onBrowserDownload}
        aria-label={label}
        title={label}
      >
        {contents}
      </a>
    );
  return (
    <>
      <Button
        type="text"
        aria-label={label}
        title={label}
        onClick={async () => {
          try {
            setError('');
            await transport.download(id, name ?? (await transport.get(id)).name);
          } catch (err) {
            setError(err instanceof Error ? err.message : copy('下载失败'));
          }
        }}
      >
        {contents}
      </Button>
      {error && (
        <StatusNotice as="span" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </>
  );
}

export function PhotoSave({ id, children }: { id: string; children?: ReactNode }) {
  const transport = useMediaTransport();
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!hostCapability('deviceActions')) return;
    const controller = new AbortController();
    void canSaveDeviceAttachment('savePhoto', controller.signal)
      .then((allowed) => {
        if (!controller.signal.aborted) setAvailable(allowed);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [id]);
  if (!available) return null;
  const label = copy('保存到相册');
  return (
    <>
      <Button
        type="text"
        aria-label={label}
        title={label}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            await transport?.savePhoto(id);
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : copy('保存失败'));
          } finally {
            setBusy(false);
          }
        }}
      >
        {children ?? <ImageDown size={17} aria-hidden="true" />}
      </Button>
      {error && (
        <StatusNotice as="span" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </>
  );
}

export function SessionLinkCard({
  href,
  title,
  detail
}: {
  href: string;
  title: string;
  detail?: string;
}) {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return (
    <a
      className="sess-media-card sess-media-row sess-source-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
    >
      <span className="sess-media-icon">
        <Link2 size={18} aria-hidden="true" />
      </span>
      <span className="sess-media-info">
        <strong>{title}</strong>
        <small>{[detail, url.host].filter(Boolean).join(' · ')}</small>
      </span>
      <ArrowUpRight size={16} aria-hidden="true" />
    </a>
  );
}

export function useSessionImageUrl(
  src: string,
  id = attachmentLinkId(src),
  skip = false
): ReturnType<typeof useMediaUrl> {
  const transport = useMediaTransport();
  const file = isFileImage(src);
  // A paired Session may never resolve a host file ID against the viewing device.
  const blocked = file && transport;
  const resolved = useMediaUrl(
    blocked || skip ? undefined : file ? src : id,
    file ? fileImages : transport,
    true
  );
  if (skip) return {};
  if (blocked) return { error: copy('附件无法打开') };
  return file || id ? resolved : { url: src };
}

export function InlineAttachmentImage({ src, alt }: { src: string; alt: string }) {
  const { url, error } = useSessionImageUrl(src);
  if (!url)
    return (
      <StatusNotice as="span" tone={error != null ? 'error' : 'info'}>
        {error ?? alt}
      </StatusNotice>
    );
  return <img src={url} alt={alt} loading="lazy" />;
}

export function DeviceImage({ src, caption }: { src: string; caption: string }) {
  const remote = useRemoteSession();
  const available = !remote && hostCapability('deviceActions');
  const [attempt, setAttempt] = useState(0);
  // An assistant message may describe a device resource, but cannot start a native read.
  const { url, error } = useMediaUrl(available ? src : undefined, deviceImages, attempt);
  if (!available)
    return (
      <StatusNotice as="span" tone="warning">
        {caption} · {copy('在手机上预览')}
      </StatusNotice>
    );
  if (url) return <SessionImage src={url} caption={caption} inline />;
  return (
    <>
      <Button
        inline
        type="link"
        disabled={!!attempt && !error}
        onClick={() => setAttempt(attempt + 1)}
      >
        {caption} · {copy(error ? '重试' : attempt ? '正在读取附件…' : '在手机上预览')}
      </Button>
      {error && (
        <StatusNotice as="span" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </>
  );
}

export function SessionImage({
  src,
  caption,
  inline
}: {
  src: string;
  caption: string;
  inline?: boolean;
}) {
  const Frame = inline ? 'span' : 'figure';
  const id = attachmentLinkId(src);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const resolved = useSessionImageUrl(src);
  const url = resolved.url;
  const status =
    resolved.error ?? (failed ? copy('图片无法显示') : !url ? copy('正在读取附件…') : undefined);
  return (
    <Frame className="sess-media-card sess-photo">
      <ConversationContentButton
        kind="file"
        compact
        className="sess-photo-open"
        disabled={!url || failed}
        onClick={() => setOpen(true)}
        aria-label={copy('查看原图') + ' · ' + caption}
      >
        {url && !failed && (
          <img src={url} alt={caption} loading="lazy" onError={() => setFailed(true)} />
        )}
        <span className="sess-media-row">
          <span className="sess-media-info">
            <strong>{caption}</strong>
            {status && <small>{status}</small>}
          </span>
          <Expand size={16} aria-hidden="true" />
        </span>
      </ConversationContentButton>
      {(failed || resolved.error) &&
        (id ? (
          <AttachmentDownload id={id}>{copy('下载图片')}</AttachmentDownload>
        ) : inline || isFileImage(src) ? null : (
          <a href={src} rel="noopener noreferrer" target="_blank">
            {copy('打开原图')}
          </a>
        ))}
      {open && url && (
        <Modal
          open
          overlaySize="wide"
          title={caption}
          footer={
            id ? (
              <>
                <PhotoSave id={id}>{copy('保存到相册')}</PhotoSave>
                <AttachmentDownload id={id}>{copy('下载原图')}</AttachmentDownload>
              </>
            ) : null
          }
          onCancel={() => setOpen(false)}
        >
          <img className="sess-photo-original" src={url} alt={caption} />
        </Modal>
      )}
    </Frame>
  );
}

export function SessionMediaFile({
  media,
  title,
  onOpen
}: {
  media: DeliveryMedia;
  title: string;
  onOpen?: () => void;
}) {
  const { artifactId, mediaType = '', fileName = title, posterId, sizeBytes } = media;
  const transport = useMediaTransport();
  const [request, setRequest] = useState<{
    id: string;
    transport: typeof transport;
    attempt: number;
  }>();
  const requested =
    request?.id === artifactId && request.transport === transport ? request.attempt : 0;
  const [failure, setFailure] = useState('');
  const kind = mediaType.startsWith('audio/')
    ? 'audio'
    : mediaType.startsWith('video/')
      ? 'video'
      : 'file';
  const src = useMediaUrl(kind === 'file' ? undefined : artifactId, transport, requested);
  const poster = useMediaUrl(posterId, transport, requested);
  const loading = Boolean(requested && !src.url && !src.error);
  const format =
    /\.([a-z\d]{1,8})$/i.exec(fileName)?.[1]?.toUpperCase() ?? resourceTypeLabel(mediaType);
  const info = (
    <span className="sess-media-info">
      <strong>{fileName}</strong>
      <small>
        {[format, typeof sizeBytes === 'number' ? formatByteSize(sizeBytes) : undefined]
          .filter(Boolean)
          .join(' · ')}
      </small>
    </span>
  );
  const player = src.url ? (
    <FileMediaPreview
      kind={kind}
      name={fileName}
      url={src.url}
      poster={poster.url}
      autoPlay={Boolean(transport && requested)}
      onFailure={setFailure}
    />
  ) : (
    kind !== 'file' && (
      <div className="sess-media-load" data-kind={kind}>
        <div className="sess-media-request">
          <Button
            type="text"
            aria-label={src.error ? copy('重试') : copy('加载播放')}
            title={src.error ? copy('重试') : copy('加载播放')}
            disabled={loading}
            shape="circle"
            icon={
              loading ? (
                <LoadingLogo size={18} aria-hidden />
              ) : (
                <Play size={kind === 'video' ? 24 : 18} fill="currentColor" aria-hidden />
              )
            }
            onClick={() => setRequest({ id: artifactId, transport, attempt: requested + 1 })}
          />
        </div>
        {loading && (
          <StatusNotice as="span" tone="loading" role="status">
            {copy('正在读取附件…')}
          </StatusNotice>
        )}
      </div>
    )
  );
  return (
    <div className="sess-media-card sess-media-file" data-kind={kind}>
      {kind === 'video' && player}
      <div className="sess-media-row">
        {kind !== 'video' && (
          <span className="sess-media-icon">
            {kind === 'audio' ? (
              <Headphones size={18} />
            ) : (
              <FileTypeIcon name={fileName} mediaType={mediaType} size={24} />
            )}
          </span>
        )}
        {kind === 'file' && onOpen ? (
          <ConversationContentButton
            kind="file"
            compact
            className="sess-file-open"
            aria-label={fileName}
            onClick={onOpen}
          >
            {info}
          </ConversationContentButton>
        ) : (
          info
        )}
        <AttachmentDownload id={artifactId} name={fileName} />
      </div>
      {kind === 'audio' && player}
      {(failure || src.error) && (
        <StatusNotice as="p" tone="error" role="alert">
          {failure || src.error} {copy('可使用下载链接保存原件。')}
        </StatusNotice>
      )}
    </div>
  );
}

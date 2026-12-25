import { fileReadFailure, type FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { useFileBytesPreview } from '@keeco/shared/pluginUI/filePreviews';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PdfContent } from './pdf/PdfContent';
import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { applyEdits, format as formatJson } from 'jsonc-parser';
import { Button, IconButton, StatusNotice } from '@keeco/components/basic';
import {
  FileControls,
  FileModeSwitch,
  type FileViewMode
} from '@keeco/components/advanced/FileControls';
import { saveBlob } from '@keeco/shared/api/agentAttachments';
import { Minus, Plus } from 'lucide-react';
import { ResourceCodeBlock } from './ResourceCodeBlock';
import { ResourceDocument } from './ResourceDocument';
import {
  artifactImageType,
  filePreviewByteLimit,
  filePreviewKind
} from '../../../shared/domain/artifactPayload';
import { HtmlArtifactFrame } from './HtmlArtifactPreview';
import { FileAudioPlayer, FileVideoPlayer } from './FilePlayback';
import './FileVisualPreview.css';

export { filePreviewKind };

export function FileVisualPreview({
  sourceKey,
  name,
  mediaType,
  sizeBytes,
  loadBlob,
  onFailure,
  onRead,
  mode: requestedMode,
  controls = true,
  downloadOriginal = false,
  actions
}: {
  /** Owner-provided identity and revision. A filename is never a resource identity. */
  sourceKey?: string;
  name: string;
  mediaType: string;
  sizeBytes?: number | undefined;
  loadBlob: (signal: AbortSignal) => Promise<Blob>;
  /** `retry` is false when reading the same file again cannot help. */
  onFailure?: (message: string, access?: FileAccessFailure, retry?: boolean) => void;
  onRead?: (() => void) | undefined;
  mode?: FileViewMode;
  controls?: boolean;
  downloadOriginal?: boolean;
  /** Owner actions such as download, shown at the end of the file's own controls. */
  actions?: ReactNode;
}) {
  const mobile = useMobileForm();
  useInterfaceLanguage();
  const kind = filePreviewKind(name, mediaType);
  const BytesPreview = useFileBytesPreview(name, mediaType, kind);
  const identity = useMemo(
    () => ({}),
    [sourceKey, name, mediaType, sizeBytes, loadBlob, BytesPreview]
  );
  const [attempt, setAttempt] = useState(0);
  const [localMode, setLocalMode] = useState<FileViewMode>('preview');
  const mode = requestedMode ?? (mobile ? 'preview' : localMode);
  const failureCallback = useRef(onFailure);
  failureCallback.current = onFailure;
  const [state, setState] = useState<{
    identity: object;
    content?: { url?: string; text?: string; bytes?: Uint8Array };
    error?: string;
    access?: FileAccessFailure | undefined;
    renderFailure?: boolean;
    unsupported?: boolean;
  }>();
  const current = state?.identity === identity ? state : undefined;
  const content = current?.content;
  useEffect(() => {
    if (content) onRead?.();
  }, [content, onRead]);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setState(undefined);
    setLocalMode('preview');
    const refuse = (message: string) => {
      if (controller.signal.aborted) return;
      setState({ identity, error: message, renderFailure: true, unsupported: true });
      failureCallback.current?.(message, undefined, false);
    };
    const textual = ['html', 'markdown', 'text', 'table', 'svg'].includes(kind);
    const max = filePreviewByteLimit(kind);
    if (!BytesPreview && !textual && !['image', 'pdf', 'audio', 'video'].includes(kind)) {
      refuse(interfaceCopy('此文件格式目前无法渲染。'));
      return;
    }
    if (typeof sizeBytes === 'number' && sizeBytes > max) {
      refuse(interfaceCopy('文件超过当前预览大小限制，无法渲染。'));
      return;
    }
    void loadBlob(controller.signal)
      .then(async (blob) => {
        if (controller.signal.aborted) return;
        if (blob.size > max) return refuse(interfaceCopy('文件超过当前预览大小限制，无法渲染。'));
        if (textual && !BytesPreview) {
          const text = await blob.text();
          if (!controller.signal.aborted) {
            if (kind === 'svg')
              url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
            setState({ identity, content: { text, url } });
          }
        } else if (kind === 'pdf' || BytesPreview) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (!controller.signal.aborted) setState({ identity, content: { bytes } });
        } else {
          const type =
            kind === 'image' || kind === 'svg' ? artifactImageType(name, mediaType) : mediaType;
          url = URL.createObjectURL(new Blob([blob], { type }));
          setState({ identity, content: { url } });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const { message, access } = fileReadFailure(error);
        setState({ identity, error: message, access });
        failureCallback.current?.(message, access);
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [identity, kind, BytesPreview, name, mediaType, sizeBytes, loadBlob, attempt]);
  const fail = (message: string) => {
    setState({ identity, error: message, renderFailure: true });
    failureCallback.current?.(message);
  };
  if (current?.error)
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={
          mobile && current.renderFailure
            ? interfaceCopy('请在电脑端查看')
            : interfaceCopy('暂时无法预览')
        }
        description={current.error}
        actions={
          !current.access && (
            <>
              {!current.unsupported && (
                <Button onClick={() => setAttempt((value) => value + 1)}>
                  {interfaceCopy('重试文件预览')}
                </Button>
              )}
              {!mobile &&
                current.renderFailure &&
                (actions ??
                  (downloadOriginal && <DownloadOriginal name={name} loadBlob={loadBlob} />))}
            </>
          )
        }
      />
    );
  if (!content)
    return (
      <ContentState layout="fill" loadingSize={40} busy title={interfaceCopy('正在渲染文件…')} />
    );
  if (BytesPreview && content.bytes)
    return (
      <Suspense
        fallback={
          <ContentState
            layout="fill"
            loadingSize={40}
            busy
            title={interfaceCopy('正在读取文件…')}
          />
        }
      >
        <BytesPreview
          name={name}
          mediaType={mediaType}
          bytes={content.bytes}
          actions={mobile ? undefined : actions}
          onFailure={fail}
        />
      </Suspense>
    );
  const switchable = !mobile && controls && ['html', 'markdown', 'svg', 'table'].includes(kind);
  const media = ['image', 'svg', 'pdf', 'audio', 'video'].includes(kind) && mode !== 'source';
  const ownerActions = mobile ? undefined : actions;
  return (
    <section className="file-visual-preview" aria-label={interfaceCopy('文件预览')}>
      {switchable && (
        <div className="file-visual-toolbar">
          <FileModeSwitch mode={mode} onChange={setLocalMode} />
          {ownerActions && <div className="file-visual-toolbar-end">{ownerActions}</div>}
        </div>
      )}
      {mode === 'source' && content.text !== undefined ? (
        <FileTextPreview name={name} kind={kind} text={content.text} mode="source" />
      ) : media ? (
        <FileMediaPreview
          name={name}
          kind={kind}
          url={content.url}
          bytes={content.bytes}
          actions={switchable ? undefined : ownerActions}
          onFailure={fail}
        />
      ) : kind === 'html' ? (
        <HtmlArtifactFrame source={content.text ?? ''} name={name} onFailure={fail} />
      ) : (
        <FileTextPreview name={name} kind={kind} text={content.text ?? ''} />
      )}
      {!switchable && !media && ownerActions && (
        <FileControls align="end" aria-label={interfaceCopy('文件操作')}>
          {ownerActions}
        </FileControls>
      )}
    </section>
  );
}

function DownloadOriginal({
  name,
  loadBlob
}: {
  name: string;
  loadBlob: (signal: AbortSignal) => Promise<Blob>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const download = async () => {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      saveBlob(
        await loadBlob(controller.signal),
        name.split('/').at(-1) || name,
        controller.signal
      );
    } catch (reason) {
      if (!controller.signal.aborted) setError(fileReadFailure(reason).message);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return (
    <>
      <Button disabled={busy} onClick={() => void download()}>
        {interfaceCopy('下载')}
      </Button>
      {error && (
        <StatusNotice as="span" tone="error">
          {error}
        </StatusNotice>
      )}
    </>
  );
}

const ZOOM_STEP = 0.25;

function FileImagePreview({
  name,
  url,
  actions,
  onFailure
}: {
  name: string;
  url?: string;
  actions?: ReactNode;
  onFailure: (message: string) => void;
}) {
  const mobile = useMobileForm();
  const image = useRef<HTMLImageElement>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const scale = mobile ? null : zoom;
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  const step = (direction: 1 | -1) => {
    // Leaving the fitted view continues from the size on screen.
    const shown = scale ?? ((image.current?.width || 0) / (dimensions?.width || 1) || 1);
    const steps = shown / ZOOM_STEP;
    const next = direction > 0 ? Math.floor(steps + 0.01) + 1 : Math.ceil(steps - 0.01) - 1;
    setZoom(Math.min(4, Math.max(ZOOM_STEP, next * ZOOM_STEP)));
  };
  return (
    <div className="file-image-preview">
      <div className="file-visual-canvas" data-fit={scale === null}>
        <img
          ref={image}
          src={url}
          alt={name}
          style={
            scale !== null && dimensions
              ? { width: dimensions.width * scale, height: dimensions.height * scale }
              : undefined
          }
          onLoad={(event) =>
            setDimensions({
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight
            })
          }
          onError={() => onFailure(interfaceCopy('图像无法渲染，文件可能损坏或格式不受支持。'))}
        />
      </div>
      {!mobile && (
        <FileControls aria-label={interfaceCopy('图片缩放')}>
          <IconButton
            label={interfaceCopy('缩小')}
            icon={<Minus size={16} />}
            disabled={scale !== null && scale <= ZOOM_STEP}
            onClick={() => step(-1)}
          />
          <Button
            type="text"
            title={
              scale === null
                ? [
                    interfaceCopy('原始大小'),
                    dimensions && `${dimensions.width} × ${dimensions.height}`
                  ]
                    .filter(Boolean)
                    .join(' ')
                : interfaceCopy('适应窗口')
            }
            onClick={() => setZoom(scale === null ? 1 : null)}
          >
            {scale === null ? interfaceCopy('适应窗口') : `${Math.round(scale * 100)}%`}
          </Button>
          <IconButton
            label={interfaceCopy('放大')}
            icon={<Plus size={16} />}
            disabled={scale !== null && scale >= 4}
            onClick={() => step(1)}
          />
          {actions}
        </FileControls>
      )}
    </div>
  );
}

export function FileMediaPreview({
  name,
  kind,
  url,
  poster,
  autoPlay,
  bytes,
  actions,
  onFailure = () => {}
}: {
  name: string;
  kind: string;
  url?: string;
  poster?: string | undefined;
  autoPlay?: boolean | undefined;
  bytes?: Uint8Array;
  actions?: ReactNode;
  onFailure?: (message: string) => void;
}) {
  useInterfaceLanguage();
  if (kind === 'image' || kind === 'svg')
    return (
      <FileImagePreview key={url} name={name} url={url} actions={actions} onFailure={onFailure} />
    );
  if (kind === 'pdf')
    return (
      <PdfContent name={name} url={url} bytes={bytes} actions={actions} onFailure={onFailure} />
    );
  if (kind !== 'audio' && kind !== 'video') return null;
  return (
    <>
      {kind === 'audio' ? (
        <FileAudioPlayer
          key={url}
          name={name}
          url={url}
          autoPlay={autoPlay}
          onFailure={onFailure}
        />
      ) : (
        <FileVideoPlayer
          key={url}
          name={name}
          url={url}
          poster={poster}
          autoPlay={autoPlay}
          onFailure={onFailure}
        />
      )}
      {actions && <FileControls aria-label={interfaceCopy('文件操作')}>{actions}</FileControls>}
    </>
  );
}

export function FileTextPreview({
  name,
  kind,
  text,
  mode = 'preview'
}: {
  name: string;
  kind: string;
  text: string;
  mode?: FileViewMode;
}) {
  useInterfaceLanguage();
  let shown = text;
  if (mode !== 'source' && /\.json$/i.test(name) && text.length <= 20_000) {
    const json = text.startsWith('\uFEFF') ? text.slice(1) : text;
    try {
      JSON.parse(json);
      shown = applyEdits(json, formatJson(json, undefined, { tabSize: 2, insertSpaces: true }));
    } catch {
      /* Preserve invalid source verbatim. */
    }
  }
  const extension = name.split('.').at(-1)?.toLowerCase() ?? '';
  const code = kind === 'text' && /^(xml|json|css|js|ts|py|ya?ml|sh|bash)$/.test(extension);
  if (mode === 'source' || kind === 'svg' || code) {
    return (
      <div
        className="resource-document file-source-preview"
        role="region"
        aria-label={name + interfaceCopy(' 源码')}
      >
        <ResourceCodeBlock
          code={shown}
          language={extension === 'svg' || extension === 'xml' ? 'markup' : extension}
        />
      </div>
    );
  }
  if (kind === 'html') return <HtmlArtifactFrame source={text} name={name} />;
  if (['markdown', 'text'].includes(kind) && !text?.trim())
    return (
      <StatusNotice as="p" tone="neutral" className="file-system-empty">
        {interfaceCopy('空白文件')}
      </StatusNotice>
    );
  if (kind === 'markdown')
    return (
      <article className="file-visual-markdown">
        <ResourceDocument markdown={text ?? ''} />
      </article>
    );
  if (kind === 'table') {
    const rows = parseDelimitedText(text ?? '', /\.tsv$/i.test(name) ? '\t' : ',');
    return (
      <div className="file-visual-table">
        {rows.length >= 2000 && <p>{interfaceCopy('仅显示前 2000 行')}</p>}
        <table>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                {row.map((cell, column) =>
                  index === 0 ? <th key={column}>{cell}</th> : <td key={column}>{cell}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return <pre className="file-visual-text">{shown}</pre>;
}

/** CSV quotes and embedded newlines are data, never interpreted as formulas. */
export function parseDelimitedText(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false,
    fieldStart = true;
  const start = text.startsWith('\uFEFF') ? 1 : 0;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted && char === '"') {
      if (text[index + 1] === '"') {
        cell += '"';
        index++;
      } else quoted = false;
    } else if (fieldStart && char === '"') {
      quoted = true;
      fieldStart = false;
    } else if (!quoted && (char === delimiter || char === '\n' || char === '\r')) {
      row.push(cell);
      cell = '';
      fieldStart = true;
      if (char !== delimiter) {
        rows.push(row);
        row = [];
        if (char === '\r' && text[index + 1] === '\n') index++;
      }
    } else {
      cell += char;
      fieldStart = false;
    }
    if (rows.length >= 2000) return rows;
  }
  if (!fieldStart || row.length) rows.push([...row, cell]);
  return rows;
}

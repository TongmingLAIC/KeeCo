import { fileReadFailure, type FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { OfficePreviewContext } from '@keeco/shared/pluginUI/officePreview';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PdfContent } from './pdf/PdfContent';
import { useContext, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { applyEdits, format as formatJson } from 'jsonc-parser';
import { Button, IconButton, StatusNotice } from '@keeco/components/basic';
import { Maximize, Minus, Plus } from 'lucide-react';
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
  controls = true
}: {
  /** Owner-provided identity and revision. A filename is never a resource identity. */
  sourceKey?: string;
  name: string;
  mediaType: string;
  sizeBytes?: number | undefined;
  loadBlob: (signal: AbortSignal) => Promise<Blob>;
  onFailure?: (message: string, access?: FileAccessFailure) => void;
  onRead?: (() => void) | undefined;
  mode?: 'preview' | 'source';
  controls?: boolean;
}) {
  const OfficeBytesPreview = useContext(OfficePreviewContext);
  const mobile = useMobileForm();
  useInterfaceLanguage();
  const kind = filePreviewKind(name, mediaType);
  const officeFormat = /\.(doc|xls|ppt)$/i.test(name)
    ? undefined
    : kind === 'word'
      ? 'docx'
      : kind === 'sheet'
        ? 'xlsx'
        : kind === 'slides'
          ? 'pptx'
          : undefined;
  const identity = useMemo(() => ({}), [sourceKey, name, mediaType, sizeBytes, loadBlob]);
  const [attempt, setAttempt] = useState(0);
  const [localMode, setLocalMode] = useState<'preview' | 'source'>('preview');
  const mode = requestedMode ?? (mobile ? 'preview' : localMode);
  const failureCallback = useRef(onFailure);
  failureCallback.current = onFailure;
  const [state, setState] = useState<{
    identity: object;
    content?: { url?: string; text?: string; bytes?: Uint8Array };
    error?: string;
    access?: FileAccessFailure | undefined;
    renderFailure?: boolean;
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
    const fail = (message: string, renderFailure = false) => {
      if (controller.signal.aborted) return;
      setState({ identity, error: message, renderFailure });
      failureCallback.current?.(message);
    };
    const textual = ['html', 'markdown', 'text', 'table', 'svg'].includes(kind);
    const max = filePreviewByteLimit(kind);
    if (
      kind === 'other' ||
      ((!officeFormat || !OfficeBytesPreview) && ['word', 'sheet', 'slides'].includes(kind))
    ) {
      fail(interfaceCopy('此文件格式目前无法渲染。'), true);
      return;
    }
    if (typeof sizeBytes === 'number' && sizeBytes > max) {
      fail(interfaceCopy('文件超过当前预览大小限制，无法渲染。'), true);
      return;
    }
    void loadBlob(controller.signal)
      .then(async (blob) => {
        if (controller.signal.aborted) return;
        if (blob.size > max)
          return fail(interfaceCopy('文件超过当前预览大小限制，无法渲染。'), true);
        if (textual) {
          const text = await blob.text();
          if (!controller.signal.aborted) {
            if (kind === 'svg')
              url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
            setState({ identity, content: { text, url } });
          }
        } else if (kind === 'pdf' || officeFormat) {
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
  }, [
    identity,
    kind,
    officeFormat,
    OfficeBytesPreview,
    name,
    mediaType,
    sizeBytes,
    loadBlob,
    attempt
  ]);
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
            <Button onClick={() => setAttempt((value) => value + 1)}>
              {interfaceCopy('重试文件预览')}
            </Button>
          )
        }
      />
    );
  if (!content)
    return (
      <ContentState layout="fill" loadingSize={40} busy title={interfaceCopy('正在渲染文件…')} />
    );
  if (OfficeBytesPreview && officeFormat && content.bytes)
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
        <OfficeBytesPreview bytes={content.bytes} format={officeFormat} onFailure={fail} />
      </Suspense>
    );
  const hasSource = ['html', 'markdown', 'svg', 'table'].includes(kind);
  return (
    <section className="file-visual-preview" aria-label={interfaceCopy('文件预览')}>
      {!mobile && controls && hasSource && (
        <div className="file-visual-toolbar" role="group" aria-label={interfaceCopy('预览方式')}>
          <Button
            type="text"
            aria-pressed={mode === 'preview'}
            onClick={() => setLocalMode('preview')}
          >
            {interfaceCopy('预览')}
          </Button>
          <Button
            type="text"
            aria-pressed={mode === 'source'}
            onClick={() => setLocalMode('source')}
          >
            {interfaceCopy('源码')}
          </Button>
        </div>
      )}
      {mode === 'source' && content.text !== undefined ? (
        <FileTextPreview name={name} kind={kind} text={content.text} mode="source" />
      ) : ['image', 'svg', 'pdf', 'audio', 'video'].includes(kind) ? (
        <FileMediaPreview
          name={name}
          kind={kind}
          url={content.url}
          bytes={content.bytes}
          onFailure={fail}
        />
      ) : kind === 'html' ? (
        <HtmlArtifactFrame source={content.text ?? ''} name={name} onFailure={fail} />
      ) : (
        <FileTextPreview name={name} kind={kind} text={content.text ?? ''} />
      )}
    </section>
  );
}

function FileImagePreview({
  name,
  url,
  onFailure
}: {
  name: string;
  url?: string;
  onFailure: (message: string) => void;
}) {
  const mobile = useMobileForm();
  const [zoom, setScale] = useState<number | null>(null);
  const scale = mobile ? null : zoom;
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  return (
    <div className="file-image-preview">
      {!mobile && (
        <div className="file-visual-toolbar" role="group" aria-label={interfaceCopy('图片缩放')}>
          <IconButton
            label={interfaceCopy('缩小')}
            icon={<Minus size={16} />}
            disabled={scale !== null && scale <= 0.25}
            onClick={() => setScale((value) => Math.max(0.25, (value ?? 1) - 0.25))}
          />
          <Button type="text" onClick={() => setScale(1)} aria-label={interfaceCopy('原始大小')}>
            {scale === null ? interfaceCopy('适应窗口') : `${Math.round(scale * 100)}%`}
          </Button>
          <IconButton
            label={interfaceCopy('放大')}
            icon={<Plus size={16} />}
            disabled={scale !== null && scale >= 4}
            onClick={() => setScale((value) => Math.min(4, (value ?? 1) + 0.25))}
          />
          <IconButton
            label={interfaceCopy('适应窗口')}
            icon={<Maximize size={16} />}
            onClick={() => setScale(null)}
          />
          {dimensions && (
            <span className="file-image-dimensions">
              {dimensions.width} × {dimensions.height}
            </span>
          )}
        </div>
      )}
      <div className="file-visual-canvas" data-fit={scale === null}>
        <img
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
  onFailure = () => {}
}: {
  name: string;
  kind: string;
  url?: string;
  poster?: string | undefined;
  autoPlay?: boolean | undefined;
  bytes?: Uint8Array;
  onFailure?: (message: string) => void;
}) {
  useInterfaceLanguage();
  if (kind === 'image' || kind === 'svg')
    return <FileImagePreview key={url} name={name} url={url} onFailure={onFailure} />;
  if (kind === 'pdf')
    return <PdfContent name={name} url={url} bytes={bytes} onFailure={onFailure} />;
  if (kind === 'audio')
    return (
      <FileAudioPlayer key={url} name={name} url={url} autoPlay={autoPlay} onFailure={onFailure} />
    );
  if (kind === 'video')
    return (
      <FileVideoPlayer
        key={url}
        name={name}
        url={url}
        poster={poster}
        autoPlay={autoPlay}
        onFailure={onFailure}
      />
    );
  return null;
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
  mode?: 'preview' | 'source';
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

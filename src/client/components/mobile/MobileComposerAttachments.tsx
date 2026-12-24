import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { FileTypeIcon } from '../advanced/fileExplorer/FileTypeIcon';
import type { AgentInputComposerAttachment } from '../advanced/AgentInputComposer';
import {
  composerAttachmentKind,
  formatAttachmentSize,
  isImageComposerAttachment
} from '../advanced/composerAttachments';
import { MobileComposerDraftTarget } from './MobileHomeComposerContext';
import nextIcon from '../../shared/assets/mobile/chevronRight.svg';

function fileLabel(item: AgentInputComposerAttachment) {
  if (item.mediaType.startsWith('audio/')) return interfaceCopy('音频');
  if (item.mediaType.startsWith('video/')) return interfaceCopy('视频');
  switch (composerAttachmentKind(item.name, item.mediaType)) {
    case 'image':
      return interfaceCopy('图片');
    case 'pdf':
      return 'PDF';
    case 'document':
      return interfaceCopy('文档');
    case 'spreadsheet':
      return interfaceCopy('电子表格');
    case 'presentation':
      return interfaceCopy('演示文稿');
    default:
      return interfaceCopy('文件');
  }
}

export function MobileAttachmentError({
  item,
  message,
  resumeImport,
  onRetry,
  onImportCopy,
  onRemove
}: {
  item?: AgentInputComposerAttachment;
  message: string;
  resumeImport?: boolean;
  onRetry: (() => void) | undefined;
  onImportCopy?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
}) {
  const target = useContext(MobileComposerDraftTarget);
  const error = (
    <div className="mobile-attachment-error" role="alert">
      {item ? (
        <FileTypeIcon size={48} name={item.name} mediaType={item.mediaType} />
      ) : (
        <SpectrumIcon name="file-unknown" size={48} />
      )}
      <strong>{interfaceCopy('添加附件失败')}</strong>
      {item && (
        <span>
          {item.name} · {formatAttachmentSize(item.sizeBytes)}
        </span>
      )}
      <span>{message}</span>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          {interfaceCopy(resumeImport ? '重试' : '重新选择文件')}
        </button>
      )}
      {onImportCopy && (
        <button type="button" onClick={onImportCopy}>
          {interfaceCopy('导入副本')}
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          className="mobile-attachment-remove"
          aria-label={
            item
              ? interfaceCopy('移除附件 {{v0}}', { v0: item.name })
              : interfaceCopy('关闭错误提示')
          }
          onClick={onRemove}
        >
          <X size={18} aria-hidden />
        </button>
      )}
    </div>
  );
  return target && !item ? createPortal(error, target) : error;
}

export function MobileComposerAttachments({
  items,
  onPreview,
  onRemove,
  onReplace
}: {
  items: AgentInputComposerAttachment[];
  onPreview: ((item: AgentInputComposerAttachment) => void) | undefined;
  onRemove: ((id: string) => void) | undefined;
  onReplace: ((id: string) => void) | undefined;
}) {
  const target = useContext(MobileComposerDraftTarget);
  const ready = items.filter((item) => item.state === 'ready');
  function row(item: AgentInputComposerAttachment) {
    const remove = onRemove ? () => onRemove(item.localId) : undefined;
    if (item.state === 'error')
      return (
        <MobileAttachmentError
          key={item.localId}
          item={item}
          message={item.error || interfaceCopy('未能添加 {{v0}}', { v0: item.name })}
          onRetry={onReplace ? () => onReplace(item.localId) : undefined}
          onRemove={remove}
        />
      );
    const preview =
      onPreview &&
      item.state === 'ready' &&
      (item.attachment ||
        (item.previewUrl && isImageComposerAttachment(item.name, item.mediaType)));
    const meta: ReactNode = (
      <>
        <FileTypeIcon size={48} name={item.name} mediaType={item.mediaType} />
        <span>
          <strong>{item.name}</strong>
          <small>
            {item.state === 'uploading' ? interfaceCopy('正在添加附件') : fileLabel(item)} ·{' '}
            {formatAttachmentSize(item.sizeBytes)}
          </small>
        </span>
      </>
    );
    return (
      <div key={item.localId} className="mobile-attachment-row">
        {preview ? (
          <button
            type="button"
            className="mobile-attachment-file"
            aria-label={item.name}
            onClick={() => onPreview(item)}
          >
            {meta}
            <img src={nextIcon} alt="" width={16} height={16} />
          </button>
        ) : (
          <div className="mobile-attachment-file" role="status">
            {meta}
          </div>
        )}
        {remove && (
          <button
            type="button"
            className="mobile-attachment-remove"
            aria-label={interfaceCopy('移除附件 {{v0}}', { v0: item.name })}
            onClick={remove}
          >
            <X size={18} aria-hidden />
          </button>
        )}
      </div>
    );
  }
  const list = (
    <section className="mobile-attachment-list" aria-label={interfaceCopy('本轮附件')}>
      {target && ready.length > 0 && (
        <span role="status">
          {interfaceCopy('已添加 {{count}} 份附件', { count: ready.length })}
        </span>
      )}
      {items.map(row)}
    </section>
  );
  return target ? createPortal(list, target) : list;
}

import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight, Image as ImageIcon } from 'lucide-react';
import { IconButton, Modal } from '@keeco/components/basic';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import {
  attachmentLinkId,
  AttachmentDownload,
  PhotoSave,
  useMediaTransport,
  useMediaUrl
} from './SessionMedia';

export interface GalleryPhoto {
  src: string;
  caption: string;
  id?: string;
  previewUrl?: string;
  sizeBytes?: number;
}

function Photo({ photo, thumbnail = false }: { photo: GalleryPhoto; thumbnail?: boolean }) {
  const transport = useMediaTransport();
  const id = photo.id ?? attachmentLinkId(photo.src);
  const tooLarge = (photo.sizeBytes ?? 0) > (thumbnail ? 4 : 30) * 1024 * 1024;
  const resolved = useMediaUrl(photo.previewUrl || tooLarge ? undefined : id, transport, true);
  const url = photo.previewUrl || (id ? resolved.url : photo.src);
  const [failed, setFailed] = useState('');
  if (tooLarge || resolved.error || !url || failed === url)
    return thumbnail ? (
      <ImageIcon aria-hidden />
    ) : (
      <StatusNotice
        as="p"
        tone={tooLarge ? 'warning' : resolved.error != null ? 'error' : url ? 'warning' : 'loading'}
        role="status"
      >
        {tooLarge
          ? copy('文件超过当前预览大小限制，无法渲染。')
          : (resolved.error ?? (url ? copy('图片无法显示') : copy('正在读取附件…')))}
      </StatusNotice>
    );
  return (
    <img
      src={url}
      alt={thumbnail ? '' : photo.caption}
      loading={thumbnail ? 'lazy' : 'eager'}
      onError={() => setFailed(url)}
    />
  );
}

export function GalleryViewer({
  photos,
  index,
  select,
  close
}: {
  photos: GalleryPhoto[];
  index: number;
  select: (index: number) => void;
  close: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const photo = photos[index];
  if (!photo) return null;
  const move = (direction: number) => {
    const next = Math.max(0, Math.min(index + direction, photos.length - 1));
    if (next === 0 || next === photos.length - 1) frame.current?.focus({ preventScroll: true });
    select(next);
  };
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      move(event.key === 'ArrowRight' ? 1 : -1);
    }
  };
  const id = photo.id ?? attachmentLinkId(photo.src);
  return (
    <Modal
      open
      overlaySize="wide"
      title={photo.caption}
      onCancel={close}
      footer={null}
      afterOpenChange={(open) => {
        if (open) frame.current?.focus({ preventScroll: true });
      }}
    >
      <div ref={frame} className="sess-gallery-view" tabIndex={-1} onKeyDown={keys}>
        <div
          className="sess-gallery-stage"
          onTouchStart={(e) => {
            const point = e.touches[0];
            touch.current =
              e.touches.length === 1 && point ? { x: point.clientX, y: point.clientY } : null;
          }}
          onTouchCancel={() => {
            touch.current = null;
          }}
          onTouchEnd={(e) => {
            const start = touch.current,
              end = e.changedTouches[0];
            touch.current = null;
            if (!start || !end) return;
            const dx = end.clientX - start.x,
              dy = end.clientY - start.y;
            if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1);
          }}
        >
          <Photo key={photo.src} photo={photo} />
        </div>
        <div className="sess-gallery-nav">
          <IconButton
            label={copy('上一张')}
            icon={<ChevronLeft size={18} />}
            disabled={index === 0}
            onClick={() => move(-1)}
          />
          <span aria-live="polite">
            {index + 1} / {photos.length}
          </span>
          <IconButton
            label={copy('下一张')}
            icon={<ChevronRight size={18} />}
            disabled={index === photos.length - 1}
            onClick={() => move(1)}
          />
          {id ? (
            <>
              <PhotoSave key={id} id={id}>
                {copy('保存到相册')}
              </PhotoSave>
              <AttachmentDownload id={id} name={photo.caption}>
                {copy('下载原图')}
              </AttachmentDownload>
            </>
          ) : (
            <a href={photo.src} target="_blank" rel="noopener noreferrer">
              {copy('打开原图')}
            </a>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function SessionImageGallery({ photos }: { photos: GalleryPhoto[] }) {
  const [index, select] = useState<number | null>(null);
  return (
    <div className="sess-gallery-grid" role="group" aria-label={copy('图片组')}>
      {photos.map((photo, i) => (
        <ConversationContentButton
          key={photo.src + i}
          kind="file"
          compact
          className="sess-gallery-tile"
          aria-label={photo.caption}
          onClick={() => select(i)}
        >
          <Photo photo={photo} thumbnail />
          <span>{photo.caption}</span>
        </ConversationContentButton>
      ))}
      {index !== null && (
        <GalleryViewer photos={photos} index={index} select={select} close={() => select(null)} />
      )}
    </div>
  );
}

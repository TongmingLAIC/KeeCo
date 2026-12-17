import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { Button as TextButton, LoadingLogo } from '@keeco/components/basic';
import type { WordImage } from './OfficeWordContent';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';

export type ReadWordImage = (
  target: {
    blockId: string;
    imageId: string;
  },
  signal?: AbortSignal
) => Promise<OfficeDocument>;

export function OfficeWordImage({
  document,
  blockId,
  image,
  read,
  selected,
  onSelect
}: {
  document: Pick<OfficeDocument, 'documentId' | 'version' | 'digest'>;
  blockId: string;
  image: WordImage;
  read?: ReadWordImage;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setSource('');
    setError('');
    if (!image.previewable) return;
    const controller = new AbortController();
    let url = '';
    const target = { blockId, imageId: image.imageId };
    void (
      read
        ? read(target, controller.signal)
        : invokeOffice(
            'render',
            {
              documentId: document.documentId,
              targetVersion: document.version,
              target
            },
            undefined,
            controller.signal
          )
    )
      .then((view) => {
        if (controller.signal.aborted) return;
        if (
          view.documentId !== document.documentId ||
          view.version !== document.version ||
          view.digest !== document.digest
        )
          throw new Error('图片与文档版本不一致，请刷新后重试。');
        const bytes = view.result?.imageBytes,
          type = view.result?.imageMediaType;
        if (!bytes?.length || !type || !['image/png', 'image/jpeg'].includes(type))
          throw new Error('此图片暂不支持预览，原件已保留。');
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
        setSource(url);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('此图片暂时无法预览，原件已保留。');
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [
    document.documentId,
    document.version,
    document.digest,
    blockId,
    image.imageId,
    image.previewable,
    read,
    retry
  ]);
  return (
    <span className="office-word-image-content">
      {source ? (
        <span
          role={onSelect ? 'button' : undefined}
          aria-label={onSelect ? interfaceCopy('编辑图片：{{v0}}', { v0: image.alt }) : undefined}
          aria-pressed={onSelect ? Boolean(selected) : undefined}
          tabIndex={onSelect ? 0 : undefined}
          className={
            onSelect ? `office-word-editable-picture${selected ? ' is-selected' : ''}` : undefined
          }
          onClick={
            onSelect
              ? (event) => {
                  event.stopPropagation();
                  onSelect();
                }
              : undefined
          }
          onKeyDown={
            onSelect
              ? (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect();
                  }
                }
              : undefined
          }
          style={{
            display: 'inline-block',
            maxWidth: '100%',
            lineHeight: 0,
            width: image.widthPt ? `${image.widthPt}pt` : undefined,
            aspectRatio:
              image.widthPt && image.heightPt ? image.widthPt / image.heightPt : undefined
          }}
        >
          <img
            src={source}
            alt={image.alt}
            style={{
              width: '100%',
              height: image.widthPt && image.heightPt ? '100%' : 'auto'
            }}
          />
        </span>
      ) : image.previewable && !error ? (
        <span role="status" aria-busy="true" aria-label={interfaceCopy('正在读取原件图片…')}>
          <LoadingLogo size={20} />
        </span>
      ) : (
        <StatusNotice as="span" tone="error" role="status">
          {!image.previewable
            ? image.reason === 'external'
              ? interfaceCopy('外链图片未加载，原件已保留。')
              : interfaceCopy('此对象暂不支持预览，原件已保留。')
            : error}
          {error ? (
            <TextButton type="text" onClick={() => setRetry((value) => value + 1)}>
              {interfaceCopy('重试图片')}
            </TextButton>
          ) : null}
        </StatusNotice>
      )}
      {image.placement === 'floating' ? (
        <small>{interfaceCopy('浮动图片按正文顺序展示，原件布局保留。')}</small>
      ) : null}
    </span>
  );
}

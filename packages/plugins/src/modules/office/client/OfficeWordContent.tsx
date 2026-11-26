import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { layoutWordScale } from './OfficeWordScale';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import { wordTextStyle } from './OfficeWordStyle';

export type WordImage = NonNullable<DocxBlock['images']>[number];

/** Images occupy their native text offsets; they are not appended to a page
 * after the fact or flattened into editable text. No imported HTML is used.
 */
export function OfficeWordContent({
  block,
  renderImage
}: {
  block: DocxBlock;
  renderImage?: (image: WordImage, index: number) => ReactNode;
}) {
  const text = [...(block.text ?? '')];
  if (!text.length && !block.images?.length) return <>{String.fromCodePoint(160)}</>;
  const cuts = new Set([0, text.length]);
  let offset = 0;
  const runs = (block.runs?.map((run) => run.text).join('') === block.text
    ? block.runs
    : undefined) ?? [{ text: block.text ?? '', format: {} }];
  const styles = runs.map((run) => {
    const start = offset;
    offset += [...run.text].length;
    cuts.add(start);
    cuts.add(offset);
    return { start, end: offset, format: run.format, link: run.link };
  });
  const images = (block.images ?? []).map((image, index) => ({
    image,
    index,
    offset: Math.max(0, Math.min(text.length, image.textOffset))
  }));
  for (const image of images) cuts.add(image.offset);
  const points = [...cuts].sort((a, b) => a - b);
  return (
    <>
      {points.map((point, index) => {
        const end = points[index + 1] ?? point;
        const style = styles.find((run) => run.start <= point && run.end > point);
        return (
          <span key={point}>
            {images
              .filter((image) => image.offset === point)
              .map(({ image, index }) => (
                <span key={index} className="office-word-inline-image">
                  {renderImage?.(image, index) ?? (
                    <StatusNotice as="span" tone="info" role="status">
                      此处包含原件图片，请下载查看。
                    </StatusNotice>
                  )}
                </span>
              ))}
            {end > point ? (
              <WordRun
                className={style?.link ? 'office-word-hyperlink' : undefined}
                title={style?.link}
                format={{ ...(block.textBaseFormat ?? block.format), ...style?.format }}
                text={text.slice(point, end).join('')}
              />
            ) : null}
          </span>
        );
      })}
    </>
  );
}

function WordRun({
  text,
  format,
  ...props
}: {
  text: string;
  format: NonNullable<DocxBlock['format']>;
  className?: string;
  title?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return layoutWordScale(ref.current, text, format.characterScale ?? 100);
  }, [text, JSON.stringify(format)]);
  return (
    <span {...props} ref={ref} style={wordTextStyle(format)}>
      {text}
    </span>
  );
}

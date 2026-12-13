import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { layoutWordScale } from './OfficeWordScale';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import { wordTextStyle } from './OfficeWordStyle';
import { OfficeShapeFigure } from './OfficeShapePreview';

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
  const hasText = (block.text ?? '').length > 0;
  const hasImages = Boolean(block.images?.length);
  const hasObjects = Boolean(block.shapes?.length || block.textBoxes?.length);
  if (!hasText && !hasImages && !hasObjects) return <>{String.fromCodePoint(160)}</>;
  // A shape or text box occupies its own run and carries no body text. A foreign
  // document may inline one in a paragraph that also has text; render both, the
  // object first, so the surrounding text is never dropped.
  return (
    <>
      {block.shapes?.length ? (
        <span className="office-word-shape-content">
          {block.shapes.map((shape, index) => (
            <OfficeShapeFigure
              key={index}
              preset={shape.preset}
              widthPt={shape.widthPt}
              heightPt={shape.heightPt}
            />
          ))}
        </span>
      ) : null}
      {block.textBoxes?.length ? (
        <span className="office-word-shape-content">
          {block.textBoxes.map((box, index) => (
            <span
              key={index}
              className="office-word-text-box"
              role="group"
              aria-label={box.text}
              style={{ width: `${box.widthPt || 144}pt`, height: `${box.heightPt || 108}pt` }}
            >
              {box.text}
            </span>
          ))}
        </span>
      ) : null}
      {hasText || hasImages ? <WordTextFlow block={block} renderImage={renderImage} /> : null}
    </>
  );
}

/** The paragraph's own text and images, split at run and image offsets. */
function WordTextFlow({
  block,
  renderImage
}: {
  block: DocxBlock;
  renderImage?: (image: WordImage, index: number) => ReactNode;
}) {
  const text = [...(block.text ?? '')];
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
  // A phonetic guide's base occupies a body range; resolve which ruby (if any)
  // covers each cut point so the run renders its annotation above the base.
  const rubyAt = (point: number): { rubyText: string; base: number } | undefined => {
    const guide = block.ruby?.find((entry) => entry.start === point && [...entry.text].length > 0);
    return guide ? { rubyText: guide.rubyText, base: point } : undefined;
  };
  const rubyEnds = new Map<number, number>();
  for (const entry of block.ruby ?? []) {
    const start = entry.start;
    rubyEnds.set(start, start + [...entry.text].length);
    cuts.add(start);
    cuts.add(start + [...entry.text].length);
  }
  const images = (block.images ?? []).map((image, index) => ({
    image,
    index,
    offset: Math.max(0, Math.min(text.length, image.textOffset))
  }));
  for (const image of images) cuts.add(image.offset);
  const points = [...cuts].sort((a, b) => a - b);
  return (
    <>
      {block.checkbox ? (
        <span className="office-word-todo-box" aria-hidden>
          {block.checkbox.checked ? '☒' : '☐'}
        </span>
      ) : null}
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
                ruby={rubyEnds.has(point) ? rubyAt(point)?.rubyText : undefined}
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
  ruby,
  ...props
}: {
  text: string;
  format: NonNullable<DocxBlock['format']>;
  ruby?: string;
  className?: string;
  title?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (ref.current) return layoutWordScale(ref.current, text, format.characterScale ?? 100);
  }, [text, JSON.stringify(format)]);
  const style = wordTextStyle(format);
  if (ruby) {
    // Native ruby: the annotation is rendered above the base without changing
    // the base text's body offset.
    return (
      <ruby {...props} className={`office-word-ruby ${props.className ?? ''}`.trim()} style={style}>
        <span ref={ref}>{text}</span>
        <rt>{ruby}</rt>
      </ruby>
    );
  }
  return (
    <span {...props} ref={ref} style={style}>
      {text}
    </span>
  );
}

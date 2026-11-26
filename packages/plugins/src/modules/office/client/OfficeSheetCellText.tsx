import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

/** Reading view for OOXML rotation; the existing input remains the editing
 * surface. Reserve the rotated height and clip to the cell's width. */
export function OfficeSheetCellText({
  text,
  rotation,
  style
}: {
  text: string;
  rotation: number;
  style: CSSProperties;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [height, setHeight] = useState(0);
  const angle = rotation <= 90 ? -rotation : rotation - 90;
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || rotation === 255) return;
    const measure = () => {
      const radians = (angle * Math.PI) / 180;
      const css = getComputedStyle(element);
      setHeight(
        Math.abs(Number.parseFloat(css.width) * Math.sin(radians)) +
          Math.abs(Number.parseFloat(css.height) * Math.cos(radians))
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, rotation, angle, JSON.stringify(style)]);
  if (rotation === 255)
    return (
      <span
        className="office-sheet-vertical-text"
        data-cell-rotation={rotation}
        style={{
          ...style,
          writingMode: 'vertical-rl',
          textOrientation: 'upright',
          whiteSpace: 'pre-wrap',
          display: 'block',
          margin: 'auto',
          padding: '2px'
        }}
      >
        {text}
      </span>
    );
  return (
    <span
      data-cell-rotation={rotation}
      style={{
        display: 'block',
        position: 'relative',
        overflow: 'hidden',
        height: height + 4,
        minHeight: '1.4em'
      }}
    >
      <span
        ref={ref}
        style={{
          ...style,
          position: 'absolute',
          display: 'inline-block',
          whiteSpace: 'pre',
          left: '50%',
          top: '50%',
          transform: `translate(-50%, -50%) rotate(${angle}deg)`
        }}
      >
        {text}
      </span>
    </span>
  );
}

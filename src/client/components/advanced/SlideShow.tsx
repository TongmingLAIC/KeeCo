import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton, CloseButton } from '@keeco/components/basic/Controls';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, MessageSquareText } from 'lucide-react';
import './SlideShow.css';

export interface SlideShowSlide {
  slideId: string;
  notes?: string;
}

export function SlideShow<S extends SlideShowSlide>({
  slides,
  initialIndex,
  renderSlide,
  onClose
}: {
  slides: readonly S[];
  initialIndex: number;
  renderSlide: (slideId: string) => Promise<string>;
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [index, setIndex] = useState(initialIndex);
  const [svg, setSvg] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [notes, setNotes] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const slide = slides[index];
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    root.current?.focus();
    return () => before?.focus();
  }, []);
  // The presentation is a modal dialog and owns the keyboard while open. Keys are
  // handled at document level: focus can legitimately leave the overlay root
  // (a footer button disables itself after advancing and the browser drops
  // focus to <body>), and keys landing outside the portal tree would never
  // reach a React handler on the overlay div itself.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editable = target?.closest?.('input, textarea, select, [contenteditable]');
      if (['ArrowRight', 'ArrowDown', 'PageDown', ' '].includes(event.key)) {
        // Space keeps its native meaning on buttons and links; editable areas
        // keep every navigation key for cursor movement.
        if (editable || (event.key === ' ' && target?.closest?.('button, a'))) return;
        event.preventDefault();
        setIndex((index) => Math.min(slides.length - 1, index + 1));
      } else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key)) {
        if (editable) return;
        event.preventDefault();
        setIndex((index) => Math.max(0, index - 1));
      } else if (event.key === 'Home') {
        if (editable) return;
        event.preventDefault();
        setIndex(0);
      } else if (event.key === 'End') {
        if (editable) return;
        event.preventDefault();
        setIndex(slides.length - 1);
      } else if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      } else if (event.key === 'Tab') {
        const buttons = [
          ...(root.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
        ];
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        event.preventDefault();
        const nextFocus =
          current < 0
            ? event.shiftKey
              ? buttons.length - 1
              : 0
            : (current + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
        buttons[nextFocus]?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [slides.length, onClose]);
  useEffect(() => {
    let active = true;
    setSvg('');
    setError('');
    if (slide)
      void renderSlide(slide.slideId)
        .then((svg) => {
          if (active) setSvg(svg);
        })
        .catch(() => {
          if (active) setError('这一页暂时无法加载。');
        });
    return () => {
      active = false;
    };
  }, [renderSlide, slide?.slideId, retry]);
  const previous = () => setIndex((index) => Math.max(0, index - 1));
  const next = () => setIndex((index) => Math.min(slides.length - 1, index + 1));
  return createPortal(
    <div
      className="keeco-slide-show"
      ref={root}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={interfaceCopy('幻灯片放映')}
    >
      <header>
        <span>
          {index + 1} / {slides.length}
        </span>
        <CloseButton label={interfaceCopy('退出放映')} iconSize={20} onClick={onClose} />
      </header>
      <main>
        {svg ? (
          <img
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
            alt={`放映第 ${index + 1} 页`}
          />
        ) : error ? (
          <StatusNotice as="div" tone="error" role="alert">
            {error}
            <ControlButton htmlType="button" onClick={() => setRetry((value) => value + 1)}>
              {interfaceCopy('重试本页')}
            </ControlButton>
          </StatusNotice>
        ) : (
          <ContentState
            busy
            title={
              <>
                {interfaceCopy('正在加载第 ')}
                {index + 1}
                {interfaceCopy(' 页…')}
              </>
            }
          />
        )}
      </main>
      {notes ? (
        <aside aria-label={interfaceCopy('演讲者备注')}>
          {slide?.notes || interfaceCopy('本页没有演讲者备注。')}
        </aside>
      ) : null}
      <footer>
        <ControlButton
          htmlType="button"
          aria-label={interfaceCopy('上一张幻灯片')}
          disabled={index === 0}
          onClick={previous}
        >
          <ChevronLeft size={20} />
        </ControlButton>
        <span>{interfaceCopy('← → 切换 · Esc 退出')}</span>
        <ControlButton
          htmlType="button"
          aria-label={interfaceCopy('下一张幻灯片')}
          disabled={index === slides.length - 1}
          onClick={next}
        >
          <ChevronRight size={20} />
        </ControlButton>
        <ControlButton
          htmlType="button"
          aria-label={interfaceCopy('显示演讲者备注')}
          aria-pressed={notes}
          onClick={() => setNotes(!notes)}
        >
          <MessageSquareText size={18} />
        </ControlButton>
      </footer>
    </div>,
    document.body
  );
}

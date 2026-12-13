import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button } from '@keeco/components/basic';
import { Modal } from '@keeco/components/basic';
import { useEffect, useRef, useState } from 'react';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import './OfficePptPrintPreview.css';

/**
 * A print-ready reading of every slide. Each slide is rendered to SVG and laid
 * out on its own print page; the browser's print dialog paginates the flow and
 * the surrounding chrome is hidden through the print media query. It never
 * edits the file.
 */
export function OfficePptPrintPreview({
  slides,
  renderSlide,
  onClose
}: {
  slides: readonly OfficeSlide[];
  renderSlide: (slideId: string) => Promise<string>;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const root = useRef<HTMLDivElement>(null);
  const [svgs, setSvgs] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  // PowerPoint's default print job skips slides hidden during a show.
  const visibleSlides = slides.filter((slide) => !slide.hidden);

  useEffect(() => {
    const before = globalThis.document.activeElement as HTMLElement | null;
    root.current?.focus();
    return () => before?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setSvgs({});
    setFailed({});
    void Promise.all(
      visibleSlides.map((slide) =>
        renderSlide(slide.slideId)
          .then((svg) => {
            if (active) setSvgs((current) => ({ ...current, [slide.slideId]: svg }));
          })
          .catch(() => {
            if (active) setFailed((current) => ({ ...current, [slide.slideId]: true }));
          })
      )
    ).finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [slides, renderSlide, retry]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        window.print();
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <Modal
      open
      title={interfaceCopy('打印预览')}
      overlaySize="screen"
      bodyLayout="canvas"
      headerHidden
      footer={null}
      closable={false}
      mask={{ closable: false }}
      onCancel={onClose}
    >
      <div ref={root} className="office-ppt-print" tabIndex={-1}>
        <div className="office-ppt-print-pages">
          {visibleSlides.map((slide, index) => (
            <figure key={slide.slideId} className="office-ppt-print-page">
              {svgs[slide.slideId] ? (
                <img
                  src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgs[slide.slideId]!)}`}
                  alt={interfaceCopy('第 {{v0}} 页', { v0: index + 1 })}
                />
              ) : failed[slide.slideId] ? (
                <StatusNotice as="div" tone="warning" role="alert">
                  {interfaceCopy('第 {{v0}} 页暂时无法加载。', { v0: index + 1 })}
                </StatusNotice>
              ) : (
                <span className="office-ppt-print-loading" role="status">
                  {interfaceCopy('正在渲染第 {{v0}} 页…', { v0: index + 1 })}
                </span>
              )}
              <figcaption>{index + 1}</figcaption>
            </figure>
          ))}
        </div>
        <nav className="office-ppt-print-nav" aria-label={interfaceCopy('打印操作')}>
          <span>{interfaceCopy('共 {{v0}} 页', { v0: visibleSlides.length })}</span>
          <Button type="text" onClick={() => window.print()} disabled={loading}>
            {interfaceCopy('打印')}
          </Button>
          <Button type="text" onClick={() => setRetry((value) => value + 1)} disabled={loading}>
            {interfaceCopy('重新渲染')}
          </Button>
          <Button type="text" onClick={onClose}>
            {interfaceCopy('关闭预览')}
          </Button>
        </nav>
      </div>
    </Modal>
  );
}

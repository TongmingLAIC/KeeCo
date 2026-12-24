import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { IconButton } from '@keeco/components/basic';
import { ListRow } from '@keeco/components/advanced/PageSkeletons';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './TemplatePageViewer.css';

interface PreviewPage {
  order: number;
  caption: string;
  printUrl?: string;
  svg?: string;
}

export function TemplatePageControls({
  index,
  count,
  label,
  onChange
}: {
  index: number;
  count: number;
  label: string;
  onChange: (index: number) => void;
}) {
  return (
    <div className="template-reader-bar">
      <span aria-live="polite">{label}</span>
      <div>
        <IconButton
          label={interfaceCopy('上一页')}
          icon={<ChevronLeft size={16} />}
          disabled={index === 0}
          onClick={() => onChange(index - 1)}
        />
        <IconButton
          label={interfaceCopy('下一页')}
          icon={<ChevronRight size={16} />}
          disabled={index === count - 1}
          onClick={() => onChange(index + 1)}
        />
      </div>
    </div>
  );
}

export function TemplatePageViewer({
  pages,
  onPrintError
}: {
  pages: PreviewPage[];
  onPrintError: () => void;
}) {
  const [order, setOrder] = useState(pages[0]?.order);
  const index = Math.max(
    0,
    pages.findIndex((page) => page.order === order)
  );
  const current = pages[index];
  const rail = useRef<HTMLDivElement>(null);
  const sources = useMemo(
    () =>
      new Map(
        pages.map((page) => [
          page.order,
          page.printUrl ||
            (page.svg
              ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(page.svg)}`
              : undefined)
        ])
      ),
    [pages]
  );
  useEffect(() => {
    const list = rail.current;
    const active = list?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!list || !active) return;
    function reveal() {
      if (!list || !active) return;
      const item = active.getBoundingClientRect();
      const viewport = list.getBoundingClientRect();
      if (item.top < viewport.top) list.scrollTop += item.top - viewport.top;
      else if (item.bottom > viewport.bottom) list.scrollTop += item.bottom - viewport.bottom;
      if (item.left < viewport.left) list.scrollLeft += item.left - viewport.left;
      else if (item.right > viewport.right) list.scrollLeft += item.right - viewport.right;
    }
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [current?.order]);
  if (!current) return null;
  const currentLabel = interfaceCopy('第 {{v0}} 页', { v0: current.order });
  return (
    <section className="template-reader">
      <div className="template-reader-heading">
        <h2>{interfaceCopy('页面预览')}</h2>
        <span>{interfaceCopy('共 {{v0}} 页', { v0: pages.length })}</span>
      </div>
      <div className="template-reader-body">
        <div className="template-reader-stage">
          <div className="template-reader-mat">
            {sources.get(current.order) ? (
              <img
                alt={currentLabel}
                src={sources.get(current.order)}
                onError={current.printUrl ? onPrintError : undefined}
              />
            ) : (
              <span>{interfaceCopy('此模板页暂不可预览')}</span>
            )}
          </div>
          <TemplatePageControls
            index={index}
            count={pages.length}
            label={[currentLabel, current.caption].filter(Boolean).join(' · ')}
            onChange={(next) => setOrder(pages[next]?.order)}
          />
        </div>
        <div
          ref={rail}
          className="template-reader-rail"
          role="group"
          aria-label={interfaceCopy('页面目录')}
        >
          {pages.map((page) => (
            <ListRow
              key={page.order}
              className="template-reader-item"
              role="button"
              aria-pressed={current.order === page.order}
              onOpen={() => setOrder(page.order)}
              aria-label={[interfaceCopy('第 {{v0}} 页', { v0: page.order }), page.caption]
                .filter(Boolean)
                .join(' · ')}
            >
              <span className="template-reader-mini" aria-hidden="true">
                {sources.get(page.order) && (
                  <img loading="lazy" src={sources.get(page.order)} alt="" />
                )}
              </span>
              <span className="template-reader-item-copy">
                <span>{interfaceCopy('第 {{v0}} 页', { v0: page.order })}</span>
                {page.caption && <strong>{page.caption}</strong>}
              </span>
            </ListRow>
          ))}
        </div>
      </div>
    </section>
  );
}

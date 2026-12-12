import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { Button } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { OfficePdfThumbnails } from './OfficePdfThumbnails';
import type { PdfOutlineNode } from '@keeco/shared/api/types/office';
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  PanelLeft,
  Minus,
  Plus
} from 'lucide-react';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 1.2;
const clampZoom = (value: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));

/** Reading controls belong below the page; changing pages never edits the PDF. */
export function OfficePdfReadingBar({
  page,
  count,
  scale,
  zoom,
  pdf,
  outline,
  onZoom,
  onPageChange
}: {
  page: number;
  count: number;
  scale?: number;
  /** Multiplier over the page-fit scale; 1 is fit-to-window. */
  zoom?: number;
  /** The loaded PDF, used to render page thumbnails; omitted while loading. */
  pdf?: PDFDocumentProxy;
  /** Flat, depth-first table of contents; empty when the file has none. */
  outline?: PdfOutlineNode[];
  onZoom?: (zoom: number) => void;
  onPageChange: (page: number) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [address, setAddress] = useState(String(page));
  const [outlineOpen, setOutlineOpen] = useState(false);
  useEffect(() => setAddress(String(page)), [page]);
  // Reveal the current chapter when the outline opens, so a reader deep in a
  // long document lands on their section instead of the top of the list. The
  // popover content mounts in a portal after `outlineOpen` flips, so run it
  // from the nav's ref callback.
  const revealOutline = (list: HTMLElement | null) => {
    list?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest'
    });
  };
  return (
    <footer
      className="office-pdf-reading-bar"
      role="toolbar"
      aria-label={interfaceCopy('PDF 阅读导航')}
    >
      <OfficePdfThumbnails pdf={pdf} count={count} page={page} onPageChange={onPageChange} />
      {outline?.length ? (
        <OfficeToolbarPopover
          open={outlineOpen}
          onOpenChange={setOutlineOpen}
          placement="topLeft"
          trigger={(open) => (
            <Button
              type="text"
              size="small"
              aria-label={interfaceCopy('目录')}
              aria-haspopup="true"
              aria-expanded={open}
              title={interfaceCopy('目录')}
            >
              <PanelLeft size={14} />
            </Button>
          )}
        >
          <nav
            className="office-pdf-outline"
            aria-label={interfaceCopy('PDF 目录')}
            ref={revealOutline}
          >
            <ul>
              {outline.map((entry, index) => (
                <li key={index} style={{ paddingInlineStart: `${entry.level * 14}px` }}>
                  <Button
                    type="text"
                    size="small"
                    block
                    className={entry.page === page ? 'is-current' : undefined}
                    aria-current={entry.page === page ? 'page' : undefined}
                    disabled={entry.page < 1 || entry.page > count}
                    title={entry.title}
                    onClick={() => {
                      if (entry.page >= 1 && entry.page <= count) onPageChange(entry.page);
                      setOutlineOpen(false);
                    }}
                  >
                    <span className="office-pdf-outline-title">{entry.title}</span>
                    {entry.page >= 1 ? (
                      <span className="office-pdf-outline-page">{entry.page}</span>
                    ) : null}
                  </Button>
                </li>
              ))}
            </ul>
          </nav>
        </OfficeToolbarPopover>
      ) : null}
      <div
        className="office-pdf-page-navigation"
        role="group"
        aria-label={interfaceCopy('PDF 翻页')}
      >
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('PDF 第一页')}
          title={interfaceCopy('第一页')}
          disabled={page <= 1}
          onClick={() => onPageChange(1)}
        >
          <ChevronsLeft size={14} />
        </Button>
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('PDF 上一页')}
          title={interfaceCopy('上一页')}
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          <ChevronLeft size={14} />
        </Button>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const text = address.trim();
            const requested = /^\d+$/.test(text) ? Number(text) : NaN;
            if (requested >= 1 && requested <= count) {
              setAddress(String(requested));
              if (requested !== page) onPageChange(requested);
            } else {
              setAddress(String(page));
            }
          }}
        >
          <TextInput
            aria-label={interfaceCopy('PDF 页码')}
            size="small"
            variant="borderless"
            value={address}
            inputMode="numeric"
            onChange={(event) => setAddress(event.target.value)}
            onBlur={() => setAddress(String(page))}
          />
          <span aria-label={interfaceCopy('共 {{v0}} 页', { v0: count })}>/ {count}</span>
        </form>
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('PDF 下一页')}
          title={interfaceCopy('下一页')}
          disabled={page >= count}
          onClick={() => onPageChange(page + 1)}
        >
          <ChevronRight size={14} />
        </Button>
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('PDF 最后一页')}
          title={interfaceCopy('最后一页')}
          disabled={page >= count}
          onClick={() => onPageChange(count)}
        >
          <ChevronsRight size={14} />
        </Button>
      </div>
      <div
        className="office-pdf-reading-zoom"
        role="group"
        aria-label={interfaceCopy('PDF 显示比例')}
      >
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('PDF 缩小')}
          title={interfaceCopy('缩小')}
          disabled={!onZoom || (zoom ?? 1) <= ZOOM_MIN}
          onClick={() => onZoom?.(clampZoom((zoom ?? 1) / ZOOM_STEP))}
        >
          <Minus size={14} />
        </Button>
        <Button
          type="text"
          size="small"
          className="office-pdf-zoom-value"
          aria-label={interfaceCopy('适应页面')}
          title={interfaceCopy('适应页面')}
          disabled={!onZoom}
          onClick={() => {
            if (zoom !== 1) onZoom?.(1);
          }}
        >
          {zoom !== undefined && zoom !== 1
            ? `${Math.round(zoom * 100)}%`
            : scale && Number.isFinite(scale)
              ? `${Math.round(scale * 100)}%`
              : interfaceCopy('适应页面')}
        </Button>
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('PDF 放大')}
          title={interfaceCopy('放大')}
          disabled={!onZoom || (zoom ?? 1) >= ZOOM_MAX}
          onClick={() => onZoom?.(clampZoom((zoom ?? 1) * ZOOM_STEP))}
        >
          <Plus size={14} />
        </Button>
      </div>
    </footer>
  );
}

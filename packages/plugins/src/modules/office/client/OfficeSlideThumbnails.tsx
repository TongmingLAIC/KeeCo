import './OfficeReferenceSettings.css';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Dropdown, type MenuProps, SplitHandle } from '@keeco/components/basic';
import { ArrowDown, ArrowUp, Link2, Presentation, Trash2 } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react';
import { OfficeRibbon } from './OfficeRibbon';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument, type OfficeSlide } from '@keeco/shared/api/types/office';

/** The side filmstrip keeps a user-adjustable width (issue #93). The minimum
 *  fits one thumbnail column, the list padding and a classic scrollbar
 *  without sideways scroll. */
export const FILMSTRIP_WIDTH = { min: 136, max: 360, default: 152 } as const;
export const clampFilmstripWidth = (value: number) =>
  Math.round(Math.max(FILMSTRIP_WIDTH.min, Math.min(FILMSTRIP_WIDTH.max, value)));

/** One cache per opened document version, shared by the stage and filmstrip. */
export function createOfficeSlideRenderer(document?: OfficeDocument) {
  const pages = new Map<string, Promise<string>>();
  return (slideId: string): Promise<string> => {
    if (!document) return Promise.reject(new Error('文档尚未打开'));
    const cached = pages.get(slideId);
    if (cached) return cached;
    const request = invokeOffice('render', { documentId: document.documentId, slideId })
      .then(async (received) => {
        const view =
          received.version < document.version
            ? await invokeOffice('render', { documentId: document.documentId, slideId })
            : received;
        if (view.documentId !== document.documentId || view.version < document.version)
          throw new Error('本页暂未载入，请重试。');
        if (!view.result?.svg) throw new Error('暂时无法显示此页');
        if (view.version > document.version)
          window.dispatchEvent(
            new CustomEvent('office-document-updated', {
              detail: { documentId: document.documentId, version: view.version }
            })
          );
        return view.result.svg;
      })
      .catch((error: unknown) => {
        pages.delete(slideId);
        throw error;
      });
    pages.set(slideId, request);
    return request;
  };
}

export interface SlidePageActions {
  disabled: boolean;
  onReference?: (indexes: number[]) => void;
  onInsertAfter?: (index: number) => void;
  onMoveUp?: (index: number) => void;
  onMoveDown?: (index: number) => void;
  onDelete?: (index: number) => void;
  /** Copy-paste support: duplicate whole slides after a position, in order. */
  onDuplicateSlides?: (sourceSlideIds: string[], afterIndex: number) => void;
  /** Batch delete for the keyboard shortcut; single deletes reuse onDelete. */
  onDeleteSlides?: (indexes: number[]) => void;
}

export function OfficeSlideThumbnails({
  slides,
  selected,
  activeSvg,
  renderSlide,
  onSelect,
  actions,
  hidden = false,
  width = FILMSTRIP_WIDTH.default,
  onWidthChange
}: {
  slides: OfficeSlide[];
  selected: number;
  activeSvg: string;
  renderSlide: (slideId: string) => Promise<string>;
  onSelect: (index: number) => void;
  actions?: SlidePageActions;
  hidden?: boolean;
  width?: number;
  onWidthChange?: (width: number) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const strip = useRef<HTMLElement>(null);
  const [mode, setMode] = useState('幻灯片');
  // Dragging the strip's right edge resizes the side filmstrip.
  const resize = useRef<{ x: number; width: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !onWidthChange) return;
    event.preventDefault();
    resize.current = { x: event.clientX, width };
    setResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resize.current || !onWidthChange) return;
    onWidthChange(clampFilmstripWidth(resize.current.width + event.clientX - resize.current.x));
  };
  const onResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    resize.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!onWidthChange) return;
    const step = event.shiftKey ? 80 : 24;
    const next =
      event.key === 'ArrowRight'
        ? width + step
        : event.key === 'ArrowLeft'
          ? width - step
          : event.key === 'Home'
            ? FILMSTRIP_WIDTH.min
            : event.key === 'End'
              ? FILMSTRIP_WIDTH.max
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    onWidthChange(clampFilmstripWidth(next));
  };
  // Filmstrip-local clipboard of copied slide ids in page order. Kept as a ref:
  // copying must survive re-renders and slide refreshes without reselecting.
  const copiedSlideIds = useRef<string[]>([]);
  const [menu, setMenu] = useState<number>();
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    slides[selected] ? [slides[selected].slideId] : []
  );
  const selectionAnchor = useRef(slides[selected]?.slideId ?? '');
  useEffect(() => {
    const available = new Set(slides.map((slide) => slide.slideId));
    setSelectedIds((current) => {
      const kept = current.filter((id) => available.has(id));
      if (kept.length === current.length) return current;
      return kept.length ? kept : slides[selected] ? [slides[selected].slideId] : [];
    });
  }, [slides, selected]);
  useEffect(() => {
    const activeId = slides[selected]?.slideId;
    selectionAnchor.current = activeId ?? '';
    setSelectedIds((current) =>
      current.length === 1 && current[0] === activeId ? current : activeId ? [activeId] : []
    );
  }, [selected, slides[selected]?.slideId]);
  const selectedIndexes = slides.flatMap((slide, index) =>
    selectedIds.includes(slide.slideId) ? [index] : []
  );
  const choose = (index: number, event?: MouseEvent<HTMLButtonElement>) => {
    const id = slides[index]?.slideId;
    if (!id) return;
    if (event?.shiftKey && selectionAnchor.current) {
      const anchorIndex = slides.findIndex((slide) => slide.slideId === selectionAnchor.current);
      if (anchorIndex >= 0) {
        setSelectedIds(
          slides
            .slice(Math.min(anchorIndex, index), Math.max(anchorIndex, index) + 1)
            .map((slide) => slide.slideId)
        );
        return;
      }
    }
    if (event?.metaKey || event?.ctrlKey) {
      setSelectedIds((current) =>
        current.includes(id) ? current.filter((selectedId) => selectedId !== id) : [...current, id]
      );
      selectionAnchor.current = id;
      return;
    }
    setSelectedIds([id]);
    selectionAnchor.current = id;
    onSelect(index);
  };
  useEffect(() => {
    if (menu === undefined) return;
    const close = () => setMenu(undefined);
    window.addEventListener('click', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
    };
  }, [menu]);
  useEffect(() => {
    const root = strip.current;
    if (!root) return;
    const reveal = () => {
      root
        .querySelector<HTMLButtonElement>('[aria-current="page"]')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(root);
    return () => observer.disconnect();
  }, [selected]);
  const menuFor = (index: number): MenuProps => {
    const clickedId = slides[index]?.slideId;
    const referenceIndexes =
      clickedId && selectedIds.includes(clickedId) ? selectedIndexes : [index];
    return {
      onClick: ({ key, domEvent }) => {
        domEvent.stopPropagation();
        setMenu(undefined);
        if (key === 'reference' && referenceIndexes.length > 0 && referenceIndexes.length <= 16)
          actions?.onReference?.(referenceIndexes);
        if (key === 'insert') actions?.onInsertAfter?.(index);
        if (key === 'up') actions?.onMoveUp?.(index);
        if (key === 'down') actions?.onMoveDown?.(index);
        if (key === 'delete') actions?.onDelete?.(index);
      },
      items: [
        {
          key: 'reference',
          icon: <Link2 size={13} aria-hidden />,
          label:
            referenceIndexes.length > 1
              ? interfaceCopy('引用选中的 {{v0}} 页', { v0: referenceIndexes.length })
              : interfaceCopy('引用本页到对话'),
          disabled: !actions?.onReference || referenceIndexes.length > 16
        },
        { type: 'divider' },
        {
          key: 'insert',
          icon: <Presentation size={13} aria-hidden />,
          label: interfaceCopy('在此页后插入新页')
        },
        {
          key: 'up',
          icon: <ArrowUp size={13} aria-hidden />,
          label: interfaceCopy('上移一页'),
          disabled: index === 0
        },
        {
          key: 'down',
          icon: <ArrowDown size={13} aria-hidden />,
          label: interfaceCopy('下移一页'),
          disabled: index === slides.length - 1
        },
        { type: 'divider' },
        {
          key: 'delete',
          icon: <Trash2 size={13} aria-hidden />,
          label: interfaceCopy('删除本页'),
          danger: true,
          disabled: slides.length <= 1
        }
      ]
    };
  };
  const onStripKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (actions?.disabled || !selectedIndexes.length) return;
      // A deck keeps at least one page: ignore instead of swallowing the key.
      if (selectedIndexes.length >= slides.length) return;
      // Single deletes reuse the right-click action (same dialog and guard);
      // only multi-selection needs the batch path.
      const deleteOne = actions?.onDelete;
      const deleteMany = actions?.onDeleteSlides;
      if (selectedIndexes.length === 1 ? !deleteOne : !deleteMany) return;
      event.preventDefault();
      if (selectedIndexes.length === 1) deleteOne?.(selectedIndexes[0]);
      else deleteMany?.(selectedIndexes);
      return;
    }
    if (!event.ctrlKey && !event.metaKey) return;
    if (event.key !== 'c' && event.key !== 'v') return;
    if (event.key === 'c') {
      const ids = slides
        .filter((slide) => selectedIds.includes(slide.slideId))
        .map((slide) => slide.slideId);
      if (!ids.length) return;
      copiedSlideIds.current = ids;
      event.preventDefault();
      return;
    }
    const duplicateSlides = actions?.onDuplicateSlides;
    if (!duplicateSlides || actions?.disabled) return;
    const available = new Set(slides.map((slide) => slide.slideId));
    const copied = copiedSlideIds.current.filter((id) => available.has(id));
    if (!copied.length) return;
    const anchor = selectedIndexes.length ? selectedIndexes[selectedIndexes.length - 1]! : selected;
    event.preventDefault();
    duplicateSlides(copied, anchor);
  };
  return (
    <nav
      className={`office-slide-filmstrip${mode === '大纲' ? ' is-outline' : ''}`}
      aria-label={interfaceCopy('幻灯片缩略图')}
      hidden={hidden}
      ref={strip}
      onKeyDown={onStripKeyDown}
    >
      <div className="office-slide-navigation office-context-actions office-hover-actions">
        <OfficeRibbon
          tabs={['幻灯片', '大纲']}
          value={mode}
          onChange={setMode}
          label={interfaceCopy('幻灯片导航方式')}
        />
        {actions?.onReference ? (
          <ControlButton
            htmlType="button"
            className="office-slide-reference-action office-reference-page-action"
            disabled={
              actions.disabled || selectedIndexes.length === 0 || selectedIndexes.length > 16
            }
            title={selectedIndexes.length > 16 ? interfaceCopy('一次最多引用 16 页') : undefined}
            onClick={() => actions.onReference?.(selectedIndexes)}
          >
            <Link2 size={13} aria-hidden />
            {interfaceCopy('引用')}
            {selectedIndexes.length > 1
              ? interfaceCopy(' {{v0}} 页', { v0: selectedIndexes.length })
              : interfaceCopy('本页')}
          </ControlButton>
        ) : null}
      </div>
      <ol className="office-slide-thumbnails">
        {slides.map((slide, index) => (
          <li key={slide.slideId}>
            <Dropdown
              trigger={['contextMenu']}
              open={menu === index}
              onOpenChange={(open) => setMenu(open ? index : undefined)}
              disabled={actions?.disabled}
              classNames={{ root: 'office-float-dropdown' }}
              menu={menuFor(index)}
            >
              {/* antd attaches the context-menu trigger to this host element;
                  the thumbnail button itself stays a plain select control. */}
              <span className="office-slide-thumbnail-item">
                <SlideThumbnail
                  slide={slide}
                  outline={mode === '大纲'}
                  index={index}
                  selected={index === selected}
                  selectedForReference={selectedIds.includes(slide.slideId)}
                  activeSvg={index === selected ? activeSvg : ''}
                  strip={strip}
                  renderSlide={renderSlide}
                  onSelect={(event) => choose(index, event)}
                  onNavigate={(key) => {
                    const next =
                      key === 'Home'
                        ? 0
                        : key === 'End'
                          ? slides.length - 1
                          : key === 'ArrowLeft' || key === 'ArrowUp'
                            ? Math.max(0, index - 1)
                            : key === 'ArrowRight' || key === 'ArrowDown'
                              ? Math.min(slides.length - 1, index + 1)
                              : undefined;
                    if (next === undefined) return false;
                    choose(next);
                    const buttons = strip.current?.querySelectorAll<HTMLButtonElement>('ol button');
                    buttons?.[next]?.focus({ preventScroll: true });
                    return true;
                  }}
                />
              </span>
            </Dropdown>
          </li>
        ))}
      </ol>
      {onWidthChange ? (
        <SplitHandle
          edge="right"
          hideWhenCompact={false}
          active={resizing}
          aria-label={interfaceCopy('调整幻灯片缩略图宽度')}
          aria-valuemin={FILMSTRIP_WIDTH.min}
          aria-valuemax={FILMSTRIP_WIDTH.max}
          aria-valuenow={width}
          title={interfaceCopy('拖动调整宽度；双击恢复默认比例')}
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onLostPointerCapture={() => {
            resize.current = null;
            setResizing(false);
          }}
          onDoubleClick={() => onWidthChange(FILMSTRIP_WIDTH.default)}
          onKeyDown={onResizeKeyDown}
        />
      ) : null}
    </nav>
  );
}

function SlideThumbnail({
  slide,
  outline,
  index,
  selected,
  selectedForReference,
  activeSvg,
  strip,
  renderSlide,
  onSelect,
  onNavigate
}: {
  slide: OfficeSlide;
  outline?: boolean;
  index: number;
  selected: boolean;
  selectedForReference: boolean;
  activeSvg: string;
  strip: RefObject<HTMLElement | null>;
  renderSlide: (slideId: string) => Promise<string>;
  onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
  onNavigate: (key: string) => boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const button = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!button.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { root: strip.current, rootMargin: '0px 144px' }
    );
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [strip]);
  useEffect(() => {
    if (!visible && !selected) return;
    let active = true;
    setFailed(false);
    void renderSlide(slide.slideId)
      .then((next) => {
        if (active) setSvg(next);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [visible, selected, slide.slideId, renderSlide]);
  const preview = activeSvg || svg;
  const title = slide.elements.find((element) => element.text)?.text || '幻灯片';
  return (
    <ControlButton
      ref={button}
      htmlType="button"
      className="office-slide-thumbnail"
      aria-label={interfaceCopy('第 {{v0}} 页：{{v1}}', { v0: index + 1, v1: title })}
      aria-current={selected ? 'page' : undefined}
      aria-pressed={selectedForReference}
      tabIndex={selected ? 0 : -1}
      title={interfaceCopy(
        'Shift 连选，Ctrl/Cmd 增减选，Ctrl+C/V 复制粘贴页，Delete 删除，右键操作'
      )}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (onNavigate(event.key)) event.preventDefault();
      }}
    >
      <span className="office-slide-thumbnail-image" hidden={outline}>
        {preview ? (
          <img alt="" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(preview)}`} />
        ) : (
          <span className="office-slide-thumbnail-placeholder" aria-hidden>
            <Presentation size={18} />
            {failed ? <small>{interfaceCopy('暂不可预览')}</small> : null}
          </span>
        )}
      </span>
      {outline ? (
        <span className="office-slide-outline-copy">
          <strong>
            {index + 1}. {title}
          </strong>
          <small>
            {slide.elements
              .filter((item) => item.text && item.text !== title)
              .slice(0, 3)
              .map((item) => item.text)
              .join(' · ')}
          </small>
        </span>
      ) : null}
      <span className="office-slide-thumbnail-number" aria-hidden hidden={outline}>
        {index + 1}
      </span>
    </ControlButton>
  );
}

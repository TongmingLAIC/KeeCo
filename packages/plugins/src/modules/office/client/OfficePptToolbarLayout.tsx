import { ChevronLeft, ChevronRight } from 'lucide-react';
import { EditorTabAction } from '@keeco/components/advanced/EditorTabStrip';
import { useOverflowScroll } from '@keeco/components/advanced/useOverflowScroll';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { OfficeViewActive } from './officeViewState';

const ToolbarWidth = createContext(800);
const CompactToolbar = createContext(false);
export function useOfficePptCompactToolbar() {
  return useContext(CompactToolbar);
}
export function useOfficePptToolbarWidth() {
  return useContext(ToolbarWidth);
}

/** Group expansion follows the editor pane, independently of the application window. */
export function OfficePptToolbarFrame({
  hidden,
  compact = false,
  container,
  children
}: {
  hidden: boolean;
  compact?: boolean;
  /** Supplied by the document host; undefined keeps standalone editors inline. */
  container?: HTMLElement | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const active = useContext(OfficeViewActive);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = (value: number) => {
      if (value > 0) setWidth(Math.round(value));
    };
    update(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [container, active]);
  const toolbar = (
    <ToolbarWidth.Provider value={width}>
      <CompactToolbar.Provider value={compact}>
        <div
          ref={ref}
          className={`office-ppt-toolbar-shell${hidden ? ' is-hidden' : ''}${compact ? ' is-compact' : ''}`}
        >
          {children}
        </div>
      </CompactToolbar.Provider>
    </ToolbarWidth.Provider>
  );
  return !active || container === null
    ? null
    : container
      ? createPortal(toolbar, container)
      : toolbar;
}

export function OfficePptStandaloneInsert({ children }: { children: ReactNode }) {
  return useOfficePptToolbarWidth() >= 680 ? <>{children}</> : null;
}

/** Keep all start commands reachable using the same gestures as the status row. */
export function OfficePptStartToolbar({ children }: { children: ReactNode }) {
  const { ref, edges, nudge } = useOverflowScroll<HTMLDivElement>();
  return (
    <div className="office-ppt-start-scroll">
      {edges.overflow && (
        <EditorTabAction
          htmlType="button"
          className="office-ppt-toolbar-scroll"
          color="primary"
          data-hidden={!edges.start || undefined}
          tabIndex={!edges.start ? -1 : undefined}
          aria-label={interfaceCopy('向左滚动开始工具栏')}
          onClick={() => nudge(-1)}
        >
          <ChevronLeft size={16} aria-hidden />
        </EditorTabAction>
      )}
      <div
        ref={ref}
        className="office-ppt-start-toolbar"
        role="toolbar"
        aria-label={interfaceCopy('幻灯片版式与排布')}
      >
        {children}
      </div>
      {edges.overflow && (
        <EditorTabAction
          htmlType="button"
          className="office-ppt-toolbar-scroll"
          color="primary"
          data-hidden={!edges.end || undefined}
          tabIndex={!edges.end ? -1 : undefined}
          aria-label={interfaceCopy('向右滚动开始工具栏')}
          onClick={() => nudge(1)}
        >
          <ChevronRight size={16} aria-hidden />
        </EditorTabAction>
      )}
    </div>
  );
}

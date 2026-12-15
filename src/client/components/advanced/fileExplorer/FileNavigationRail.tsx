import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { createContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useCompactViewport } from '../../../shared/hooks/useCompactViewport';
import { Drawer, SplitHandle } from '@keeco/components/basic';
import { IconButton } from '@keeco/components/basic/Controls';
import {
  FolderTree,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen
} from 'lucide-react';
import './FileNavigationRail.css';
export const FileNavigationDismiss = createContext<(() => void) | null>(null);

/** Navigation stays beside the editor and remains reachable on compact screens. */
export function FileNavigationRail({
  children,
  defaultCollapsed = false,
  side = 'left'
}: {
  children: ReactNode;
  defaultCollapsed?: boolean;
  side?: 'left' | 'right';
}) {
  useInterfaceLanguage();
  const [width, setWidth] = useState(260);
  const [dragging, setDragging] = useState(false);
  const [open, setOpen] = useState(false);
  const smallScreen = useCompactViewport();
  const rail = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const compact = smallScreen || narrow;
  useLayoutEffect(() => {
    const parent = rail.current?.parentElement;
    if (!parent || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setNarrow(entry.contentRect.width < 700);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const drag = useRef<{ x: number; width: number } | null>(null);
  const clamp = (value: number) => Math.min(460, Math.max(200, value));
  return (
    <>
      <aside
        ref={rail}
        className="file-navigation-rail"
        data-compact={compact}
        data-collapsed={collapsed}
        data-side={side}
        style={{ width: collapsed ? 40 : width }}
        aria-label={interfaceCopy('文件资源管理器')}
      >
        {!compact && (
          <div className="file-navigation-visibility">
            <IconButton
              label={interfaceCopy(collapsed ? '展开文件树' : '收起文件树')}
              icon={
                collapsed ? (
                  side === 'right' ? (
                    <PanelRightOpen size={16} />
                  ) : (
                    <PanelLeftOpen size={16} />
                  )
                ) : side === 'right' ? (
                  <PanelRightClose size={16} />
                ) : (
                  <PanelLeftClose size={16} />
                )
              }
              onClick={() => setCollapsed(!collapsed)}
            />
          </div>
        )}
        {!compact && (
          <div hidden={collapsed} className="file-navigation-contents">
            {children}
          </div>
        )}
        {!collapsed && (
          <SplitHandle
            edge={side === 'right' ? 'left' : 'right'}
            active={dragging}
            aria-label={interfaceCopy('调整文件树宽度')}
            aria-valuenow={width}
            aria-valuemin={200}
            aria-valuemax={460}
            onDoubleClick={() => setWidth(260)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                const grow =
                  side === 'right' ? event.key === 'ArrowLeft' : event.key === 'ArrowRight';
                setWidth((value) => clamp(value + (grow ? 16 : -16)));
              } else if (event.key === 'Home') setWidth(200);
              else if (event.key === 'End') setWidth(460);
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              drag.current = { x: event.clientX, width };
              setDragging(true);
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (drag.current)
                setWidth(
                  clamp(
                    side === 'right'
                      ? drag.current.width + drag.current.x - event.clientX
                      : drag.current.width + event.clientX - drag.current.x
                  )
                );
            }}
            onPointerUp={() => {
              drag.current = null;
              setDragging(false);
            }}
            onPointerCancel={() => {
              drag.current = null;
              setDragging(false);
            }}
            onLostPointerCapture={() => {
              drag.current = null;
              setDragging(false);
            }}
          />
        )}
      </aside>
      <div className="file-navigation-mobile" data-compact={compact} data-side={side}>
        <IconButton
          label={interfaceCopy('浏览文件')}
          icon={<FolderTree size={18} />}
          onClick={() => setOpen(true)}
        />
      </div>
      {compact && (
        <Drawer
          open={open}
          onClose={() => setOpen(false)}
          title={interfaceCopy('文件')}
          overlaySize="compact"
          placement={side === 'right' ? 'right' : 'left'}
        >
          <FileNavigationDismiss.Provider value={() => setOpen(false)}>
            <div className="file-navigation-drawer">{children}</div>
          </FileNavigationDismiss.Provider>
        </Drawer>
      )}
    </>
  );
}

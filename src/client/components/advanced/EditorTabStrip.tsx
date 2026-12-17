import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  forwardRef,
  useImperativeHandle,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode
} from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Dropdown, type ButtonProps, type DropdownProps } from '../basic';
import { Button } from '../basic/Controls';
import { Input } from '../basic';
import { useOverflowScroll } from './useOverflowScroll';
import './EditorTabStrip.css';

export const EditorTabHeader = forwardRef<
  HTMLElement,
  HTMLAttributes<HTMLElement> & { variant?: 'card' | 'pill' }
>(function EditorTabHeader({ className, variant = 'card', ...props }, ref) {
  useInterfaceLanguage();
  return (
    <header
      {...props}
      ref={ref}
      data-variant={variant}
      className={['keeco-editor-tab-header', className].filter(Boolean).join(' ')}
    />
  );
});

export const EditorTabList = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function EditorTabList({ className, ...props }, ref) {
    useInterfaceLanguage();
    const { ref: list, edges, nudge } = useOverflowScroll<HTMLDivElement>();
    useImperativeHandle(ref, () => list.current!, []);
    return (
      <div className="keeco-editor-tab-list-shell">
        {edges.overflow && (
          <EditorTabAction
            htmlType="button"
            className="keeco-editor-tab-scroll"
            data-hidden={!edges.start || undefined}
            tabIndex={!edges.start ? -1 : undefined}
            aria-label={interfaceCopy('向左滚动标签页')}
            onClick={() => nudge(-1)}
          >
            <ChevronLeft size={16} aria-hidden />
          </EditorTabAction>
        )}
        <div
          {...props}
          ref={list}
          role="tablist"
          className={['keeco-editor-tab-list', className].filter(Boolean).join(' ')}
        />
        {edges.overflow && (
          <EditorTabAction
            htmlType="button"
            className="keeco-editor-tab-scroll"
            data-hidden={!edges.end || undefined}
            tabIndex={!edges.end ? -1 : undefined}
            aria-label={interfaceCopy('向右滚动标签页')}
            onClick={() => nudge(1)}
          >
            <ChevronRight size={16} aria-hidden />
          </EditorTabAction>
        )}
      </div>
    );
  }
);

/** Application code supplies selection/close policy; shared UI owns all tab chrome. */
export const EditorTab = forwardRef<
  HTMLDivElement,
  Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
    title: string;
    description?: string;
    icon?: ReactNode;
    selected: boolean;
    dirty?: boolean;
    tabProps: Omit<ButtonProps, 'children' | 'className' | 'style' | 'styles' | 'role'>;
    onClose?: () => void;
    onRename?: (title: string) => Promise<void>;
  }
>(function EditorTab(
  {
    title,
    description,
    icon,
    selected,
    dirty,
    tabProps,
    onClose,
    onRename,
    onMouseDown,
    onAuxClick,
    className,
    ...props
  },
  ref
) {
  useInterfaceLanguage();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(title);
  const [renameError, setRenameError] = useState('');
  const saving = useRef(false);
  const finishRename = async () => {
    if (saving.current) return;
    const next = name.trim();
    if (!next || next === title) {
      setEditing(false);
      return;
    }
    saving.current = true;
    try {
      await onRename?.(next);
      setEditing(false);
      setRenameError('');
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : interfaceCopy('重命名失败。'));
    } finally {
      saving.current = false;
    }
  };
  return (
    <div
      {...props}
      ref={ref}
      className={['keeco-editor-tab', className].filter(Boolean).join(' ')}
      data-active={selected}
      data-dirty={dirty || undefined}
      onMouseDown={(event) => {
        onMouseDown?.(event);
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={(event) => {
        onAuxClick?.(event);
        if (event.button !== 1 || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
      }}
    >
      {editing ? (
        <Input
          className="keeco-editor-tab-name"
          aria-label={interfaceCopy('重命名标签页')}
          aria-invalid={Boolean(renameError)}
          title={renameError || undefined}
          value={name}
          maxLength={80}
          autoFocus
          onFocus={(event) => event.target.select()}
          onChange={(event) => setName(event.target.value)}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onBlur={() => void finishRename()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              setEditing(false);
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              void finishRename();
            }
          }}
        />
      ) : (
        <Button
          {...tabProps}
          onDoubleClick={(event) => {
            if (!onRename) {
              tabProps.onDoubleClick?.(event);
              return;
            }
            event.stopPropagation();
            setName(title);
            setRenameError('');
            setEditing(true);
          }}
          className="keeco-editor-tab-select"
          role="tab"
          aria-selected={selected}
          title={
            dirty
              ? interfaceCopy('{{v0}} · 未保存', { v0: description ?? title })
              : (description ?? title)
          }
          aria-label={dirty ? interfaceCopy('{{v0}} · 未保存', { v0: title }) : title}
        >
          {icon}
          <span className="keeco-editor-tab-label">{title}</span>
        </Button>
      )}
      {onClose && (
        <EditorTabAction
          className="keeco-editor-tab-close"
          aria-label={interfaceCopy('关闭标签页：{{v0}}', { v0: title })}
          onClick={onClose}
        >
          {dirty && <span className="keeco-editor-tab-dirty" aria-hidden="true" />}
          <X size={13} />
        </EditorTabAction>
      )}
    </div>
  );
});

export const EditorTabAction = forwardRef<HTMLButtonElement | HTMLAnchorElement, ButtonProps>(
  function EditorTabAction({ className, ...props }, ref) {
    useInterfaceLanguage();
    return (
      <Button
        type="text"
        {...props}
        ref={ref}
        className={['keeco-editor-tab-action', className].filter(Boolean).join(' ')}
      />
    );
  }
);

export function EditorTabMenu(
  props: Omit<DropdownProps, 'classNames' | 'styles' | 'overlayStyle' | 'overlayClassName'>
) {
  useInterfaceLanguage();
  return <Dropdown {...props} classNames={{ root: 'keeco-editor-tab-menu' }} />;
}

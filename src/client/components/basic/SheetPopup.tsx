import {
  cloneElement,
  isValidElement,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode
} from 'react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { BottomSheet } from '../mobile/BottomSheet';

type TriggerProps = {
  className?: string;
  disabled?: boolean;
  label?: unknown;
  title?: unknown;
  children?: ReactNode;
  'aria-label'?: string;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
};

function triggerName(trigger: TriggerProps) {
  return [trigger['aria-label'], trigger.label, trigger.title, trigger.children].find(
    (value): value is string => typeof value === 'string' && value.trim() !== ''
  );
}

/**
 * The mobile form of an anchored popup: its trigger opens the same content in a
 * bottom sheet, and closing returns focus to the trigger.
 */
export function SheetPopup({
  children,
  content,
  title,
  haspopup,
  open,
  onOpenChange,
  disabled,
  trigger,
  className,
  destroyOnHidden = true
}: {
  children: ReactNode;
  content: (close: () => void) => ReactNode;
  title?: string | undefined;
  haspopup: 'menu' | 'dialog';
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean, source: 'trigger' | 'menu') => void) | undefined;
  disabled?: boolean | undefined;
  trigger: readonly string[];
  className?: string;
  destroyOnHidden?: boolean | undefined;
}) {
  useInterfaceLanguage();
  const [uncontrolled, setUncontrolled] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const shown = !disabled && (open ?? uncontrolled);
  const change = (next: boolean, source: 'trigger' | 'menu') => {
    setUncontrolled(next);
    onOpenChange?.(next, source);
    if (!next) anchor.current?.focus({ preventScroll: true });
  };
  if (!isValidElement(children)) return children;
  const child = children as ReactElement<TriggerProps>;
  const openFrom = (event: MouseEvent<HTMLElement>) => {
    anchor.current = event.currentTarget;
    if (!disabled && !child.props.disabled) change(!shown, 'trigger');
  };
  return (
    <>
      {cloneElement(child, {
        ...{ 'aria-haspopup': haspopup, 'aria-expanded': shown },
        ...(trigger.some((kind) => kind === 'click' || kind === 'hover' || kind === 'focus') && {
          onClick: (event: MouseEvent<HTMLElement>) => {
            child.props.onClick?.(event);
            openFrom(event);
          }
        }),
        ...(trigger.includes('contextMenu') && {
          onContextMenu: (event: MouseEvent<HTMLElement>) => {
            child.props.onContextMenu?.(event);
            event.preventDefault();
            openFrom(event);
          }
        })
      })}
      <BottomSheet
        open={shown}
        onClose={() => change(false, 'trigger')}
        title={title ?? triggerName(child.props) ?? interfaceCopy('更多操作')}
        className={className}
        destroyOnHidden={destroyOnHidden}
      >
        {content(() => change(false, 'menu'))}
      </BottomSheet>
    </>
  );
}

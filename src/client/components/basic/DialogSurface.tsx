import {
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef
} from 'react';

type DialogSurfaceProps = Omit<HTMLAttributes<HTMLDivElement>, 'role' | 'aria-modal'> & {
  'aria-modal': boolean;
  'aria-label': string;
};

function wrapDialogFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;
  const root = event.currentTarget;
  if (!(event.target instanceof Element) || event.target.closest('[role="dialog"]') !== root)
    return;
  const items = [
    ...root.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, [tabindex], [contenteditable="true"]'
    )
  ].filter(
    (item) =>
      item.tabIndex >= 0 &&
      !item.matches(':disabled') &&
      !item.closest('[hidden], [inert]') &&
      item.checkVisibility?.({ visibilityProperty: true }) !== false
  );
  const first = items[0] ?? root;
  const last = items.at(-1) ?? root;
  if (event.target === root || event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

/** Inline dialogs preserve the host's print tree or canvas coordinates. */
export const DialogSurface = forwardRef<HTMLDivElement, DialogSurfaceProps>(function DialogSurface(
  { 'aria-modal': modal, onKeyDown, ...props },
  ref
) {
  const element = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => element.current!, []);
  useLayoutEffect(() => {
    const root = element.current;
    if (!modal || !root) return;
    const previous = root.ownerDocument.activeElement;
    root.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [modal]);
  return (
    <div
      tabIndex={modal ? -1 : undefined}
      {...props}
      ref={element}
      role="dialog"
      aria-modal={modal}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (modal) wrapDialogFocus(event);
      }}
    />
  );
});

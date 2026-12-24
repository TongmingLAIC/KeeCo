import { forwardRef, useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, TriangleAlert } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { copyTextToClipboard, IconButton, type ButtonProps } from '../basic';
import './MessageActionButton.css';

/** Compact reply actions retain their glyphs, feedback and keyboard focus. */
export const MessageActionButton = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  ButtonProps & { 'aria-label': string }
>(function MessageActionButton({ children, className, ...props }, ref) {
  return (
    <IconButton
      {...props}
      ref={ref}
      label={props['aria-label']}
      size="small"
      className={['keeco-message-action', className].filter(Boolean).join(' ')}
      icon={<span className="keeco-message-action-glyph">{children}</span>}
    />
  );
});

export function MessageCopyButton({
  text,
  label,
  icon = <Copy size={15} aria-hidden />
}: {
  text: string | (() => string);
  label: string;
  icon?: ReactNode;
}) {
  useInterfaceLanguage();
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), state === 'failed' ? 3500 : 1600);
    return () => clearTimeout(timer);
  }, [state]);
  const status = state === 'copied' ? interfaceCopy('已复制') : interfaceCopy('复制失败');
  return (
    <MessageActionButton
      htmlType="button"
      aria-label={state === 'idle' ? label : status}
      data-state={state}
      onClick={async () => {
        try {
          const value = typeof text === 'function' ? text() : text;
          setState((await copyTextToClipboard(value)) ? 'copied' : 'failed');
        } catch {
          setState('failed');
        }
      }}
    >
      {state === 'copied' ? (
        <Check size={15} aria-hidden />
      ) : state === 'failed' ? (
        <TriangleAlert size={15} aria-hidden />
      ) : (
        icon
      )}
      {state !== 'idle' && (
        <span className="keeco-copy-notice" role="status">
          {state === 'failed' ? interfaceCopy('复制失败，请手动选择') : status}
        </span>
      )}
    </MessageActionButton>
  );
}

import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LoadingOutlined } from '@ant-design/icons';
import { Button as AntButton, Input, type ButtonProps } from 'antd';
import { Check, Copy, Save } from 'lucide-react';
import { forwardRef, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { copyTextToClipboard } from './copyText';
import { UnifiedSearchInput } from './UnifiedSearchInput';
import './Controls.css';
import './TabControls.css';
import './optionControls.css';

/** Text by default; `type="primary"` is the single solid action of its view region. */
export const Button = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  ButtonProps & { inline?: boolean }
>(function Button(
  { type, color, variant, inline, className, loading, autoInsertSpace = false, ...props },
  ref
) {
  useInterfaceLanguage();
  const loadingIcon = (
    <span aria-hidden="true">
      {(typeof loading === 'object' && loading.icon) || <LoadingOutlined />}
    </span>
  );
  // A leaving library spinner can retain its accessible text after loading stops.
  // Text actions keep their own stable name; busy state is announced separately.
  return (
    <AntButton
      {...props}
      ref={ref}
      aria-label={
        props['aria-label'] ?? (typeof props.children === 'string' ? props.children : undefined)
      }
      aria-busy={props['aria-busy'] ?? Boolean(loading)}
      loading={
        loading ? { ...(typeof loading === 'object' ? loading : {}), icon: loadingIcon } : false
      }
      className={['keeco-button', inline && 'keeco-button-inline', className]
        .filter(Boolean)
        .join(' ')}
      autoInsertSpace={autoInsertSpace}
      type={type === 'link' ? 'link' : 'text'}
      color={
        color ??
        (type === 'primary'
          ? props.danger
            ? 'danger'
            : 'primary'
          : variant
            ? props.danger
              ? 'danger'
              : 'default'
            : undefined)
      }
      variant={variant ?? (type === 'primary' ? 'solid' : 'text')}
    />
  );
});

/** The main submission for a page, form, dialog or empty state. */
export type PrimaryActionButtonProps = Omit<ButtonProps, 'type' | 'color' | 'variant'>;
export const PrimaryActionButton = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  PrimaryActionButtonProps
>(function PrimaryActionButton(props, ref) {
  useInterfaceLanguage();
  return (
    <Button
      {...props}
      ref={ref}
      type="text"
      color={props.danger ? 'danger' : 'primary'}
      variant="solid"
    />
  );
});

/** Document headings share indentation and keyboard/pointer states with other text actions. */
export function OutlineButton({
  depth = 0,
  ...props
}: Omit<ButtonProps, 'style' | 'styles' | 'className'> & { depth?: number }) {
  useInterfaceLanguage();
  return (
    <Button
      {...props}
      type="text"
      className="keeco-outline-button"
      style={{ '--keeco-outline-depth': Math.max(0, Math.min(6, depth)) } as CSSProperties}
    />
  );
}

export interface IconButtonProps extends Omit<ButtonProps, 'children' | 'icon'> {
  label: string;
  icon: ReactNode;
  /** Retain the same button and keyboard focus while its associated surface is open. */
  active?: boolean;
}
export const IconButton = forwardRef<HTMLButtonElement | HTMLAnchorElement, IconButtonProps>(
  function IconButton({ label, className, active, ...props }, ref) {
    useInterfaceLanguage();
    return (
      <Button
        aria-label={label}
        title={label}
        {...props}
        ref={ref}
        className={['keeco-icon-button', active && 'keeco-icon-button-active', className]
          .filter(Boolean)
          .join(' ')}
      />
    );
  }
);

export interface CopyButtonProps extends Omit<ButtonProps, 'onClick'> {
  value: string;
  onCopied?: () => void;
  onCopyError?: () => void;
}
export function CopyButton({
  value,
  onCopied,
  onCopyError,
  children = interfaceCopy('复制'),
  ...props
}: CopyButtonProps) {
  useInterfaceLanguage();
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const currentValue = useRef(value);
  currentValue.current = value;
  useEffect(() => setCopied(false), [value]);
  return (
    <Button
      {...props}
      icon={copied ? <Check size={16} /> : <Copy size={16} />}
      loading={pending || props.loading}
      disabled={props.disabled || !value.trim()}
      onClick={async () => {
        if (running.current) return;
        running.current = true;
        setPending(true);
        try {
          const success = await copyTextToClipboard(value);
          setCopied(success && currentValue.current === value);
          if (success) onCopied?.();
          else onCopyError?.();
        } catch {
          setCopied(false);
          onCopyError?.();
        } finally {
          running.current = false;
          setPending(false);
        }
      }}
    >
      {copied ? interfaceCopy('已复制') : children}
    </Button>
  );
}

/** Inline saves stay text; a form's only submission passes `variant="solid"`. */
export type SaveButtonProps = Omit<
  ButtonProps,
  'type' | 'color' | 'className' | 'style' | 'styles'
>;
export function SaveButton({
  children = interfaceCopy('保存'),
  variant = 'text',
  ...props
}: SaveButtonProps) {
  useInterfaceLanguage();
  return (
    <Button
      icon={<Save size={16} />}
      {...props}
      type="text"
      color={props.danger ? 'danger' : 'primary'}
      variant={variant}
    >
      {children}
    </Button>
  );
}

export const TextArea = Input.TextArea;
export const SearchInput = UnifiedSearchInput;

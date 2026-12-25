import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { LoadingLogo, loadingMarkSize } from './LoadingLogo';
// eslint-disable-next-line no-restricted-imports -- The shared Button adapts Ant Design here.
import { Button as AntButton, Input, type ButtonProps } from 'antd';
import { Check, Copy, Save, X } from 'lucide-react';
import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import { copyTextToClipboard } from './copyText';
import { UnifiedSearchInput } from './UnifiedSearchInput';
import './Controls.css';
import './TabControls.css';
import './optionControls.css';

export const ButtonDefaultType = createContext<'default' | 'text'>('default');
export const BorderlessButtons = createContext(false);

const buttonVariants = {
  default: 'outlined',
  primary: 'solid',
  dashed: 'dashed',
  link: 'link',
  text: 'text'
} as const;

const lightControlRoles = new Set([
  'tab',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio'
]);

type ButtonHoverStyle = 'highlight' | 'outlined';

export const Button = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  ButtonProps & {
    inline?: boolean;
    hoverStyle?: ButtonHoverStyle;
    mobileAction?: 'primary' | 'secondary' | undefined;
  }
>(function Button(
  {
    type,
    color,
    variant,
    inline,
    hoverStyle,
    mobileAction,
    className,
    loading,
    autoInsertSpace = false,
    ...props
  },
  ref
) {
  useInterfaceLanguage();
  const groupType = useContext(ButtonDefaultType);
  const borderless = useContext(BorderlessButtons);
  const lightweight =
    inline ||
    hoverStyle ||
    (props.icon && props.children == null) ||
    (props.role && lightControlRoles.has(props.role));
  const requestedType =
    type ??
    (mobileAction === 'primary'
      ? 'primary'
      : mobileAction
        ? 'default'
        : props.href !== undefined
          ? 'link'
          : lightweight
            ? 'text'
            : groupType);
  const appearance = variant ?? buttonVariants[requestedType];
  const useText = borderless && (appearance === 'outlined' || appearance === 'dashed');
  const resolvedType = useText ? 'text' : requestedType;
  const resolvedColor =
    color ??
    (variant
      ? props.danger
        ? 'danger'
        : requestedType === 'primary'
          ? 'primary'
          : 'default'
      : undefined);
  const loadingIcon = (
    <span aria-hidden="true">
      {(typeof loading === 'object' && loading.icon) || (
        <LoadingLogo size={loadingMarkSize.inline} tone="inherit" />
      )}
    </span>
  );
  // A leaving library spinner can retain its accessible text after loading stops.
  // Text actions keep their own stable name; busy state is announced separately.
  return (
    <AntButton
      {...props}
      ref={ref}
      data-button-type={resolvedType}
      data-hover-style={borderless && hoverStyle === 'outlined' ? 'highlight' : hoverStyle}
      data-mobile-action={mobileAction}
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
      type={resolvedType}
      color={resolvedColor}
      variant={useText ? 'text' : (variant ?? (color ? appearance : undefined))}
    />
  );
});

/** The main submission for a page, form, dialog or empty state. */
export type PrimaryActionButtonProps = Omit<ButtonProps, 'type' | 'color' | 'variant'> & {
  mobileAction?: 'primary' | undefined;
};
export const PrimaryActionButton = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  PrimaryActionButtonProps
>(function PrimaryActionButton(props, ref) {
  useInterfaceLanguage();
  return <Button {...props} ref={ref} type="primary" />;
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
  hoverStyle?: ButtonHoverStyle;
  /** Retain the same button and keyboard focus while its associated surface is open. */
  active?: boolean;
  surface?: 'soft' | 'paper' | 'canvas' | undefined;
}
export const IconButton = forwardRef<HTMLButtonElement | HTMLAnchorElement, IconButtonProps>(
  function IconButton({ label, className, active, surface, ...props }, ref) {
    useInterfaceLanguage();
    return (
      <Button
        type="text"
        aria-label={label}
        title={label}
        data-surface={surface}
        {...props}
        ref={ref}
        className={['keeco-icon-button', active && 'keeco-icon-button-active', className]
          .filter(Boolean)
          .join(' ')}
      />
    );
  }
);

export function CloseButton({
  label,
  quiet,
  iconSize = 18,
  className,
  ...props
}: Pick<ButtonProps, 'className' | 'onClick' | 'title'> & {
  label: string;
  iconSize?: number;
  quiet?: boolean;
}) {
  const mobile = useMobileForm();
  return (
    <Button
      {...props}
      htmlType="button"
      type={mobile || quiet ? 'text' : undefined}
      aria-label={label}
      className={['keeco-close-button', quiet && 'keeco-close-button-quiet', className]
        .filter(Boolean)
        .join(' ')}
    >
      <X size={mobile ? 20 : iconSize} aria-hidden />
    </Button>
  );
}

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
      type="text"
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

export type SaveButtonProps = Omit<
  ButtonProps,
  'type' | 'color' | 'className' | 'style' | 'styles'
>;
export function SaveButton({
  children = interfaceCopy('保存'),
  variant = 'outlined',
  ...props
}: SaveButtonProps) {
  useInterfaceLanguage();
  return (
    <Button
      icon={<Save size={16} />}
      {...props}
      color={props.danger ? 'danger' : 'primary'}
      variant={variant}
    >
      {children}
    </Button>
  );
}

export const TextArea = Input.TextArea;
export const SearchInput = UnifiedSearchInput;

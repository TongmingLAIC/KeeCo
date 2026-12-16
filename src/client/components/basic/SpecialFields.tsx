import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Checkbox,
  Radio,
  ColorPicker,
  type ButtonProps,
  type CheckboxProps,
  type RadioProps
} from 'antd';
import { Check, Palette, Upload } from 'lucide-react';
import { forwardRef, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Button } from './Controls';
import './SpecialFields.css';

export function ChoiceInput({
  type = 'checkbox',
  presentation = 'plain',
  marker,
  className,
  children,
  ...props
}: Omit<CheckboxProps & RadioProps, 'type'> & {
  type?: 'checkbox' | 'radio';
  presentation?: 'plain' | 'card' | 'compact' | 'completion';
  marker?: string;
}) {
  useInterfaceLanguage();
  const classes = [presentation !== 'plain' && `keeco-choice-input-${presentation}`, className]
    .filter(Boolean)
    .join(' ');
  return type === 'radio' ? (
    <Radio {...props} className={classes}>
      {presentation === 'compact' ? (
        <>
          {marker ? (
            <span className="keeco-choice-marker" aria-hidden>
              {marker}
            </span>
          ) : null}
          <span>{children}</span>
        </>
      ) : (
        children
      )}
    </Radio>
  ) : (
    <Checkbox {...props} className={classes}>
      {children}
    </Checkbox>
  );
}
export interface ColorInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  'aria-label'?: string;
  title?: string;
  children?: ReactNode;
  inline?: boolean;
  placement?: 'bottom' | 'right' | 'rightTop';
}
export function ColorInput({
  value,
  onChange,
  disabled,
  'aria-label': label = interfaceCopy('选择颜色'),
  title,
  children,
  inline,
  placement = 'bottom'
}: ColorInputProps) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  return (
    <ColorPicker
      destroyOnHidden
      open={open && !disabled}
      onOpenChange={setOpen}
      value={value}
      disabled={disabled}
      disabledAlpha
      format="hex"
      placement={placement}
      arrow={false}
      classNames={{ popup: { root: 'keeco-color-picker-popup' } }}
      panelRender={(panel) => (
        <section
          className="keeco-color-picker-panel"
          aria-label={interfaceCopy('{{v0}}调色板', { v0: label })}
          aria-hidden={!open}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          {panel}
        </section>
      )}
      onChange={(color) => onChange(color.toHexString())}
    >
      <Button
        ref={trigger}
        type="text"
        disabled={disabled}
        inline={inline}
        aria-label={label}
        title={title ?? label}
        icon={children ? undefined : <Palette size={16} />}
      >
        {children ?? (
          <span style={{ color: value }} aria-hidden="true">
            ●
          </span>
        )}
      </Button>
    </ColorPicker>
  );
}
export type FilePickerProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'style' | 'className'
> & { showSelection?: boolean; buttonProps?: Pick<ButtonProps, 'type' | 'variant'> };
/** Native file access stays inside the shared control; visible actions use shared buttons. */
export const FilePicker = forwardRef<HTMLInputElement, FilePickerProps>(function FilePicker(
  { hidden, disabled, onChange, showSelection = true, buttonProps, ...props },
  ref
) {
  useInterfaceLanguage();
  const input = useRef<HTMLInputElement | null>(null);
  const [selection, setSelection] = useState('');
  const field = (
    <input
      {...props}
      disabled={disabled}
      type="file"
      hidden
      ref={(element) => {
        input.current = element;
        if (typeof ref === 'function') ref(element);
        else if (ref) ref.current = element;
      }}
      onChange={(event) => {
        setSelection(
          Array.from(event.target.files ?? [])
            .map((file) => file.name)
            .join('、')
        );
        onChange?.(event);
      }}
    />
  );
  if (hidden) return field;
  return (
    <span className="keeco-file-picker">
      {field}
      <Button
        type="default"
        {...buttonProps}
        disabled={disabled}
        aria-label={
          props['aria-label'] ? interfaceCopy('选择{{v0}}', { v0: props['aria-label'] }) : undefined
        }
        icon={<Upload size={16} />}
        onClick={() => input.current?.click()}
      >
        {props['aria-label']
          ? interfaceCopy('选择{{v0}}', { v0: props['aria-label'] })
          : interfaceCopy('选择文件')}
      </Button>
      {showSelection && selection && <span aria-live="polite">{selection}</span>}
    </span>
  );
});

export function ColorSwatch({
  color,
  transparent,
  label,
  active,
  onPick,
  ...interaction
}: {
  color?: string;
  transparent?: boolean;
  label?: string;
  active?: boolean;
  onPick: () => void;
} & Pick<ButtonProps, 'disabled' | 'tabIndex' | 'onMouseDown' | 'title'>) {
  useInterfaceLanguage();
  return (
    <Button
      {...interaction}
      htmlType="button"
      role="option"
      aria-selected={Boolean(active)}
      aria-label={label ?? color}
      title={interaction.title ?? label ?? color}
      className={`keeco-color-swatch${active ? ' is-active' : ''}`}
      style={
        transparent
          ? {
              backgroundImage:
                'linear-gradient(45deg, #d9dde3 25%, transparent 25%, transparent 75%, #d9dde3 75%), linear-gradient(45deg, #d9dde3 25%, transparent 25%, transparent 75%, #d9dde3 75%)',
              backgroundSize: '8px 8px',
              backgroundPosition: '0 0, 4px 4px'
            }
          : { background: color }
      }
      onClick={onPick}
    >
      {active ? <Check size={11} aria-hidden className="keeco-color-check" /> : null}
    </Button>
  );
}

export function ColorSwatchRow({ children }: { children: import('react').ReactNode }) {
  useInterfaceLanguage();
  return <div className="keeco-color-swatch-row">{children}</div>;
}

/** Native range semantics, with appearance owned by the component library. */
export const RangeInput = forwardRef<
  HTMLInputElement,
  Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>
>(function RangeInput({ className, ...props }, ref) {
  return (
    <input
      {...props}
      ref={ref}
      type="range"
      className={['keeco-range-input', className].filter(Boolean).join(' ')}
    />
  );
});

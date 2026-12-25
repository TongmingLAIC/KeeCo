import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
// eslint-disable-next-line no-restricted-imports -- The suffix fits the input line box, which is smaller than a shared action.
import { Button, Input, type InputProps, type InputRef } from 'antd';
import { CircleX, Search } from 'lucide-react';
import { createContext, useContext, type Ref } from 'react';
import './UnifiedSearchInput.css';
import { useEditableInputValue } from './useEditableInputValue';

export interface UnifiedSearchInputProps extends Omit<
  InputProps,
  'onChange' | 'prefix' | 'suffix' | 'value'
> {
  presentation?:
    | 'default'
    | 'navigation'
    | 'prominent'
    | 'embedded'
    | 'picker'
    | 'mobile'
    | 'catalog'
    | 'large'
    | 'console-toolbar'
    | 'resource-filter';
  value?: string;
  onChange?: (value: string) => void;
  onSearch?: (value: string) => void;
  searchLabel?: string;
  showLeadingIcon?: boolean;
  showSearchButton?: boolean;
  reserveTrailingHint?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  ref?: Ref<InputRef>;
}

export const UnifiedSearchInputActionContext = createContext(true);

/** One Ant field owns its border, validation, disabled and focus states. */
export function UnifiedSearchInput({
  presentation = 'default',
  defaultValue = '',
  value = String(defaultValue),
  onChange,
  onSearch,
  className,
  searchLabel = interfaceCopy('搜索'),
  showLeadingIcon = true,
  showSearchButton,
  reserveTrailingHint = false,
  disabled,
  placeholder = interfaceCopy('搜索'),
  allowClear = true,
  inputRef,
  ref,
  onCompositionStart,
  onCompositionEnd,
  onPressEnter,
  ...inputProps
}: UnifiedSearchInputProps) {
  useInterfaceLanguage();
  const actionAllowed = useContext(UnifiedSearchInputActionContext);
  const editable = useEditableInputValue(value, (next) => onChange?.(next));
  const fieldLabel = inputProps['aria-label'] ?? placeholder;
  const hasAction = actionAllowed && Boolean(onSearch) && showSearchButton !== false;
  const search = () => {
    if (!disabled) onSearch?.(editable.value);
  };
  return (
    <Input
      {...inputProps}
      variant={
        presentation === 'mobile'
          ? 'borderless'
          : presentation === 'navigation'
            ? 'filled'
            : inputProps.variant
      }
      ref={(instance) => {
        assignRef(ref, instance);
        assignRef(inputRef, instance?.input ?? null);
      }}
      className={[
        'tm-search-input',
        presentation !== 'default' && 'tm-search-input-' + presentation,
        reserveTrailingHint && 'tm-search-input-reserve-hint',
        className
      ]
        .filter(Boolean)
        .join(' ')}
      disabled={disabled}
      placeholder={placeholder}
      aria-label={fieldLabel}
      allowClear={
        presentation === 'mobile' && allowClear === true
          ? {
              clearIcon: (
                <CircleX
                  role="img"
                  aria-label={`${interfaceCopy('清空')} ${fieldLabel}`}
                  size={17}
                />
              )
            }
          : allowClear
      }
      value={editable.value}
      prefix={
        showLeadingIcon ? (
          <Search
            size={presentation === 'mobile' ? 19 : presentation === 'navigation' ? 16 : 15}
            aria-hidden
          />
        ) : undefined
      }
      suffix={
        hasAction ? (
          <Button
            type="text"
            size="small"
            className="tm-search-input-action"
            aria-label={searchLabel}
            title={searchLabel}
            disabled={disabled}
            icon={<Search size={15} aria-hidden />}
            onClick={search}
          />
        ) : undefined
      }
      onChange={editable.onChange}
      onCompositionStart={(event) => {
        editable.onCompositionStart();
        onCompositionStart?.(event);
      }}
      onCompositionEnd={(event) => {
        editable.onCompositionEnd(event);
        onCompositionEnd?.(event);
      }}
      onPressEnter={(event) => {
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !disabled) {
          onSearch?.(event.currentTarget.value);
          onPressEnter?.(event);
        }
      }}
    />
  );
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

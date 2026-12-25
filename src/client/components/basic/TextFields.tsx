import { Input, type InputProps } from 'antd';
import type { TextAreaProps } from 'antd/es/input';
import { forwardRef, type ForwardedRef } from 'react';
import './TextFields.css';

function assignRef<T>(ref: ForwardedRef<T>, value: T | null) {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}
export interface TextInputProps extends InputProps {
  presentation?: 'onboarding' | 'catalog';
}

/** Standard Ant fields with DOM refs for selection, focus and native form validity. */
export const TextInput = forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  { presentation, className, ...props },
  ref
) {
  return (
    <Input
      {...props}
      className={
        [
          presentation === 'onboarding' && 'keeco-text-input-onboarding',
          presentation === 'catalog' && 'keeco-text-input-catalog',
          className
        ]
          .filter(Boolean)
          .join(' ') || undefined
      }
      ref={(value) => assignRef(ref, value?.input ?? null)}
    />
  );
});
export const MultilineInput = forwardRef<
  HTMLTextAreaElement,
  TextAreaProps & { monospace?: boolean; presentation?: 'catalog' }
>(function MultilineInput({ monospace, presentation, className, ...props }, ref) {
  return (
    <Input.TextArea
      {...props}
      className={[
        'keeco-multiline-input',
        presentation && `keeco-multiline-input-${presentation}`,
        className
      ]
        .filter(Boolean)
        .join(' ')}
      data-monospace={monospace || undefined}
      ref={(value) => assignRef(ref, value?.resizableTextArea?.textArea ?? null)}
    />
  );
});

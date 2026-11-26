import {
  createElement,
  type InputHTMLAttributes,
  type ChangeEventHandler,
  type FocusEventHandler,
  type KeyboardEventHandler
} from 'react';
import './DocumentCellInput.css';

type CellElement = HTMLInputElement | HTMLTextAreaElement;
type DocumentCellInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'onChange' | 'onFocus' | 'onBlur' | 'onKeyDown' | 'onKeyUp'
> & {
  multiline?: boolean;
  rows?: number;
  onChange?: ChangeEventHandler<CellElement>;
  onFocus?: FocusEventHandler<CellElement>;
  onBlur?: FocusEventHandler<CellElement>;
  onKeyDown?: KeyboardEventHandler<CellElement>;
  onKeyUp?: KeyboardEventHandler<CellElement>;
};

/** Plain document-cell text, rather than an application form field. The cell
 * owns borders and selection; callers supply stored document typography and
 * their document model's editing/navigation handlers, as with EditableText. */
export function DocumentCellInput({
  multiline = false,
  className,
  ...props
}: DocumentCellInputProps) {
  return createElement(multiline ? 'textarea' : 'input', {
    ...props,
    className: ['keeco-document-cell-input', className].filter(Boolean).join(' ')
  });
}

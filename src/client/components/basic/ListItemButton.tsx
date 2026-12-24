import { forwardRef, type ButtonHTMLAttributes } from 'react';
import './ListItemButton.css';

/** A multiline list item's primary reading action, separate from row selection and commands. */
export const ListItemButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?:
      | 'card'
      | 'mobile'
      | 'mobile-card'
      | 'detail'
      | 'navigation'
      | 'cell'
      | 'row'
      | 'option'
      | 'media-row';
  }
>(function ListItemButton({ className, variant, type = 'button', ...props }, ref) {
  return (
    <button
      {...props}
      ref={ref}
      type={type}
      data-variant={variant}
      className={['keeco-list-item-button', className].filter(Boolean).join(' ')}
    />
  );
});

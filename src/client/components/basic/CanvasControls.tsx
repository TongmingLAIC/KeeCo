import {
  forwardRef,
  type ButtonHTMLAttributes,
  type SVGProps,
  type TextareaHTMLAttributes
} from 'react';
import './CanvasControls.css';

/** Transparent hit target over a canvas object; selection and dragging remain with the editor. */
export const CanvasSelectionTarget = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'style'>
>(function CanvasSelectionTarget({ className, ...props }, ref) {
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      className={['keeco-canvas-selection', className].filter(Boolean).join(' ')}
    />
  );
});

/** Native composition buffer for an authorized remote surface; it does not send input itself. */
export const KeyboardCapture = forwardRef<
  HTMLTextAreaElement,
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'style'>
>(function KeyboardCapture({ className, ...props }, ref) {
  return (
    <textarea
      {...props}
      ref={ref}
      className={['keeco-keyboard-capture', className].filter(Boolean).join(' ')}
    />
  );
});

/** Interactive SVG group target with keyboard activation owned by the shared library. */
export function SvgSelectionTarget({
  onActivate,
  onClick,
  onKeyDown,
  ...props
}: Omit<SVGProps<SVGGElement>, 'role' | 'tabIndex'> & {
  onActivate: () => void;
}) {
  return (
    <g
      {...props}
      role="button"
      tabIndex={0}
      onClick={(event) => {
        onClick?.(event);
        onActivate();
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onActivate();
      }}
    />
  );
}

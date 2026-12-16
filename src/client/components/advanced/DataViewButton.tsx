import { forwardRef } from 'react';
import { Button, CopyButton, type ButtonProps, type CopyButtonProps } from '../basic';
import './DataViewButton.css';

const types = {
  filter: 'text',
  summary: 'text',
  count: 'text',
  picker: 'default',
  jump: 'link',
  primary: 'primary',
  command: 'default'
} as const;

type DataViewButtonProps = Omit<ButtonProps, 'style' | 'styles' | 'type' | 'variant' | 'color'> & {
  kind: keyof typeof types;
};

export const DataViewButton = forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  DataViewButtonProps
>(function DataViewButton({ kind, className, ...props }, ref) {
  return (
    <Button
      {...props}
      ref={ref}
      type={types[kind]}
      className={['keeco-data-action', 'keeco-data-action-' + kind, className]
        .filter(Boolean)
        .join(' ')}
    />
  );
});

export function DataCopyButton({
  label,
  ...props
}: Pick<CopyButtonProps, 'value' | 'title' | 'onCopied' | 'onCopyError'> & { label: string }) {
  return (
    <CopyButton
      {...props}
      size="small"
      aria-label={label}
      className="keeco-data-copy"
      classNames={{ content: 'keeco-data-copy-label' }}
    >
      {null}
    </CopyButton>
  );
}

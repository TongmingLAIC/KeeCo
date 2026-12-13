import { Space } from 'antd';
import type { CSSProperties, ReactNode } from 'react';
import './FormLayout.css';

export type FormSectionColumns = 1 | 2 | 3;
export type FormActionsAlign = 'start' | 'center' | 'end' | 'space-between';

export interface FormSectionProps {
  /** Omit to render the fields only, with no section header. */
  title?: ReactNode;
  children: ReactNode;
  description?: ReactNode;
  extra?: ReactNode;
  columns?: FormSectionColumns;
  compact?: boolean;
  className?: string;
}

export function FormSection({
  title,
  description,
  extra,
  columns = 2,
  compact,
  className,
  children
}: FormSectionProps) {
  const style = {
    '--tm-form-section-columns': String(columns)
  } as CSSProperties;

  const hasHead = Boolean(title || description || extra);

  return (
    <section
      className={[
        'tm-form-section',
        `tm-form-section-cols-${columns}`,
        compact ? 'tm-form-section-compact' : '',
        className
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
    >
      {hasHead ? (
        <div className="tm-form-section-head">
          <div>
            {title ? <h3 className="tm-form-section-title">{title}</h3> : null}
            {description ? <p>{description}</p> : null}
          </div>
          {extra ? <div className="tm-form-section-extra">{extra}</div> : null}
        </div>
      ) : null}
      <div className="tm-form-grid">{children}</div>
    </section>
  );
}

export function FormFull({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={['tm-form-full', className].filter(Boolean).join(' ')}>{children}</div>;
}

export interface FormActionsProps {
  children: ReactNode;
  align?: FormActionsAlign;
  sticky?: boolean;
  className?: string;
}

export function FormActions({ children, align = 'end', sticky, className }: FormActionsProps) {
  return (
    <div
      className={[
        'tm-form-actions',
        `tm-form-actions-${align}`,
        sticky ? 'tm-form-actions-sticky' : '',
        className
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <Space size={8} wrap>
        {children}
      </Space>
    </div>
  );
}

export function FormHelpText({ children }: { children: ReactNode }) {
  return <p className="tm-form-help-text">{children}</p>;
}

import { useId, type HTMLAttributes, type ReactNode } from 'react';
import './PageSkeletons.css';

export function PageHeader({
  title,
  leading,
  actions,
  children,
  className = ''
}: {
  title: ReactNode;
  /** A control that belongs to the title itself, such as the way back. It sits on the title's left. */
  leading?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`keeco-page-header ${className}`}>
      <div className="keeco-page-header-main">
        {leading ? (
          <div className="keeco-page-header-heading">
            {leading}
            {title && <h1>{title}</h1>}
          </div>
        ) : (
          title && <h1>{title}</h1>
        )}
        {actions && <div className="keeco-page-actions">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

/** A wrapping layout, not an ARIA toolbar: controls retain normal Tab navigation. */
export function ListToolbar({
  children,
  actions,
  divided = false,
  className = ''
}: {
  children: ReactNode;
  actions?: ReactNode;
  divided?: boolean;
  className?: string;
}) {
  return (
    <div className={`keeco-list-toolbar ${className}`} data-divided={divided || undefined}>
      <div className="keeco-list-filters">{children}</div>
      {actions && <div className="keeco-page-actions">{actions}</div>}
    </div>
  );
}

/** Independent row actions must not also open the record. */
export function ListRow({
  onOpen,
  actions,
  children,
  className = '',
  role = 'link',
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, 'onClick' | 'onKeyDown'> & {
  onOpen?: () => void;
  actions?: ReactNode;
}) {
  return (
    <div
      {...props}
      className={`keeco-list-row ${className}`}
      role={onOpen ? role : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || !onOpen) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      {children}
      {actions && (
        <div className="keeco-list-row-actions" onClick={(event) => event.stopPropagation()}>
          {actions}
        </div>
      )}
    </div>
  );
}

/** Saving remains owned by the consumer: immediate controls or a batch FormActions footer. */
export function SettingsSection({
  title,
  children,
  className = ''
}: {
  title?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section
      className={`keeco-settings-section ${className}`}
      aria-labelledby={title ? id : undefined}
    >
      {title && <h2 id={id}>{title}</h2>}
      {children}
    </section>
  );
}

export function SettingsRow({
  label,
  htmlFor,
  description,
  children,
  className = ''
}: {
  label: ReactNode;
  htmlFor?: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`keeco-settings-row ${className}`}>
      <div className="keeco-settings-row-heading">
        <label htmlFor={htmlFor}>{label}</label>
        {description && <div className="keeco-settings-row-description">{description}</div>}
      </div>
      <div className="keeco-settings-row-control">{children}</div>
    </div>
  );
}

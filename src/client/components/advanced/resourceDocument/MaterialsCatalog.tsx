import { ChevronLeft } from 'lucide-react';
import { FileTypeIcon } from '../fileExplorer/FileTypeIcon';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { Button, ContentState, IconButton } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './MaterialsCatalog.css';

/** The shell heading tools slot; pages portal into it and fall back to an inline row without the shell. */
export const HeadingToolsContext = createContext<HTMLElement | null>(null);

export function MaterialsHeadingTools({ children }: { children: ReactNode }) {
  const target = useContext(HeadingToolsContext);
  if (target) return createPortal(children, target);
  return <div className="materials-section-tools">{children}</div>;
}

export function MaterialsSectionHeading({ children }: { children: ReactNode }) {
  return <h2 className="materials-section-heading">{children}</h2>;
}

export function MaterialsSection({ tools, children }: { tools?: ReactNode; children: ReactNode }) {
  return (
    <div className="materials-library">
      {tools && <div className="materials-section-tools">{tools}</div>}
      {children}
    </div>
  );
}

export function MaterialDetailHeader({
  title,
  backLabel,
  backDisabled,
  onBack,
  icon,
  meta,
  actions
}: {
  title: string;
  backLabel?: string;
  backDisabled?: boolean;
  onBack?: (() => void) | undefined;
  icon?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="materials-detail-header">
      {onBack && (
        <IconButton
          label={backLabel ?? interfaceCopy('返回文件列表')}
          icon={<ChevronLeft size={18} />}
          disabled={backDisabled}
          onClick={onBack}
        />
      )}
      {icon ?? <FileTypeIcon name={title} size={24} />}
      <div className="materials-detail-heading">
        <h2 title={typeof meta === 'string' && meta ? `${title} · ${meta}` : title}>{title}</h2>
        {meta && <div className="materials-detail-meta">{meta}</div>}
      </div>
      {actions}
    </header>
  );
}

export type CatalogEntry = {
  id: string;
  name: string;
  icon?: ReactNode;
  meta?: string;
};

export function MaterialsCatalog({
  label,
  items,
  onOpen,
  loading = false,
  error,
  emptyText,
  onRetry,
  footer
}: {
  label: string;
  items: CatalogEntry[];
  onOpen: (item: CatalogEntry) => void;
  loading?: boolean;
  error?: string;
  emptyText: string;
  onRetry?: () => void;
  footer?: ReactNode;
}) {
  return (
    <div className="materials-catalog">
      {error ? (
        <ContentState
          layout="fill"
          tone="error"
          title={error}
          actions={
            onRetry && (
              <Button type="primary" onClick={() => onRetry()}>
                {interfaceCopy('重试')}
              </Button>
            )
          }
        />
      ) : loading && !items.length ? (
        <ContentState layout="fill" busy title={interfaceCopy('正在加载文件…')} />
      ) : !items.length ? (
        <ContentState layout="fill" title={emptyText} />
      ) : (
        <ul className="materials-catalog-list" aria-label={label}>
          {items.map((item) => (
            <li key={item.id}>
              <ListItemButton
                type="button"
                className="materials-catalog-row"
                aria-label={item.name}
                onClick={() => onOpen(item)}
              >
                {item.icon && (
                  <span className="materials-catalog-icon" aria-hidden>
                    {item.icon}
                  </span>
                )}
                <span className="materials-catalog-copy">
                  <span className="materials-catalog-name">{item.name}</span>
                  {item.meta && <span className="materials-catalog-meta">{item.meta}</span>}
                </span>
              </ListItemButton>
            </li>
          ))}
        </ul>
      )}
      {footer && <footer className="materials-catalog-footer">{footer}</footer>}
    </div>
  );
}

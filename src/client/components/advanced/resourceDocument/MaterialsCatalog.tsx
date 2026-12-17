import { ChevronLeft, type LucideIcon } from 'lucide-react';
import { FileTypeIcon } from '../fileExplorer/FileTypeIcon';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { Button, ContentState, IconButton } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMobilePageChrome } from '../../mobile/MobileShell';
import './MaterialsCatalog.css';

/** Inside a materials page the heading tools use its desktop slot, or render inline on mobile. */
export const MaterialsPageContext = createContext<HTMLElement | null | undefined>(undefined);

export function MaterialsHeadingTools({ children }: { children: ReactNode }) {
  const target = useContext(MaterialsPageContext);
  if (target) return createPortal(children, target);
  return <div className="materials-section-tools">{children}</div>;
}

export function MaterialsState({
  icon: Icon,
  title,
  description,
  actions,
  warning = false
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  actions?: ReactNode;
  warning?: boolean;
}) {
  return (
    <ContentState
      className="materials-state"
      layout="fill"
      tone={warning ? 'warning' : 'neutral'}
      icon={<Icon size={30} strokeWidth={1.7} />}
      title={title}
      description={description}
      actions={actions}
    />
  );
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
  const inMaterialsPage = useContext(MaterialsPageContext) !== undefined;
  const label = backLabel ?? interfaceCopy('返回文件列表');
  const { hoisted, chrome } = useMobilePageChrome(
    { title, back: onBack ? { onBack, label } : undefined },
    inMaterialsPage && Boolean(onBack) && !backDisabled
  );
  if (hoisted && !meta && !actions) return chrome;
  return (
    <header className="materials-detail-header">
      {chrome}
      {!hoisted && onBack && (
        <IconButton
          label={label}
          icon={<ChevronLeft size={18} />}
          disabled={backDisabled}
          onClick={onBack}
        />
      )}
      {icon ?? <FileTypeIcon name={title} size={24} />}
      {(!hoisted || meta) && (
        <div className="materials-detail-heading">
          {!hoisted && (
            <h2 title={typeof meta === 'string' && meta ? `${title} · ${meta}` : title}>{title}</h2>
          )}
          {meta && <div className="materials-detail-meta">{meta}</div>}
        </div>
      )}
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

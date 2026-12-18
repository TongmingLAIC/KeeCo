import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import {
  Button,
  IconButton,
  Select,
  UnifiedSearchInput,
  type UnifiedSearchInputProps
} from '@keeco/components/basic';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { ListRestart, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import './TenantListToolbar.css';

export function TenantListToolbar<Value extends string>({
  label,
  value,
  options,
  onChange,
  beforeSearch,
  search,
  onReset,
  moreFilterCount,
  children
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<{ label: string; value: Value }>;
  onChange: (value: Value) => void;
  beforeSearch?: ReactNode;
  search: UnifiedSearchInputProps;
  onReset?: () => void;
  moreFilterCount?: number;
  children?: ReactNode;
}) {
  const compact = useMobileForm();
  const [expanded, setExpanded] = useState(false);
  const filtersId = useId();
  const expandable = !compact && moreFilterCount !== undefined;
  return (
    <>
      <ListToolbar
        className="tenant-list-toolbar keeco-toolbar-options"
        actions={
          <>
            {beforeSearch}
            <UnifiedSearchInput
              {...search}
              presentation="console-toolbar"
              className="tenant-list-search"
            />
          </>
        }
      >
        {compact ? (
          <Select aria-label={label} value={value} options={[...options]} onChange={onChange} />
        ) : (
          <div className="tm-option-pills tenant-list-status" role="group" aria-label={label}>
            {options.map((option) => (
              <Button
                key={option.value}
                type="text"
                aria-pressed={value === option.value}
                onClick={() => onChange(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        )}
        {expandable ? (
          <Button
            type="text"
            aria-expanded={expanded}
            aria-controls={filtersId}
            icon={<SlidersHorizontal size={16} aria-hidden />}
            onClick={() => setExpanded(!expanded)}
          >
            更多筛选{moreFilterCount ? ' (' + moreFilterCount + ')' : ''}
          </Button>
        ) : (
          children
        )}
        {compact ? (
          <Button disabled={!onReset} onClick={onReset}>
            清除筛选
          </Button>
        ) : onReset ? (
          <IconButton label="清除筛选" icon={<ListRestart size={16} />} onClick={onReset} />
        ) : null}
      </ListToolbar>
      {expandable && (
        <div className="tenant-more-filters" id={filtersId} hidden={!expanded}>
          {children}
        </div>
      )}
    </>
  );
}

export function TenantCatalogRefresh({
  fetching,
  onRefresh
}: {
  fetching: boolean;
  onRefresh: () => Promise<unknown>;
}) {
  const [refreshing, setRefreshing] = useState(false);
  return (
    <IconButton
      label="刷新"
      icon={<RefreshCw size={16} />}
      disabled={fetching}
      loading={refreshing}
      onClick={async () => {
        setRefreshing(true);
        try {
          await onRefresh();
        } finally {
          setRefreshing(false);
        }
      }}
    />
  );
}

export function TenantCatalogRows({
  columns,
  children
}: {
  columns: string[];
  children: ReactNode;
}) {
  return (
    <ContentLoadingIsolation>
      <div className="tenant-catalog-columns tenant-catalog-labels" aria-hidden>
        {columns.map((column) => (
          <span key={column}>{column}</span>
        ))}
      </div>
      <div className="tenant-catalog-results">{children}</div>
    </ContentLoadingIsolation>
  );
}

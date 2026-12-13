import { ProCard, ProDescriptions } from '@ant-design/pro-components';
import type { ProCardProps, ProDescriptionsProps } from '@ant-design/pro-components';
import { Grid } from '@keeco/components/basic';
import { Children, Fragment, isValidElement } from 'react';
import type { ReactNode } from 'react';
import type { ApiError } from '@keeco/shared/api';
import { QueryState } from '@keeco/components/basic';
import { PageHeader } from './PageSkeletons';
import { MobileActionBar } from '../mobile/MobileActionBar';
import { useMobilePageChrome } from '../mobile/MobileShell';
import type { MobileBack } from '../mobile/MobileTopBar';
import { useMobileForm } from '../mobile/useMobileForm';
import './DataProDetail.css';

export type DataProDetailProps<T> = {
  isLoading: boolean;
  error: ApiError | null;
  data: T | undefined;
  isEmpty: (data: T) => boolean;
  onRetry?: () => void;
  emptyDescription?: string;
  errorMessage?: ReactNode;
  className?: string;
  stateLayout?: 'section' | 'fill';
  children: (data: T) => ReactNode;
};

/**
 * Query-backed detail workspace: loading / error / empty via QueryState, then a
 * vertical stack of DataProSection cards.
 */
export function DataProDetail<T>({
  isLoading,
  error,
  data,
  isEmpty,
  onRetry,
  emptyDescription,
  errorMessage,
  className,
  stateLayout,
  children
}: DataProDetailProps<T>) {
  return (
    <QueryState
      layout={stateLayout}
      isLoading={isLoading}
      error={error}
      data={data}
      isEmpty={isEmpty}
      onRetry={onRetry}
      emptyDescription={emptyDescription}
      errorMessage={errorMessage}
    >
      {(record) => (
        <div className={['data-pro-detail-stack', className].filter(Boolean).join(' ')}>
          {children(record)}
        </div>
      )}
    </QueryState>
  );
}

export type DataProDetailHeaderProps = {
  title: ReactNode;
  meta?: ReactNode;
  extra?: ReactNode;
  /** A compact "more" control. In the mobile shell it moves to the top bar. */
  more?: ReactNode;
  /** The object's single primary action. On mobile it is fixed in the bottom action area. */
  primaryAction?: ReactNode;
  /** The way back to the list: a leading button on desktop, the top bar's back on mobile. */
  back?: MobileBack | undefined;
  className?: string;
};

export function DataProDetailHeader({
  title,
  meta,
  extra,
  more,
  primaryAction,
  back,
  className
}: DataProDetailHeaderProps) {
  const mobile = useMobileForm();
  const { hoisted, chrome } = useMobilePageChrome({ actions: more, back });
  const docked = primaryAction && (mobile || hoisted);
  const actions =
    extra || (more && !hoisted) || (primaryAction && !docked) ? (
      <>
        {extra}
        {!hoisted && more}
        {!docked && primaryAction}
      </>
    ) : undefined;
  return (
    <>
      {chrome}
      <PageHeader
        className={['data-pro-detail-header', className].filter(Boolean).join(' ')}
        title={title}
        mobileTitle="content"
        back={hoisted ? undefined : back}
        actions={actions}
      >
        {meta && <div className="data-pro-detail-meta">{meta}</div>}
      </PageHeader>
      {docked && <MobileActionBar primary={primaryAction} />}
    </>
  );
}

export type DataProSectionProps = ProCardProps;

/** Detail section with an unboxed heading; explicit header borders remain supported. */
export function DataProSection({
  headerBordered = false,
  className,
  ...rest
}: DataProSectionProps) {
  return (
    <ProCard
      headerBordered={headerBordered}
      className={['data-pro-section', className].filter(Boolean).join(' ')}
      {...rest}
    />
  );
}

type DataProDescriptionColumn = NonNullable<ProDescriptionsProps['columns']>[number];

export type DataProDescriptionsItemProps = Omit<DataProDescriptionColumn, 'render' | 'title'> & {
  label: ReactNode;
  children?: ReactNode;
};

export type DataProDescriptionsProps = ProDescriptionsProps & {
  children?: ReactNode;
};

const DataProDescriptionsItem: (props: DataProDescriptionsItemProps) => ReactNode = () => null;

type DataProDescriptionsComponent = ((props: DataProDescriptionsProps) => ReactNode) & {
  Item: typeof DataProDescriptionsItem;
};

/** Responsive ProDescriptions (2 columns on lg+, 1 below; stacked name and value on mobile). */
export const DataProDescriptions: DataProDescriptionsComponent = Object.assign(
  function DataProDescriptionsInner({
    column,
    columns,
    children,
    size = 'small',
    className,
    ...rest
  }: DataProDescriptionsProps) {
    const screens = Grid.useBreakpoint();
    const mobile = useMobileForm();
    return (
      <ProDescriptions
        column={mobile ? 1 : (column ?? (screens.lg ? 2 : 1))}
        columns={columns ?? descriptionColumnsFromChildren(children)}
        size={size}
        className={['data-pro-descriptions', className].filter(Boolean).join(' ')}
        {...rest}
      />
    );
  },
  { Item: DataProDescriptionsItem }
);

function descriptionColumnsFromChildren(
  children: ReactNode
): DataProDescriptionColumn[] | undefined {
  if (children == null) return undefined;

  const columns = Children.toArray(children).flatMap((child): DataProDescriptionColumn[] => {
    if (!isValidElement(child)) return [];
    if (child.type === Fragment) {
      return (
        descriptionColumnsFromChildren((child.props as { children?: ReactNode }).children) ?? []
      );
    }
    if (child.type !== DataProDescriptionsItem) return [];

    const { label, children: content, ...column } = child.props as DataProDescriptionsItemProps;
    return [
      {
        ...column,
        title: label,
        render: () => content
      }
    ];
  });

  return columns.length > 0 ? columns : undefined;
}

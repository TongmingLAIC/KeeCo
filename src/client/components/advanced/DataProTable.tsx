import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ProTable } from '@ant-design/pro-components';
import type { ProTableProps } from '@ant-design/pro-components';
import { Grid, LoadFailure, Space, Typography } from '@keeco/components/basic';
import type { ReactNode } from 'react';
import { useEffect, useId, useMemo, useState } from 'react';
import { TABLE_PAGINATION_LOCALE, tableShowSizeChanger } from './DataTable';
import { formSubmitter } from './ProControls';
import './DataProTable.css';

const { Text } = Typography;

const DEFAULT_SEARCH_SPAN = { xs: 24, sm: 12, md: 12, lg: 8, xl: 6, xxl: 6 } as const;

// ProTable's public generic is constrained to Record<string, any>; keeping that
// boundary here lets ordinary typed interfaces remain valid table rows.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ProTableRecord = Record<string, any>;

export type DataProTableLoadError = {
  message: ReactNode;
  onRetry?: () => void;
};

export type DataProTableProps<
  DataType extends ProTableRecord,
  Params extends ProTableRecord = ProTableRecord,
  ValueType = 'text'
> = ProTableProps<DataType, Params, ValueType> & {
  /** Shown in headerTitle with optional total count (hidden below `sm`). */
  listTitle?: ReactNode;
  total?: number;
  totalUnit?: string;
  /** Reports table reads in the current page or dialog. */
  loadError?: DataProTableLoadError | null;
  /** Shortcut for columnsState persistence in localStorage. */
  columnsStateKey?: string;
};

/**
 * Unified ProTable workspace with platform defaults from the tenant model catalog:
 * bordered card, max-content horizontal scroll, Chinese search/pagination, and
 * responsive density. Callers still own columns, data, toolbar, and mutations.
 */
export function DataProTable<
  DataType extends ProTableRecord,
  Params extends ProTableRecord = ProTableRecord,
  ValueType = 'text'
>({
  className,
  listTitle,
  total,
  totalUnit = '个',
  loadError,
  columnsStateKey,
  search: searchProp,
  headerTitle: headerTitleProp,
  options: optionsProp,
  columnsState: columnsStateProp,
  pagination: paginationProp,
  tableExtraRender: tableExtraRenderProp,
  cardBordered = true,
  tableLayout = 'auto',
  scroll,
  defaultSize: defaultSizeProp,
  sticky: stickyProp,
  form,
  ...rest
}: DataProTableProps<DataType, Params, ValueType>) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const formId = useId();
  const screens = Grid.useBreakpoint();
  const isNarrow = !screens.md;
  const isDesktop = Boolean(screens.lg);
  const [searchCollapsed, setSearchCollapsed] = useState(true);

  useEffect(() => {
    setSearchCollapsed(!isDesktop);
  }, [isDesktop]);

  const headerTitle = useMemo(() => {
    if (headerTitleProp !== undefined) return headerTitleProp;
    if (listTitle == null) return undefined;
    if (!screens.sm) return false;
    if (typeof total === 'number') {
      return (
        <Space size={8}>
          <span>{listTitle}</span>
          <Text type="secondary">
            {interfaceCopy('共 ')}
            {total.toLocaleString(interfaceLocale())} {totalUnit}
          </Text>
        </Space>
      );
    }
    return listTitle;
  }, [headerTitleProp, listTitle, screens.sm, total, totalUnit]);

  const search =
    searchProp === false
      ? false
      : {
          labelWidth: 'auto' as const,
          collapsed: searchCollapsed,
          onCollapse: setSearchCollapsed,
          ...(isDesktop ? { collapseRender: false as const } : {}),
          span: DEFAULT_SEARCH_SPAN,
          searchText: '查询',
          resetText: '重置',
          ...searchProp
        };

  const options =
    optionsProp === false
      ? false
      : {
          density: Boolean(screens.md),
          setting: screens.md ? { draggable: false } : false,
          fullScreen: false,
          ...optionsProp
        };

  const columnsState =
    columnsStateProp ??
    (columnsStateKey
      ? {
          persistenceKey: columnsStateKey,
          persistenceType: 'localStorage' as const
        }
      : undefined);

  const pagination =
    paginationProp === false
      ? false
      : {
          simple: isNarrow,
          locale: TABLE_PAGINATION_LOCALE,
          showSizeChanger: tableShowSizeChanger(Boolean(screens.md)),
          ...(screens.sm
            ? {
                showTotal: (pageTotal: number, range: [number, number]) =>
                  `第 ${range[0]}-${range[1]} 条 / 共 ${pageTotal} 条`
              }
            : {}),
          ...paginationProp
        };

  const tableExtraRender =
    tableExtraRenderProp ??
    (loadError
      ? () => <LoadFailure title={loadError.message} onRetry={loadError.onRetry} />
      : undefined);

  return (
    <ProTable<DataType, Params, ValueType>
      {...rest}
      className={['data-pro-table', className].filter(Boolean).join(' ')}
      cardBordered={cardBordered}
      tableLayout={tableLayout}
      scroll={{ x: 'max-content', ...scroll }}
      defaultSize={defaultSizeProp ?? (isNarrow ? 'small' : 'middle')}
      sticky={stickyProp ?? isDesktop}
      search={search}
      form={{
        ...form,
        name: form?.name ?? `keeco-table-${formId}`,
        submitter: formSubmitter(form?.submitter)
      }}
      headerTitle={headerTitle}
      options={options}
      columnsState={columnsState}
      pagination={pagination}
      tableExtraRender={tableExtraRender}
    />
  );
}

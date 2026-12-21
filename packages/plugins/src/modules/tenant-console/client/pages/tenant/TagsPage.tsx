import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft, useManagementTabDraft } from '@keeco/shared/auth/managementDrafts';
import { assetLocalization, localizedAssetField } from '@keeco/contracts';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { i18n } from '@keeco/shared/i18n';
import { copyTextToClipboard } from '@keeco/components/basic/copyText';
import { tagAccent } from '@keeco/components/basic/GlobalTags';
import {
  AssetFallbackLocaleField,
  AssetTranslationField
} from '@keeco/components/advanced/LocalizedTextInput';
import {
  App,
  Button,
  Checkbox,
  ContentState,
  CopyableText,
  Form,
  GlobalTag,
  InlineTabs,
  Input,
  Popover,
  Select,
  Space,
  Tag,
  Typography,
  Disclosure
} from '@keeco/components/basic';
import { type ProColumns } from '@keeco/components/advanced/ProControls';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode
} from 'react';
import { useSearchParams } from 'react-router-dom';
import { DataProTable, PageHeader, PagePanel, ProPageContainer } from '@keeco/components/advanced';
import { TableActionGroup, useRemoteTableState } from '@keeco/components';
import {
  type CreateGlobalTagRequest,
  type GlobalTagStatus,
  type GlobalTagType,
  type GlobalTagView
} from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  useCreateGlobalTag,
  useDeleteGlobalTag,
  useGlobalTagsTable,
  useUpdateGlobalTag
} from '@keeco/shared/hooks';
import { ArrowLeft, Tag as TagIcon } from 'lucide-react';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { TenantListToolbar } from './TenantListToolbar';
import './TagsPage.css';

const { Text } = Typography;

interface TagQueryForm {
  keyword?: string;
  type: GlobalTagType | 'all';
  status: GlobalTagStatus | 'all';
}

type TagFormValues = {
  label: string;
  i18n?: CreateGlobalTagRequest['i18n'];
  type: GlobalTagType;
  colorTheme: string;
  colorHex: string;
  badgeDisplay: 'show' | 'hide';
  badge: string;
  description: string;
  status: GlobalTagStatus;
};

/** 「列设置」可切换的列。key/fixed 与下方 columns 定义一一对应（设计稿 154:810）。 */
const TAG_COLUMN_SETTINGS: Array<{ key: string; title: string; fixed?: 'left' | 'right' }> = [
  { key: 'label', title: '标签' },
  { key: 'type', title: '类型' },
  { key: 'colorTheme', title: '主题' },
  { key: 'usageCount', title: '使用情况' },
  { key: 'status', title: '状态' },
  { key: 'updatedAt', title: '更新时间' },
  { key: 'actions', title: '操作', fixed: 'right' }
];

const TAG_COLUMNS_STORAGE_KEY = 'tenant-global-tags-protable-v1';

/** 从 ProTable 的 columnsState 持久化里读回被隐藏的列（key 过期或存储损坏时回到全展示）。 */
function readHiddenTagColumns(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const stored = window.localStorage.getItem(TAG_COLUMNS_STORAGE_KEY);
    if (!stored) return ['updatedAt', 'actions'];
    const map = JSON.parse(stored) as Record<string, { show?: boolean }>;
    return Object.entries(map)
      .filter(([, config]) => config?.show === false)
      .map(([key]) => key)
      .filter((key) => key !== 'label' && TAG_COLUMN_SETTINGS.some((column) => column.key === key));
  } catch {
    return [];
  }
}

export const tagTypeOptions = [
  { label: '通用', value: 'general' },
  { label: '官方', value: 'official' },
  { label: '热门', value: 'hot' },
  { label: '模型特性', value: 'feature' },
  { label: '模型', value: 'model' },
  { label: '智能体', value: 'agent' },
  { label: '上下文', value: 'context' },
  { label: '计费', value: 'billing' },
  { label: '来源', value: 'source' },
  { label: '自定义', value: 'custom' }
];

const tagTypeFilterOptions = [{ label: '全部类型', value: 'all' }, ...tagTypeOptions];

const tagStatusFilterOptions = [
  { label: '全部状态', value: 'all' },
  { label: '启用', value: 'active' },
  { label: '停用', value: 'disabled' }
];

const systemTagColorLabel = '主题标签色';
const colorThemeOptions = [
  { label: systemTagColorLabel, value: 'system' },
  { label: '蓝紫色', value: 'blue' },
  { label: '红色', value: 'red' },
  { label: '橙色', value: 'orange' },
  { label: '绿色', value: 'green' },
  { label: '青色', value: 'cyan' },
  { label: '紫色', value: 'purple' },
  { label: '深蓝', value: 'geekblue' },
  { label: '灰色', value: 'gray' },
  { label: '自定义色', value: 'custom' }
];

export function tagThemeLabel(tag: Pick<GlobalTagView, 'colorHex' | 'colorTheme'>) {
  if (tag.colorHex) return '自定义色';
  if (!tag.colorTheme || tag.colorTheme === 'system' || tag.colorTheme === 'primary') {
    return systemTagColorLabel;
  }
  return colorThemeOptions.find((o) => o.value === tag.colorTheme)?.label ?? tag.colorTheme;
}

function tagUsage(count: number, partial: boolean) {
  if (count === 0) return partial ? '未知' : '未使用';
  return `${partial ? '至少 ' : ''}${count.toLocaleString(interfaceLocale())} 处`;
}

type TagFocusTarget = { kind: 'record'; id: string } | { kind: 'create' };

interface TagDraft {
  editKey: string;
  tab: string;
  values: TagFormValues;
}

function escapeFocusValue(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function tagMatchesQuery(
  tag: Pick<GlobalTagView, 'label' | 'badge' | 'description' | 'type' | 'status'>,
  filters: TagQueryForm
) {
  if (filters.type !== 'all' && tag.type !== filters.type) return false;
  if (filters.status !== 'all' && tag.status !== filters.status) return false;
  const keyword = filters.keyword?.trim().toLowerCase();
  if (!keyword) return true;
  return [tag.label, tag.badge, tag.description].join('\n').toLowerCase().includes(keyword);
}

function mergeTagRows(server: GlobalTagView[], written: GlobalTagView[], filters: TagQueryForm) {
  const overlaid = new Map(server.map((row) => [row.id, row]));
  for (const tag of written) {
    if (!tagMatchesQuery(tag, filters)) {
      overlaid.delete(tag.id);
      continue;
    }
    const current = overlaid.get(tag.id);
    overlaid.set(tag.id, current ? { ...current, ...definedTagFields(tag) } : tag);
  }
  const created = written.filter(
    (tag) => tagMatchesQuery(tag, filters) && !server.some((row) => row.id === tag.id)
  );
  const kept = server.flatMap((row) => {
    const next = overlaid.get(row.id);
    return next ? [next] : [];
  });
  return [...created, ...kept];
}

function definedTagFields(tag: GlobalTagView): Partial<GlobalTagView> {
  return Object.fromEntries(Object.entries(tag).filter(([, value]) => value !== undefined));
}

function savedTagView(value: unknown): GlobalTagView | null {
  if (!value || typeof value !== 'object') return null;
  const tag = value as Partial<GlobalTagView>;
  if (typeof tag.id !== 'string' || !tag.id || typeof tag.label !== 'string') return null;
  return tag as GlobalTagView;
}

function revealFocusedField(event: FocusEvent<HTMLElement>) {
  const target = event.target;
  if (!(target instanceof HTMLElement) || typeof target.scrollIntoView !== 'function') return;
  target.scrollIntoView({ block: 'nearest' });
}

export function nextSimilarLabel(label: string, existingLabels: string[]) {
  const base = `${label.trim() || '标签'} 副本`;
  const existing = new Set(existingLabels.map((item) => item.trim().toLowerCase()).filter(Boolean));
  if (!existing.has(base.toLowerCase())) {
    return base;
  }
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base} ${index}`;
    if (!existing.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base} ${Date.now()}`;
}

const mobileSortOptions = [
  { value: 'default', label: '默认排序' },
  { value: 'label-asc', label: '标签升序', sort: 'label', order: 'asc' },
  { value: 'label-desc', label: '标签降序', sort: 'label', order: 'desc' },
  { value: 'usageCount-desc', label: '引用从多到少', sort: 'usageCount', order: 'desc' },
  { value: 'usageCount-asc', label: '引用从少到多', sort: 'usageCount', order: 'asc' }
] as const;

export default function TagsPage() {
  const compact = useMobileForm();
  const { message } = App.useApp();

  const [hiddenColumns, setHiddenColumns] = useState<string[]>(readHiddenTagColumns);
  const [tableState, setTableState] = useRemoteTableState({ defaultPageSize: 10 });
  const [searchParams, setSearchParams] = useSearchParams();
  const [written, setWritten] = useState<GlobalTagView[]>([]);
  const returnFocus = useRef<TagFocusTarget>({ kind: 'create' });
  const pendingFocus = useRef<TagFocusTarget | null>(null);

  // 通过 editId 参数判断是否进入编辑视图：'new' = 新建，UUID = 编辑
  const editId = searchParams.get('editId') ?? '';
  useEffect(() => {
    if (editId && editId !== 'new') {
      returnFocus.current = { kind: 'record', id: editId };
      return;
    }
    const copyFrom = searchParams.get('copyFrom');
    if (editId === 'new' && copyFrom) returnFocus.current = { kind: 'record', id: copyFrom };
  }, [editId, searchParams]);

  const filters: TagQueryForm = {
    keyword: tableState.search ?? '',
    type: tagTypeOptions.some((option) => option.value === searchParams.get('type'))
      ? (searchParams.get('type') as GlobalTagType)
      : 'all',
    status:
      searchParams.get('status') === 'active' || searchParams.get('status') === 'disabled'
        ? (searchParams.get('status') as GlobalTagStatus)
        : 'all'
  };
  // The search applies after a pause in typing; a URL change from elsewhere replaces the draft.
  const urlKeyword = filters.keyword ?? '';
  const [keywordDraft, setKeywordDraft] = useState(urlKeyword);
  const [seenKeyword, setSeenKeyword] = useState(urlKeyword);
  const [appliedKeyword, setAppliedKeyword] = useState(urlKeyword);
  if (seenKeyword !== urlKeyword) {
    setSeenKeyword(urlKeyword);
    if (urlKeyword !== appliedKeyword) {
      setAppliedKeyword(urlKeyword);
      setKeywordDraft(urlKeyword);
    }
  }

  const tableParams = useMemo(
    () => ({
      ...tableState,
      includePermissions: true,
      search: filters.keyword?.trim() || undefined,
      type: filters.type === 'all' ? undefined : filters.type,
      status: filters.status === 'all' ? undefined : filters.status
    }),
    [filters.keyword, filters.status, filters.type, tableState]
  );
  const tagsQuery = useGlobalTagsTable(tableParams);
  const canManage = tagsQuery.data?.canManage === true;
  const denied = [401, 403].includes(tagsQuery.error?.status ?? 0);
  const createTag = useCreateGlobalTag();
  const updateTag = useUpdateGlobalTag();
  const deleteTag = useDeleteGlobalTag();
  const serverRows = tagsQuery.error ? [] : (tagsQuery.data?.data ?? []);
  const rows = tagsQuery.error ? [] : mergeTagRows(serverRows, written, filters);
  const serverTotal = tagsQuery.data?.pagination?.total ?? serverRows.length;
  const added = written.filter(
    (tag) => tagMatchesQuery(tag, filters) && !serverRows.some((row) => row.id === tag.id)
  ).length;
  const removed = serverRows.filter((row) => {
    const next = written.find((tag) => tag.id === row.id);
    return Boolean(next && !tagMatchesQuery(next, filters));
  }).length;
  const total = Math.max(0, serverTotal + added - removed);
  useEffect(() => {
    const server = tagsQuery.data?.data;
    if (!server) return;
    setWritten((current) => {
      const next = current.filter((tag) => {
        const row = server.find((item) => item.id === tag.id);
        if (!row) return true;
        return (
          row.label !== tag.label ||
          row.badge !== tag.badge ||
          row.status !== tag.status ||
          row.type !== tag.type ||
          row.description !== tag.description ||
          row.colorTheme !== tag.colorTheme ||
          row.colorHex !== tag.colorHex ||
          row.updatedAt !== tag.updatedAt
        );
      });
      return next.length === current.length ? current : next;
    });
  }, [tagsQuery.data]);
  useLayoutEffect(() => {
    if (editId || !pendingFocus.current) return;
    const target = pendingFocus.current;
    const selector =
      target.kind === 'record'
        ? `[data-tag-focus="${escapeFocusValue(target.id)}"]`
        : '[data-tag-focus="create"]';
    const node = document.querySelector<HTMLElement>(selector);
    if (!node && target.kind === 'record' && (tagsQuery.isLoading || tagsQuery.isFetching)) return;
    pendingFocus.current = null;
    (node ?? document.querySelector<HTMLElement>('[data-tag-focus="create"]'))?.focus();
  }, [editId, rows, tagsQuery.isFetching, tagsQuery.isLoading]);

  const sourceId = editId === 'new' ? searchParams.get('copyFrom') : editId;
  const detail = useGlobalTagsTable(
    { id: sourceId || '', pageSize: 1 },
    {
      enabled: Boolean(sourceId && !denied && (canManage || editId !== 'new')),
      placeholderData: undefined
    }
  );
  const source = detail.data?.data.find((row) => row.id === sourceId);
  const usagePartial = Boolean(tagsQuery.data?.usageUnavailable?.length);

  const applyTagQuery = useCallback(
    (patch: Partial<Record<'q' | 'type' | 'status', string | undefined>>) => {
      if ('q' in patch) setAppliedKeyword(patch.q?.trim() ?? '');
      const next = new URLSearchParams(searchParams);
      for (const key of ['q', 'type', 'status'] as const) {
        if (!(key in patch)) continue;
        const value = patch[key]?.trim();
        if (value && value !== 'all') next.set(key, value);
        else next.delete(key);
      }
      next.delete('page');
      if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  useEffect(() => {
    if (editId || keywordDraft.trim() === urlKeyword) return;
    const timer = window.setTimeout(() => applyTagQuery({ q: keywordDraft }), 300);
    return () => window.clearTimeout(timer);
  }, [applyTagQuery, editId, keywordDraft, urlKeyword]);

  const resetTagFilters = () => {
    setKeywordDraft('');
    setAppliedKeyword('');
    const next = new URLSearchParams(searchParams);
    for (const key of ['q', 'type', 'status', 'page', 'sort', 'order']) next.delete(key);
    setSearchParams(next, { replace: true });
  };

  const filtersActive =
    Boolean(filters.keyword) || filters.type !== 'all' || filters.status !== 'all';

  const toggleTagColumn = (key: string, show: boolean) => {
    setHiddenColumns((current) =>
      show
        ? current.filter((item) => item !== key)
        : current.includes(key)
          ? current
          : [...current, key]
    );
  };

  // 受控 columnsState：身份仅随 hiddenColumns 变化，避免 ProTable store 的同步 effect 抖动。
  const columnsMap = useMemo(
    () =>
      Object.fromEntries(
        TAG_COLUMN_SETTINGS.map((column) => [
          column.key,
          { show: !hiddenColumns.includes(column.key), fixed: column.fixed }
        ])
      ),
    [hiddenColumns]
  );

  function openCreate() {
    returnFocus.current = { kind: 'create' };
    const next = new URLSearchParams(searchParams);
    next.delete('copyFrom');
    next.set('editId', 'new');
    setSearchParams(next);
  }

  function openEdit(record: GlobalTagView) {
    returnFocus.current = { kind: 'record', id: record.id };
    const next = new URLSearchParams(searchParams);
    next.set('editId', record.id);
    setSearchParams(next);
  }

  function openCreateSimilar(record: GlobalTagView) {
    returnFocus.current = { kind: 'record', id: record.id };
    const next = new URLSearchParams(searchParams);
    next.set('editId', 'new');
    next.set('copyFrom', record.id);
    setSearchParams(next);
  }

  function closeEdit() {
    pendingFocus.current = returnFocus.current;
    const next = new URLSearchParams(searchParams);
    next.delete('editId');
    next.delete('copyFrom');
    setSearchParams(next, { replace: true });
    void tagsQuery.refetch();
  }

  const renderLabel = (record: GlobalTagView) => (
    <Button
      type="text"
      inline
      hoverStyle="highlight"
      aria-label={record.label}
      data-tag-focus={record.id}
      onClick={() => openEdit(record)}
    >
      {compact ? (
        <GlobalTag tag={record} showFallbackMark />
      ) : (
        <span className="tenant-tag-label">
          <span className="tenant-tag-dot" style={{ backgroundColor: tagAccent(record) }} />
          {record.label}
        </span>
      )}
    </Button>
  );
  const renderStatus = (record: GlobalTagView) => (
    <Tag
      className="tenant-list-badge"
      data-tone={record.status === 'active' ? 'success' : 'neutral'}
      color={record.status === 'active' ? 'success' : 'default'}
      variant="filled"
    >
      {record.status === 'active' ? '启用' : '停用'}
    </Tag>
  );
  const renderActions = (record: GlobalTagView) => (
    <TableActionGroup
      actions={[
        {
          key: 'copy',
          label: '复制为新标签',
          onClick: () => openCreateSimilar(record)
        },
        {
          key: 'delete',
          label: '删除',
          danger: true,
          loading: deleteTag.isPending,
          confirm: {
            title: '删除标签',
            okText: '确认删除',
            subject: (
              <Space size="small">
                <Text strong>{record.label}</Text>
                <CopyableText value={record.id} type="secondary" />
              </Space>
            ),
            impact: [
              '删除后，已有引用将无法解析此标签的名称和样式。模型或智能体本身会保留。',
              usagePartial
                ? '部分引用统计不可用。'
                : record.usageCount > 0
                  ? `当前已有 ${record.usageCount.toLocaleString(interfaceLocale())} 处引用。`
                  : '当前引用数为0，不会影响现有业务对象的标签展示。'
            ],
            recoverability: '删除后不可恢复，需要重新创建标签并重新配置展示样式。',
            auditNote: '删除动作会写入租户审计记录。',
            tone: 'danger'
          },
          onClick: async () => {
            try {
              await deleteTag.mutateAsync(record.id);
              message.success('标签已删除');
            } catch (failure) {
              message.error(failure instanceof Error ? failure.message : '删除失败，请重试');
            }
            void tagsQuery.refetch();
          }
        }
      ]}
      maxVisible={compact || hiddenColumns.includes('actions') ? 0 : 1}
      moreLabel={compact || hiddenColumns.includes('actions') ? record.label + '的操作' : undefined}
    />
  );

  const mobileColumns: ProColumns<GlobalTagView>[] = [
    {
      title: '标签',
      key: 'summary',
      render: (_dom, record) => (
        <div className="tenant-tag-summary">
          <div className="tenant-tag-heading">
            {renderLabel(record)}
            {renderStatus(record)}
            {canManage && renderActions(record)}
          </div>
          <div className="tenant-tag-metadata">
            <span>
              {tagTypeOptions.find((item) => item.value === record.type)?.label ?? record.type}
            </span>
            <span>{tagThemeLabel(record)}</span>
            <span>{tagUsage(record.usageCount, usagePartial)}</span>
          </div>
          <span>更新于 {formatFullDateTime(record.updatedAt ?? '')}</span>
        </div>
      )
    }
  ];
  const columns: ProColumns<GlobalTagView>[] = [
    {
      title: '标签',
      dataIndex: 'label',
      key: 'label',
      search: false,
      width: '28.35%',
      sorter: true,
      render: (_dom, record) => (
        <div
          className="tenant-tag-record"
          title={record.updatedAt ? formatFullDateTime(record.updatedAt) : undefined}
        >
          {renderLabel(record)}
          {canManage && hiddenColumns.includes('actions') && (
            <span className="tenant-tag-quick">{renderActions(record)}</span>
          )}
        </div>
      )
    },
    {
      title: '类型',
      dataIndex: 'type',
      key: 'type',
      search: false,
      width: '18.78%',
      render: (_dom, record) =>
        tagTypeOptions.find((item) => item.value === record.type)?.label ?? record.type
    },
    {
      title: '主题',
      dataIndex: 'colorTheme',
      key: 'colorTheme',
      search: false,
      width: '18.26%',
      render: (_dom, record) => tagThemeLabel(record)
    },
    {
      title: '使用情况',
      dataIndex: 'usageCount',
      key: 'usageCount',
      search: false,
      width: '16.87%',
      sorter: true,
      render: (_dom, record) => <Text>{tagUsage(record.usageCount, usagePartial)}</Text>
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      search: false,
      width: '17.74%',
      render: (_dom, record) => renderStatus(record)
    },
    {
      title: '更新时间',
      dataIndex: 'updatedAt',
      key: 'updatedAt',
      search: false,
      width: 160,
      render: (_dom, record) => (
        <Text type="secondary">{formatFullDateTime(record.updatedAt ?? '')}</Text>
      )
    },
    {
      title: '操作',
      key: 'actions',
      valueType: 'option',
      search: false,
      width: 180,
      fixed: 'right',
      render: (_dom, record) => renderActions(record)
    }
  ];

  const isEditView = Boolean(editId);
  const editState = (title: string, tone: 'neutral' | 'warning' | 'error', actions: ReactNode) => (
    <ProPageContainer surface="admin" className="tenant-tags-page">
      <div className="tenant-tags-stack">
        <PageHeader title="标签详情" back={{ label: '返回标签列表', onBack: closeEdit }} />
        <PagePanel>
          <ContentState tone={tone} title={title} busy={tone === 'neutral'} actions={actions} />
        </PagePanel>
      </div>
    </ProPageContainer>
  );

  if (isEditView) {
    if (denied || (!tagsQuery.data && (tagsQuery.isLoading || tagsQuery.error))) {
      return editState(
        denied ? '无权访问标签目录' : tagsQuery.error ? '读取标签权限失败' : '正在读取标签',
        tagsQuery.error ? 'error' : 'neutral',
        <>
          <Button onClick={closeEdit}>返回标签列表</Button>
          {tagsQuery.error && !denied && (
            <Button onClick={() => void tagsQuery.refetch()}>重试</Button>
          )}
        </>
      );
    }
    if (
      (!canManage && editId === 'new') ||
      (sourceId && !source) ||
      [401, 403].includes(detail.error?.status ?? 0)
    ) {
      return editState(
        !canManage && editId === 'new'
          ? '需要平台目录管理权限'
          : detail.isLoading
            ? '正在读取标签'
            : detail.error
              ? '读取标签失败'
              : '标签不存在',
        detail.isLoading ? 'neutral' : 'warning',
        <>
          <Button onClick={closeEdit}>返回标签列表</Button>
          {sourceId && !detail.isLoading && (canManage || editId !== 'new') && (
            <Button onClick={() => void detail.refetch()}>重试</Button>
          )}
        </>
      );
    }
    const sourceTag = editId !== 'new' ? source : null;
    return (
      <ProPageContainer surface="admin" className="tenant-tags-page">
        <TagEditView
          readOnly={!canManage}
          key={`${editId}:${sourceId}`}
          usagePartial={Boolean(detail.data?.usageUnavailable?.length)}
          editId={editId}
          editingTag={sourceTag ?? null}
          templateTag={editId === 'new' ? (source ?? null) : null}
          existingLabels={rows.map((r) => r.label)}
          readFailure={
            tagsQuery.error || detail.error ? (
              <StatusNotice
                tone="warning"
                role="alert"
                actions={
                  <Button
                    size="small"
                    onClick={() => {
                      void tagsQuery.refetch();
                      if (sourceId) void detail.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              >
                重新读取标签失败，当前显示上次读取的内容。
              </StatusNotice>
            ) : null
          }
          onSave={async (payload) => {
            if (editId !== 'new' && (!sourceTag || sourceTag.id !== editId)) {
              throw new Error('标签信息已变更，请重新读取');
            }
            const saved =
              editId !== 'new' && sourceTag
                ? await updateTag.mutateAsync({ id: sourceTag.id, body: payload })
                : await createTag.mutateAsync(payload);
            message.success(editId !== 'new' ? '标签已更新' : '标签已创建');
            const view = savedTagView(saved);
            if (!view) return;
            setWritten((current) => [view, ...current.filter((tag) => tag.id !== view.id)]);
            returnFocus.current = { kind: 'record', id: view.id };
          }}
          onCancel={closeEdit}
          savePending={createTag.isPending || updateTag.isPending}
        />
      </ProPageContainer>
    );
  }

  return (
    <ProPageContainer surface="admin" className="tenant-tags-page">
      <div className="tenant-tags-stack">
        <PageHeader
          title="标签"
          actions={
            <Button
              variant="outlined"
              loading={tagsQuery.isFetching && !tagsQuery.isLoading}
              onClick={() => void tagsQuery.refetch()}
            >
              刷新
            </Button>
          }
          primaryAction={
            canManage && (
              <Button
                type="primary"
                aria-label="新增标签"
                data-tag-focus="create"
                onClick={openCreate}
              >
                新增标签
              </Button>
            )
          }
        />
        <PagePanel aria-label="标签目录" flush={!denied}>
          {denied ? (
            <ContentState
              tone="warning"
              title="无权访问标签目录"
              description="需要工作区访问权限，请联系企业管理员。"
              actions={<Button onClick={() => void tagsQuery.refetch()}>重试</Button>}
            />
          ) : (
            <>
              <TenantListToolbar
                label="状态"
                value={filters.status}
                options={tagStatusFilterOptions}
                onChange={(value) => applyTagQuery({ status: value })}
                search={{
                  'aria-label': '搜索标签',
                  placeholder: '搜索标签',
                  showSearchButton: false,
                  value: keywordDraft,
                  onChange: setKeywordDraft,
                  onSearch: (keyword) => applyTagQuery({ q: keyword })
                }}
                onReset={filtersActive ? resetTagFilters : undefined}
              >
                <Select
                  className="tenant-tags-filter tenant-tags-filter-type"
                  aria-label="类型"
                  value={filters.type}
                  options={tagTypeFilterOptions}
                  onChange={(value) => applyTagQuery({ type: value === 'all' ? undefined : value })}
                />
                {compact ? (
                  <Select
                    aria-label="标签排序"
                    value={tableState.order ? tableState.sort + '-' + tableState.order : 'default'}
                    options={[...mobileSortOptions]}
                    onChange={(value) => {
                      const option = mobileSortOptions.find((item) => item.value === value);
                      const sort = option && 'sort' in option ? option : undefined;
                      setTableState({ page: 1, sort: sort?.sort, order: sort?.order });
                    }}
                  />
                ) : (
                  <Popover
                    trigger="click"
                    placement="bottomRight"
                    content={
                      <div className="tenant-tags-column-settings">
                        <div className="tenant-tags-column-settings-head">
                          <span>列展示</span>
                          <Button
                            type="link"
                            size="small"
                            disabled={hiddenColumns.length === 0}
                            onClick={() => setHiddenColumns([])}
                          >
                            重置
                          </Button>
                        </div>
                        <div
                          className="tenant-tags-column-settings-list"
                          role="group"
                          aria-label="列展示"
                        >
                          {TAG_COLUMN_SETTINGS.map((column) => (
                            <Checkbox
                              key={column.key}
                              disabled={column.key === 'label'}
                              checked={!hiddenColumns.includes(column.key)}
                              onChange={(event) =>
                                toggleTagColumn(column.key, event.target.checked)
                              }
                            >
                              {column.title}
                            </Checkbox>
                          ))}
                        </div>
                      </div>
                    }
                  >
                    <Button type="text">列设置</Button>
                  </Popover>
                )}
              </TenantListToolbar>
              {usagePartial && (
                <StatusNotice tone="warning" className="tenant-tags-usage-notice">
                  部分引用来源暂不可用，使用情况仅统计已知引用。
                </StatusNotice>
              )}
              <DataProTable<GlobalTagView>
                rowKey="id"
                className="tenant-tags-table"
                rowClassName={compact ? undefined : 'tenant-tag-directory-row'}
                key={compact ? 'mobile' : 'desktop'}
                showHeader={!compact}
                tableLayout={compact ? 'fixed' : 'auto'}
                scroll={compact ? { x: '100%' } : undefined}
                columns={
                  compact
                    ? mobileColumns
                    : canManage
                      ? columns
                      : columns.filter((column) => column.key !== 'actions')
                }
                onRow={(record) => ({
                  onClick: (event) => {
                    if ((event.target as HTMLElement).closest('button, a, [role="menuitem"]'))
                      return;
                    openEdit(record);
                  },
                  style: { cursor: 'pointer' }
                })}
                dataSource={rows}
                loading={tagsQuery.isLoading}
                cardBordered={false}
                columnsState={
                  compact
                    ? undefined
                    : {
                        value: columnsMap,
                        persistenceKey: TAG_COLUMNS_STORAGE_KEY,
                        persistenceType: 'localStorage'
                      }
                }
                search={false}
                options={false}
                toolBarRender={false}
                loadError={
                  tagsQuery.error
                    ? {
                        message: '标签列表加载失败',
                        onRetry: () => {
                          void tagsQuery.refetch();
                        }
                      }
                    : null
                }
                pagination={{
                  hideOnSinglePage: true,
                  current: tagsQuery.data?.pagination?.current ?? tableState.page,
                  pageSize: tagsQuery.data?.pagination?.pageSize ?? tableState.pageSize,
                  total
                }}
                onChange={(pagination, _filters, sorter) => {
                  if (compact) {
                    setTableState({
                      page: pagination.current ?? tableState.page,
                      pageSize: pagination.pageSize ?? tableState.pageSize
                    });
                    return;
                  }
                  const activeSorter = Array.isArray(sorter)
                    ? sorter.find((item) => item.order)
                    : sorter;
                  const field = activeSorter?.field;
                  const sort =
                    typeof activeSorter?.columnKey === 'string'
                      ? activeSorter.columnKey
                      : typeof field === 'string'
                        ? field
                        : undefined;
                  const order =
                    activeSorter?.order === 'ascend'
                      ? 'asc'
                      : activeSorter?.order === 'descend'
                        ? 'desc'
                        : undefined;
                  setTableState({
                    page: pagination.current ?? tableState.page,
                    pageSize: pagination.pageSize ?? tableState.pageSize,
                    sort,
                    order
                  });
                }}
                locale={{
                  emptyText:
                    tagsQuery.isLoading || tagsQuery.error ? (
                      ''
                    ) : filtersActive ? (
                      <ContentState
                        title="没有符合条件的标签"
                        description="调整搜索词或筛选条件后再试。"
                        actions={<Button onClick={resetTagFilters}>清除筛选</Button>}
                      />
                    ) : (
                      <ContentState
                        title="还没有标签"
                        description="新增标签后，可在模型与智能体配置中选用。"
                        actions={
                          canManage ? (
                            <Button type="primary" onClick={openCreate}>
                              新增标签
                            </Button>
                          ) : undefined
                        }
                      />
                    )
                }}
              />
            </>
          )}
          <div className="tenant-tags-note enterprise-record-count">
            {!denied && !tagsQuery.isLoading && !tagsQuery.error && (
              <span>当前显示 {rows.length} 条记录</span>
            )}
            <Disclosure>
              <Disclosure.Summary>标签说明</Disclosure.Summary>
              平台共享的分类标签，只用于标注和筛选模型与智能体，不改变它们的行为，不受当前企业筛选限制。
            </Disclosure>
          </div>
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}

/** 全页面编辑/新建标签视图（嵌入在 TagsPage 路由内，通过 editId searchParam 切换） */
function TagEditView({
  readOnly,
  editId,
  editingTag,
  templateTag,
  usagePartial,
  existingLabels,
  readFailure,
  onSave,
  onCancel,
  savePending
}: {
  readFailure: ReactNode;
  readOnly: boolean;
  editId: string;
  editingTag: GlobalTagView | null;
  templateTag: GlobalTagView | null;
  usagePartial: boolean;
  existingLabels: string[];
  onSave: (payload: CreateGlobalTagRequest) => Promise<void>;
  onCancel: () => void;
  savePending: boolean;
}) {
  const isNew = editId === 'new';
  const draftKey = `${editId}:${editingTag?.id ?? templateTag?.id ?? 'blank'}`;
  const [form] = Form.useForm<TagFormValues>();
  const [copyMessage, setCopyMessage] = useState('');
  const [saveError, setSaveError] = useState('');
  const [resultUnknown, setResultUnknown] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const draftGuard = useManagementDraft(isDirty, savePending);
  const recovery = useManagementTabDraft<TagDraft>();
  const [activeTab, setActiveTab] = useState('basic');
  const submitting = useRef(false);
  const appliedDraft = useRef('');
  const hydrating = useRef(false);
  const pageRef = useRef<HTMLDivElement>(null);

  const watchedColorTheme = Form.useWatch('colorTheme', form) || 'system';
  const watchedColorHex = Form.useWatch('colorHex', form) || '';
  const watchedLabel = Form.useWatch('label', form) || '';
  const watchedType = Form.useWatch('type', form) || 'custom';
  const watchedBadge = Form.useWatch('badge', form) || '';
  const badgeDisplay = Form.useWatch('badgeDisplay', form) ?? 'hide';
  const watchedI18n = Form.useWatch('i18n', { form, preserve: true });
  const watchedStatus = Form.useWatch('status', form) ?? 'active';

  function rememberDraft(tab = activeTab) {
    if (hydrating.current) return;
    setIsDirty(true);
    recovery.write({ editKey: draftKey, tab, values: form.getFieldsValue(true) });
  }

  function selectTab(tab: string) {
    setActiveTab(tab);
    if (isDirty) recovery.write({ editKey: draftKey, tab, values: form.getFieldsValue(true) });
  }

  function requestClose() {
    if (savePending) return;
    recovery.write(undefined);
    onCancel();
  }

  useEffect(() => {
    if (appliedDraft.current === draftKey) return;
    appliedDraft.current = draftKey;
    const stored = recovery.read();
    hydrating.current = true;
    if (stored?.editKey === draftKey) {
      form.setFieldsValue(stored.values);
      hydrating.current = false;
      setActiveTab(stored.tab || 'basic');
      setIsDirty(true);
      setSaveError('');
      return;
    }
    const source = isNew ? templateTag : editingTag;
    form.setFieldsValue(
      source
        ? {
            label: isNew
              ? nextSimilarLabel(assetLocalization(source).label || source.label, existingLabels)
              : (assetLocalization(source).label ?? ''),
            i18n: assetLocalization(source).i18n,
            type: source.type || 'custom',
            colorTheme: source.colorHex ? 'custom' : source.colorTheme || 'system',
            colorHex: source.colorHex || '',
            badgeDisplay: source.badge ? 'show' : 'hide',
            badge: source.badge || '',
            description: assetLocalization(source).description ?? '',
            status: source.status || 'active'
          }
        : {
            label: '',
            i18n: { defaultLocale: 'zh-CN', translations: {} },
            type: 'custom',
            colorTheme: 'system',
            colorHex: '',
            badgeDisplay: 'hide',
            badge: '',
            description: '',
            status: 'active'
          }
    );
    hydrating.current = false;
    setIsDirty(false);
    setSaveError('');
    setActiveTab('basic');
  }, [draftKey, editingTag, existingLabels, form, isNew, recovery, templateTag]);

  useEffect(() => {
    if (readOnly) {
      pageRef.current?.querySelector<HTMLElement>('[aria-label="返回标签列表"]')?.focus();
      return;
    }
    document.querySelector<HTMLElement>('#tag-edit-form input')?.focus();
  }, [readOnly]);

  async function submitTag() {
    if (readOnly || submitting.current || resultUnknown) return;
    submitting.current = true;
    setSaveError('');
    try {
      await form.validateFields();
      const values = form.getFieldsValue(true) as TagFormValues;
      const visualSource = editingTag ?? templateTag;
      const colorHex = String(values.colorHex ?? '').trim();
      const payload: CreateGlobalTagRequest = {
        label: values.label,
        i18n: values.i18n,
        iconKey: visualSource?.iconKey ?? '',
        avatarUrl: visualSource?.avatarUrl ?? '',
        badge: values.badgeDisplay === 'show' ? values.badge?.trim() || '' : '',
        colorTheme: colorHex ? 'custom' : values.colorTheme || 'system',
        colorHex,
        type: values.type || 'custom',
        description: values.description ?? '',
        status: values.status ?? 'active',
        sortOrder: visualSource?.sortOrder ?? 100
      };
      await onSave(payload);
      recovery.write(undefined);
      setIsDirty(false);
      if (draftGuard) draftGuard.navigate(onCancel);
      else onCancel();
    } catch (error) {
      if (error && typeof error === 'object' && 'errorFields' in error) setActiveTab('basic');
      else {
        rememberDraft();
        if (error instanceof Error && 'status' in error && error.status === 0) {
          setResultUnknown(true);
          setSaveError('连接中断，请先核对目录中的记录，再决定是否重新提交。');
        } else setSaveError(error instanceof Error ? error.message : '保存失败，请重试');
      }
    } finally {
      submitting.current = false;
    }
  }

  // 实时预览用的标签对象（使用顶层 hook变量，不在此处再调用 hook）
  const previewTag: GlobalTagView = {
    id: editingTag?.id ?? 'preview',
    label:
      localizedAssetField({ label: watchedLabel, i18n: watchedI18n }, 'label', i18n.language) ||
      '标签文本',
    iconKey: (editingTag ?? templateTag)?.iconKey ?? '',
    avatarUrl: (editingTag ?? templateTag)?.avatarUrl ?? '',
    badge: badgeDisplay === 'show' ? watchedBadge.trim() : '',
    colorTheme: watchedColorHex ? 'custom' : watchedColorTheme,
    colorHex: watchedColorHex,
    type: watchedType,
    description: '',
    status: watchedStatus,
    sortOrder: editingTag?.sortOrder ?? 100,
    usageCount: editingTag?.usageCount ?? 0
  };

  const pageTitle = isNew
    ? templateTag
      ? `复制标签：${templateTag.label}`
      : '新增标签'
    : (editingTag?.label ?? '编辑标签');

  return (
    <div className="tag-edit-page" ref={pageRef}>
      {readFailure}
      {saveError && (
        <StatusNotice
          tone="error"
          role="alert"
          actions={
            resultUnknown && (
              <Button size="small" onClick={onCancel}>
                返回目录核对
              </Button>
            )
          }
        >
          {resultUnknown ? '保存结果待核对：' : '标签保存失败：'}
          <span>{saveError}</span>
        </StatusNotice>
      )}

      <div className="enterprise-detail-grid">
        <PagePanel
          className={`tag-edit-main ${activeTab === 'i18n' ? 'tag-edit-translations' : isNew ? 'tag-create' : 'tag-update'}`}
          onFocus={revealFocusedField}
        >
          <EnterpriseDetailHeader
            icon={TagIcon}
            title={pageTitle}
            meta={<Tag variant="filled">平台共享</Tag>}
            description={
              isNew && templateTag
                ? `来源：${templateTag.label}。保存后创建新标签，不复制原标签的引用关系。`
                : readOnly
                  ? '当前管理权限仅允许查看标签。'
                  : isNew
                    ? '标签只用于标注和筛选模型与智能体，不改变它们的行为。'
                    : '标签只用于标注和筛选；名称与样式的修改会同步到各处引用的标签展示。'
            }
          />
          <InlineTabs
            activeKey={activeTab}
            onChange={selectTab}
            items={[
              { key: 'basic', label: '基本信息' },
              { key: 'i18n', label: '多语言' }
            ]}
          />
          <Form
            id="tag-edit-form"
            form={form}
            layout="horizontal"
            labelAlign="left"
            labelWrap
            colon={false}
            labelCol={{ xs: { span: 24 }, sm: { span: 6 } }}
            wrapperCol={{ xs: { span: 24 }, sm: { span: 18 } }}
            preserve
            aria-label="标签"
            className="tag-edit-form"
            disabled={readOnly || savePending}
            onValuesChange={() => rememberDraft()}
            onKeyDown={(event) => {
              if (
                event.key !== 'Enter' ||
                event.nativeEvent.isComposing ||
                event.defaultPrevented
              ) {
                return;
              }
              if (resultUnknown || (!isNew && !isDirty)) return;
              const target = event.target;
              if (!(target instanceof HTMLElement) || target.tagName === 'TEXTAREA') return;
              if (
                target.getAttribute('role') === 'combobox' ||
                target.closest('[role="listbox"]')
              ) {
                return;
              }
              event.preventDefault();
              void submitTag();
            }}
          >
            <div hidden={activeTab !== 'basic'}>
              <Form.Item
                label="标签文本"
                name="label"
                rules={[{ required: true, message: '请输入标签文本' }]}
              >
                <Input aria-label="标签文本" maxLength={200} size="large" enterKeyHint="done" />
              </Form.Item>

              <Form.Item label="类型" name="type">
                <Select options={tagTypeOptions} size="large" />
              </Form.Item>

              <>
                <Form.Item label="颜色" name="colorTheme">
                  <Select
                    options={colorThemeOptions}
                    size="large"
                    onChange={(value) => {
                      if (value !== 'custom') form.setFieldsValue({ colorHex: '' });
                    }}
                  />
                </Form.Item>
                <Form.Item label="右上徽标" name="badgeDisplay">
                  <Select
                    size="large"
                    options={[
                      { label: '不显示', value: 'hide' },
                      { label: '显示', value: 'show' }
                    ]}
                  />
                </Form.Item>
              </>
              {watchedColorTheme === 'custom' && (
                <Form.Item
                  label="自定义颜色值"
                  name="colorHex"
                  rules={[
                    {
                      required: true,
                      pattern: /^#[0-9a-f]{6}$/i,
                      message: '请输入 #RRGGBB 格式的颜色值'
                    }
                  ]}
                >
                  <Input maxLength={7} size="large" enterKeyHint="done" />
                </Form.Item>
              )}
              {badgeDisplay === 'show' && (
                <Form.Item label="徽标文本 · 最多 8 个字符" name="badge">
                  <Input maxLength={8} size="large" enterKeyHint="done" />
                </Form.Item>
              )}

              <Form.Item label="描述" name="description">
                <Input maxLength={8000} size="large" enterKeyHint="done" />
              </Form.Item>

              <Form.Item
                label="状态"
                name="status"
                extra={
                  watchedStatus === 'active'
                    ? '启用后，可在模型和智能体中选择该标签。'
                    : '停用后不再出现在标签选择中。'
                }
              >
                <Select
                  size="large"
                  options={[
                    { label: '启用', value: 'active' },
                    { label: '停用', value: 'disabled' }
                  ]}
                />
              </Form.Item>

              {/* 使用情况（编辑时显示） */}
              {editingTag && (
                <div className="tag-edit-usage">
                  <Text type="secondary">
                    {tagUsage(editingTag.usageCount, usagePartial)}引用
                    {' · '}
                    {usagePartial ? '统计不完整' : '统计完整'}
                  </Text>
                </div>
              )}
            </div>
            {activeTab === 'i18n' && (
              <>
                <AssetFallbackLocaleField />
                {(['zh-CN', 'en'] as const).map((locale) => (
                  <div key={locale}>
                    <AssetTranslationField
                      locale={locale}
                      field="label"
                      label={`标签文本 · ${locale}`}
                    >
                      <Input maxLength={200} size="large" enterKeyHint="done" />
                    </AssetTranslationField>
                    <AssetTranslationField
                      locale={locale}
                      field="description"
                      label={`描述 · ${locale}`}
                    >
                      <Input.TextArea maxLength={8000} />
                    </AssetTranslationField>
                  </div>
                ))}
              </>
            )}
          </Form>
          <div className="tag-edit-footer">
            <Button
              icon={<ArrowLeft size={16} aria-hidden />}
              aria-label="返回标签列表"
              onClick={requestClose}
              disabled={savePending}
            >
              {readOnly ? '返回' : null}
            </Button>
            {!readOnly && (
              <>
                <StatusNotice as="p" tone="info" className="tag-edit-footer-status" role="status">
                  {isDirty ? '有未保存修改' : '没有未保存的修改'}
                </StatusNotice>
                <div className="tag-edit-footer-actions">
                  <Button htmlType="button" onClick={requestClose} disabled={savePending}>
                    取消
                  </Button>
                  <Button
                    type="primary"
                    htmlType="button"
                    disabled={resultUnknown || (!isNew && !isDirty)}
                    loading={savePending}
                    onClick={() => void submitTag()}
                  >
                    {isNew ? '创建标签' : '保存修改'}
                  </Button>
                </div>
              </>
            )}
          </div>
        </PagePanel>

        <PagePanel title="相关信息" className="tag-edit-sidebar enterprise-detail-facts">
          <div className="tag-edit-preview-card">
            <FieldGrid
              columns={1}
              items={[
                ...(activeTab === 'i18n'
                  ? [
                      {
                        label: '简体中文',
                        value: watchedI18n?.translations?.['zh-CN']?.label || '—'
                      },
                      { label: '英语', value: watchedI18n?.translations?.en?.label || '—' }
                    ]
                  : [
                      { label: '预览', value: <GlobalTag tag={previewTag} /> },
                      { label: '颜色', value: previewTag.colorHex || tagThemeLabel(previewTag) },
                      editingTag
                        ? {
                            label: '标签 ID',
                            value: (
                              <div className="tag-edit-id">
                                <div className="tag-edit-uuid" aria-label="标签 ID">
                                  {editingTag.id}
                                </div>
                                <Button
                                  type="link"
                                  size="small"
                                  onClick={async () => {
                                    const copied = await copyTextToClipboard(editingTag.id);
                                    setCopyMessage(copied ? 'ID 已复制' : '请选中标签 ID 并复制');
                                  }}
                                >
                                  复制 ID
                                </Button>
                                <StatusNotice as="span" tone="info" role="status">
                                  {copyMessage}
                                </StatusNotice>
                              </div>
                            )
                          }
                        : {
                            label: '右上徽标',
                            value: badgeDisplay === 'show' ? previewTag.badge || '—' : '不显示'
                          },
                      // The list has an 更新时间 column; the edit sidebar must
                      // keep when the tag was created and last changed.
                      ...(editingTag
                        ? [
                            {
                              label: '创建时间',
                              value: editingTag.createdAt
                                ? formatFullDateTime(editingTag.createdAt)
                                : '—'
                            },
                            {
                              label: '更新时间',
                              value: editingTag.updatedAt
                                ? formatFullDateTime(editingTag.updatedAt)
                                : '—'
                            }
                          ]
                        : [])
                    ])
              ]}
            />
          </div>
        </PagePanel>
      </div>
    </div>
  );
}

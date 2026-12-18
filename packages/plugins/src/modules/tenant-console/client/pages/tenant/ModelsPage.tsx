import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { checkSavedChatModel } from '@keeco/shared/modelReadiness';
import { isGenerativeProtocolRouteProtocol } from '@keeco/shared/domain/protocolRouteGraph';
import { catalogCapabilityLabels } from '@keeco/shared/modelConfiguration';
import { AssetLocalizationFields } from '@keeco/components/advanced/AssetLocalizationFields';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { assetLocalization, localizedAsset } from '@keeco/contracts';
import { useCommunityModelHub } from '@keeco/shared/hooks/useCommunityModelHub';
import {
  App,
  Button,
  ContentState,
  Descriptions,
  Drawer,
  Form,
  GlobalTagList,
  Grid,
  ListItemButton,
  Modal,
  Popover,
  Select,
  Tag,
  Typography,
  IconButton,
  useHighImpactConfirm
} from '@keeco/components/basic';
import { type ProColumns } from '@keeco/components/advanced/ProControls';
import { lazy, Suspense, useContext, useEffect, useMemo, useState, type MouseEvent } from 'react';
import { ArrowLeftRight, Box, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { TenantListToolbar } from './TenantListToolbar';
import { useDebouncedParam } from './agents/monitorControls';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  buildModelPriceTiersPayload,
  catalogPriceFormValues,
  DataProTable,
  ModelCatalogForm,
  modelSpecCatalogDefaults,
  normalizeInferencePricing,
  ProPageContainer,
  type ModelCatalogFormValues,
  type ModelCatalogProviderOption
} from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { TableActionGroup, useRemoteTableState } from '@keeco/components';
import { gatewayRequestTracesPath } from './gatewayRequestNavigation';
import {
  providersApi,
  type CatalogView,
  type DiscoveredProviderModel,
  type GrantView,
  type ModelProtocol,
  type ModelProtocolCapability,
  type ModelSource,
  type ModelSpecView,
  type UpdateCatalogRequest
} from '@keeco/shared/api';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { catalogFilters, modelDetailPath } from './modelDetailNavigation';
import { scopeCatalogRows } from './modelCatalogScope';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useAuth } from '@keeco/shared/auth';
import { resolveModelProviderLogo, type BrandLogoRecord } from '@keeco/shared/branding';
import {
  DEFAULT_MODEL_PRICE_DISPLAY_UNIT,
  DEFAULT_MODEL_PRICE_INPUT_UNIT,
  findModelReference,
  formatModelTokenPrice,
  formatTokenWindow,
  parseTokenWindow,
  type ModelPriceDisplayUnit
} from '@keeco/shared/domain';
import {
  useCatalogTable,
  useCatalogDefault,
  useSetCatalogDefault,
  useCreateGrant,
  useDeleteCatalog,
  useDeleteGrant,
  useGrants,
  useModelSpecs,
  useProviders,
  useUpdateCatalog
} from '@keeco/shared/hooks';
import './ModelProviderCells.css';
import './ModelsPage.css';

export { buildModelPriceTiersPayload, catalogPriceFormValues };

const ModelDetailPage = lazy(() => import('./ModelDetailPage'));

const { Text } = Typography;

type CatalogForm = ModelCatalogFormValues & {
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
};

interface ModelQueryForm {
  keyword?: string;
  providerId: string;
  status: CatalogView['status'] | 'all';
  modelSource: ModelSource | 'all';
}

interface CatalogModalState {
  open: boolean;
  record?: CatalogView;
}

export interface ProviderModelDraft {
  providerId: string;
  upstreamModelId: string;
  upstreamModelName: string;
  baseModelName: string;
  displayName: string;
  contextLength?: number;
}

export function providerModelDraftFromSearchParams(
  searchParams: URLSearchParams
): ProviderModelDraft | undefined {
  if (searchParams.get('create') !== 'provider-model') return undefined;
  const providerId = searchParams.get('provider')?.trim() ?? '';
  const upstreamModelId = searchParams.get('upstreamModelId')?.trim() ?? '';
  if (!providerId || !upstreamModelId) return undefined;

  const upstreamModelName = searchParams.get('upstreamModelName')?.trim() || upstreamModelId;
  const rawContextLength = searchParams.get('contextLength')?.trim() ?? '';
  const parsedContextLength = rawContextLength ? Number(rawContextLength) : Number.NaN;
  const contextLength =
    Number.isSafeInteger(parsedContextLength) && parsedContextLength >= 0
      ? parsedContextLength
      : undefined;

  return {
    providerId,
    upstreamModelId,
    upstreamModelName,
    baseModelName: upstreamModelName,
    displayName: upstreamModelName,
    ...(contextLength == null ? {} : { contextLength })
  };
}

export function matchProviderModelSpec(
  modelSpecs: readonly ModelSpecView[],
  draft: ProviderModelDraft
): ModelSpecView | undefined {
  const draftTokens = identifierTokens([
    draft.upstreamModelId,
    draft.upstreamModelName,
    draft.baseModelName,
    draft.displayName
  ]);
  const exactMatches = uniqueModelSpecMatches(modelSpecs, draftTokens);
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return undefined;

  const familyTokens = new Set(
    [...draftTokens]
      .map(stripChannelModelQualifier)
      .filter((token) => token && !draftTokens.has(token))
  );
  const familyMatches = uniqueModelSpecMatches(modelSpecs, familyTokens);
  return familyMatches.length === 1 ? familyMatches[0] : undefined;
}

export function providerModelCatalogDefaults(
  draft: ProviderModelDraft,
  spec?: ModelSpecView
): Partial<CatalogForm> {
  const assetDefaults = spec
    ? modelSpecCatalogDefaults(spec)
    : {
        modelSpecId: undefined,
        baseModelName: draft.baseModelName,
        name: draft.displayName,
        contextLength: draft.contextLength ?? ''
      };
  return {
    publicModelId: undefined,
    ...assetDefaults,
    providerId: draft.providerId,
    upstreamModelId: draft.upstreamModelId,
    upstreamModelName: draft.upstreamModelName
  };
}

function uniqueModelSpecMatches(
  modelSpecs: readonly ModelSpecView[],
  candidates: ReadonlySet<string>
) {
  if (candidates.size === 0) return [];
  return modelSpecs.filter((spec) => {
    const specTokens = identifierTokens([
      spec.id,
      spec.id.split('/').at(-1),
      spec.officialName,
      spec.baseModelName,
      spec.displayName
    ]);
    return [...specTokens].some((token) => candidates.has(token));
  });
}

function identifierTokens(values: Array<string | undefined>) {
  const tokens = new Set<string>();
  for (const value of values) {
    const normalized = normalizeModelIdentifier(value);
    if (normalized) tokens.add(normalized);
    const lastSegment = value?.split('/').at(-1);
    const normalizedLastSegment = normalizeModelIdentifier(lastSegment);
    if (normalizedLastSegment) tokens.add(normalizedLastSegment);
  }
  return tokens;
}

function normalizeModelIdentifier(value?: string) {
  return (value ?? '')
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
}

function stripChannelModelQualifier(value: string) {
  let result = value;
  while (/(?:-chat|-instruct|-latest|-completion|-completions)$/.test(result)) {
    result = result.replace(/(?:-chat|-instruct|-latest|-completion|-completions)$/, '');
  }
  return result;
}

const CLOSED_CATALOG_MODAL: CatalogModalState = { open: false };

export default function ModelsPage() {
  const [searchParams] = useSearchParams();
  const detailModelId = searchParams.get('id')?.trim();
  if (detailModelId) {
    return (
      <Suspense fallback={null}>
        <ModelDetailPage key={detailModelId} />
      </Suspense>
    );
  }
  return <ModelsCatalogPage />;
}

function ModelsCatalogPage() {
  const screens = Grid.useBreakpoint();
  const isNarrow = !screens.md;
  const isWide = Boolean(screens.xl);
  const { message } = App.useApp();
  const highImpact = useHighImpactConfirm();

  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { tid: routeTenantId } = useAdminRouteQuery();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tableState, setTableState] = useRemoteTableState({ defaultPageSize: 10 });
  const modelFilters = {
    status: ['enabled', 'disabled'].includes(searchParams.get('status') ?? '')
      ? (searchParams.get('status') as CatalogView['status'])
      : ('all' as const),
    modelSource: ['open', 'closed', 'unknown'].includes(searchParams.get('modelSource') ?? '')
      ? (searchParams.get('modelSource') as ModelSource)
      : ('all' as const)
  };
  const kind = useContext(ManagementScopeContext)?.kind;
  const canSummarize = !isNarrow && kind !== 'personal' && kind !== 'team';
  const detailed = searchParams.has('details')
    ? searchParams.get('details') === '1'
    : Boolean(
        searchParams.get('provider') ||
        modelFilters.modelSource !== 'all' ||
        tableState.sort === 'contextLength'
      );
  const summary = canSummarize && !detailed;
  const { user } = useAuth();
  const currentTenantId = user?.tenantId;
  const catalogDefault = useCatalogDefault();
  const setCatalogDefault = useSetCatalogDefault();
  const grantsQuery = useGrants({ retry: false });
  const providersQuery = useProviders();
  useCommunityModelHub();
  const hasModelHub = useHostFeature('communityModelHub');

  const updateCatalog = useUpdateCatalog();
  const deleteCatalog = useDeleteCatalog();
  const createGrant = useCreateGrant();
  const deleteGrant = useDeleteGrant();

  const [catalogModal, setCatalogModal] = useState<CatalogModalState>(CLOSED_CATALOG_MODAL);
  const modelSpecsQuery = useModelSpecs({ enabled: hasModelHub && catalogModal.open });
  const [detailDrawerModelId, setDetailDrawerModelId] = useState<string>();
  const [checkingUpstreamModel, setCheckingUpstreamModel] = useState(false);
  const [grantToggleModelId, setGrantToggleModelId] = useState<string>();
  const [statusToggleModelId, setStatusToggleModelId] = useState<string>();
  const [priceDisplayUnit, setPriceDisplayUnit] = useState<ModelPriceDisplayUnit>(
    DEFAULT_MODEL_PRICE_DISPLAY_UNIT
  );
  const [catalogForm] = Form.useForm<CatalogForm>();

  const grants = grantsQuery.data ?? [];
  const providers = providersQuery.data ?? [];
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const tenantGrantsByCatalogId = useMemo(() => {
    const result = new Map<string, GrantView>();
    for (const grant of grants) {
      if (grant.scope !== 'tenant' || grant.status !== 'enabled') continue;
      if (currentTenantId && grant.subjectId !== currentTenantId) continue;
      result.set(grant.modelCatalogId, grant);
    }
    return result;
  }, [grants, currentTenantId]);
  const providerFilter = searchParams.get('provider') ?? 'all';
  const selectedProviderFilter =
    providerFilter === 'all' || providers.some((p) => p.id === providerFilter)
      ? providerFilter
      : 'all';
  const activeProvider =
    selectedProviderFilter === 'all'
      ? undefined
      : providers.find((p) => p.id === selectedProviderFilter);
  const catalogTableQuery = useCatalogTable({
    ...tableState,
    providerId: selectedProviderFilter === 'all' ? undefined : selectedProviderFilter,
    status: modelFilters.status === 'all' ? undefined : modelFilters.status,
    modelSource: modelFilters.modelSource === 'all' ? undefined : modelFilters.modelSource
  });
  const tableCatalog = catalogTableQuery.data?.data ?? [];
  const scopedCatalog = scopeCatalogRows(tableCatalog, routeTenantId, currentTenantId);
  const crossTenantScope = Boolean(
    routeTenantId && currentTenantId && routeTenantId !== currentTenantId
  );
  const catalogTotal =
    crossTenantScope && tableCatalog.length > 0 && scopedCatalog.length === 0
      ? 0
      : (catalogTableQuery.data?.pagination?.total ?? tableCatalog.length);

  const providerName = (id: string) => providersById.get(id)?.name ?? id.slice(0, 8);
  const providerLogo = (id: string) => {
    const provider = providersById.get(id);
    return resolveModelProviderLogo(provider?.name, provider?.baseUrl, id);
  };

  const providerFilterOptions = useMemo(
    () => [
      { label: '全部供应商', value: 'all', searchLabel: '全部供应商' },
      ...providers.map((p) => ({
        label: (
          <ProviderOptionLabel
            name={p.name}
            logo={resolveModelProviderLogo(p.name, p.baseUrl, p.id)}
          />
        ),
        value: p.id,
        baseUrl: p.baseUrl,
        searchLabel: `${p.providerKey} ${p.name} ${p.baseUrl}`
      }))
    ],
    [providers]
  );
  const catalogProviderOptions = useMemo<ModelCatalogProviderOption[]>(
    () =>
      providers.map((p) => ({
        label: (
          <ProviderOptionLabel
            name={p.name}
            logo={resolveModelProviderLogo(p.name, p.baseUrl, p.id)}
          />
        ),
        value: p.id,
        searchLabel: `${p.providerKey} ${p.name} ${p.baseUrl}`
      })),
    [providers]
  );

  const catalogReference = (record: CatalogView) =>
    findModelReference({
      modelId: record.modelId,
      upstreamModelId: record.upstreamModelId,
      ...assetLocalization({ ...record, name: record.name ?? record.displayName }),
      providerName: providerName(record.providerId)
    });

  const handleSelectModelSpec = (spec?: ModelSpecView) => {
    if (!spec) return;
    // Protocol seed is owned by the route graph; list edit modal has no protocol section.
    message.success(`已选择平台标准模型 ${spec.baseModelName}`);
  };

  const applyModelQuery = (
    patch: Partial<Record<'q' | 'provider' | 'status' | 'modelSource', string | undefined>>
  ) => {
    const next = new URLSearchParams(searchParams);
    for (const key of ['q', 'provider', 'status', 'modelSource'] as const) {
      if (!(key in patch)) continue;
      const value = patch[key]?.trim();
      if (value) next.set(key, value);
      else next.delete(key);
    }
    next.delete('page');
    setSearchParams(next, { replace: true });
  };

  const [keywordDraft, setKeywordDraft] = useDebouncedParam(tableState.search ?? '', (q) =>
    applyModelQuery({ q })
  );
  const resetModelFilters = () => {
    setKeywordDraft('');
    const next = new URLSearchParams(searchParams);
    for (const key of ['provider', 'status', 'modelSource', 'q', 'page', 'sort', 'order'])
      next.delete(key);
    setSearchParams(next, { replace: true });
  };

  const filtersActive =
    Boolean(tableState.search) ||
    selectedProviderFilter !== 'all' ||
    modelFilters.status !== 'all' ||
    modelFilters.modelSource !== 'all';

  const openCreateCatalogPage = (draft?: ProviderModelDraft) => {
    const params = new URLSearchParams(catalogFilters(searchParams));
    if (draft) {
      params.set('create', 'provider-model');
      params.set('provider', draft.providerId);
      params.set('upstreamModelId', draft.upstreamModelId);
      if (draft.upstreamModelName) params.set('upstreamModelName', draft.upstreamModelName);
      if (draft.contextLength != null) params.set('contextLength', String(draft.contextLength));
    } else if (selectedProviderFilter !== 'all') {
      params.set('provider', selectedProviderFilter);
    }
    navigate(
      rebaseAdminHref(
        tenantRoute(
          routeTenantId || currentTenantId || '',
          'models/new',
          Object.fromEntries(params.entries())
        ),
        pathname
      )
    );
  };

  const openCreateCatalogModal = () => openCreateCatalogPage();

  useEffect(() => {
    const draft = providerModelDraftFromSearchParams(searchParams);
    if (!draft || providersQuery.isLoading || providersQuery.error) {
      return;
    }
    if (!providersById.has(draft.providerId)) {
      message.error('未找到对应供应商，请从供应商页面重新加载模型列表');
      const next = new URLSearchParams(searchParams);
      next.delete('create');
      next.delete('upstreamModelId');
      next.delete('upstreamModelName');
      next.delete('contextLength');
      next.delete('provider');
      setSearchParams(next, { replace: true });
      return;
    }
    const params = new URLSearchParams();
    params.set('create', 'provider-model');
    params.set('provider', draft.providerId);
    params.set('upstreamModelId', draft.upstreamModelId);
    if (draft.upstreamModelName) params.set('upstreamModelName', draft.upstreamModelName);
    if (draft.contextLength != null) params.set('contextLength', String(draft.contextLength));
    navigate(
      rebaseAdminHref(
        tenantRoute(
          routeTenantId || currentTenantId || '',
          'models/new',
          Object.fromEntries(params.entries())
        ),
        pathname
      ),
      {
        replace: true
      }
    );
  }, [
    currentTenantId,
    message,
    navigate,
    pathname,
    providersById,
    providersQuery.error,
    providersQuery.isLoading,
    routeTenantId,
    searchParams,
    setSearchParams
  ]);

  const openEditCatalogModal = (record: CatalogView) => {
    const reference = catalogReference(record);
    catalogForm.resetFields();
    catalogForm.setFieldsValue({
      publicModelId: reference?.defaultModelId,
      modelSpecId: record.modelSpecId ?? (hasModelHub ? reference?.id : undefined),
      providerId: record.providerId,
      upstreamModelId: catalogVisibleModelID(record),
      upstreamModelName: record.upstreamModelName,
      baseModelName: record.baseModelName,
      ...assetLocalization({ ...record, name: record.name ?? record.displayName }),
      modelVendor: record.modelVendor,
      modelTypes: record.modelTypes ?? [],
      capabilities: record.modelFeatures ?? [],
      protocolCapabilities: record.protocolCapabilities ?? {},
      webSearchEnabled: record.webSearchEnabled ?? true,
      inferencePricing: record.inferencePricing ?? {},
      maxOutputTokens: record.maxOutputTokens,
      contextLength: record.contextLength ?? '',
      modelSource: record.modelSource ?? 'unknown',
      ...catalogPriceFormValues(record)
    });
    setCatalogModal({ open: true, record });
  };

  const closeCatalogModal = () => {
    setCatalogModal(CLOSED_CATALOG_MODAL);
    catalogForm.resetFields();
    setCheckingUpstreamModel(false);
  };

  const handleCheckUpstreamModel = async () => {
    try {
      await catalogForm.validateFields(['providerId', 'upstreamModelId']);
      const providerID = catalogForm.getFieldValue('providerId');
      const upstreamModelID = catalogForm.getFieldValue('upstreamModelId')?.trim();
      setCheckingUpstreamModel(true);
      const response = await providersApi.discoverModels({ providerId: providerID });
      const upstreamModels = response.data ?? [];
      const exactMatch = upstreamModels.find(
        (model) => discoveredModelID(model) === upstreamModelID
      );
      if (exactMatch) {
        const currentUpstreamModelName = catalogForm.getFieldValue('upstreamModelName')?.trim();
        if (!currentUpstreamModelName) {
          catalogForm.setFieldValue('upstreamModelName', exactMatch.displayName || exactMatch.id);
        }
        if (catalogForm.getFieldValue('maxOutputTokens') == null && exactMatch.maxOutputTokens)
          catalogForm.setFieldValue('maxOutputTokens', exactMatch.maxOutputTokens);
        if (!catalogForm.getFieldValue('contextLength') && exactMatch.contextLength) {
          catalogForm.setFieldValue('contextLength', exactMatch.contextLength);
        }
        message.success(`已在上游模型列表中找到 ${upstreamModelID}`);
        return;
      }

      const displayNameMatch = upstreamModels.find(
        (model) => model.displayName?.trim() === upstreamModelID
      );
      if (displayNameMatch) {
        message.warning(`找到同名模型，但上游模型 ID 是 ${discoveredModelID(displayNameMatch)}`);
        return;
      }
      message.warning('未在上游模型列表中找到该 ID，仍可保存，请确认供应商支持该调用 ID');
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'errorFields' in err) {
        return;
      }
      message.error((err as Error).message || '上游模型校验失败');
    } finally {
      setCheckingUpstreamModel(false);
    }
  };

  const handleSaveCatalog = async () => {
    if (!catalogModal.record) return;
    let values: CatalogForm;
    try {
      await catalogForm.validateFields();
      // A host without the hub cannot render the asset selector. Keep its existing model binding.
      values = catalogForm.getFieldsValue(true);
    } catch {
      return;
    }
    const payload = buildCatalogPayload(values, catalogModal.record);
    if (!payload) return;
    try {
      await updateCatalog.mutateAsync({ id: catalogModal.record.id, body: payload });
      message.success('模型已更新');
      const { record } = catalogModal;
      closeCatalogModal();
      if (
        record.status === 'enabled' &&
        (record.nativeProtocols?.some(isGenerativeProtocolRouteProtocol) ||
          record.modelTypes.some((type) => type === 'text' || type === 'chat'))
      )
        await checkSavedChatModel(record.id, (text) => message.warning(text));
    } catch (err) {
      message.error((err as Error).message || '保存失败');
    }
  };

  const buildCatalogPayload = (
    values: CatalogForm,
    record: CatalogView
  ): UpdateCatalogRequest | null => {
    const tiersPayload = buildModelPriceTiersPayload(
      values.priceTiers,
      values.priceUnit ?? DEFAULT_MODEL_PRICE_INPUT_UNIT,
      record
    );
    if (!tiersPayload) {
      message.error('请至少配置一档价格，且输入、输出分段区间均需连续');
      return null;
    }
    const baseModelName =
      values.baseModelName?.trim() || localizedAsset(values, 'zh-CN').name.trim() || '';
    const modelIdentifier = values.upstreamModelId?.trim() || baseModelName;
    const upstreamModelName = values.upstreamModelName?.trim() || modelIdentifier;
    const displayName =
      localizedAsset(values, 'zh-CN').name.trim() || baseModelName || modelIdentifier;
    return {
      ...assetLocalization(values),
      webSearchEnabled: values.webSearchEnabled ?? record.webSearchEnabled ?? true,
      pricing: {
        ...record.pricing,
        ...tiersPayload,
        inferencePricing: normalizeInferencePricing(
          values.inferencePricing ?? record.inferencePricing
        )
      },
      providerId: values.providerId ?? '',
      modelSpecId: values.modelSpecId,
      upstreamModelId: modelIdentifier,
      upstreamModelName,
      baseModelName: baseModelName || modelIdentifier,
      displayName,
      modelVendor: values.modelVendor?.trim() || undefined,
      modelTypes: values.modelTypes ?? [],
      modelFeatures: values.capabilities ?? [],
      protocolCapabilities: capabilitiesForDeclaredProtocols(
        values.protocolCapabilities ?? record.protocolCapabilities
      ),
      maxOutputTokens: values.maxOutputTokens ?? null,
      contextLength: parseTokenWindow(values.contextLength) || undefined,
      modelSource: values.modelSource ?? 'unknown',
      status: record.status
    };
  };

  const handleDeleteCatalog = (record: CatalogView) => {
    const affectedGrants = grants.filter((grant) => grant.modelCatalogId === record.id);
    highImpact.confirm(
      {
        title: `删除模型 ${record.displayName}?`,
        okText: '确认删除',
        subject: record.displayName,
        impact: [
          '删除后该模型将不能再被实例网关解析，新建实例和网关调用都会失去该模型入口。',
          `将级联撤销授权：${affectedGrants.length} 条`
        ],
        recoverability: '该操作不可恢复。',
        auditNote: '删除记录将保留用于后续追踪。'
      },
      async () => {
        try {
          await deleteCatalog.mutateAsync(record.id);
          message.success('已删除');
        } catch (err) {
          message.error((err as Error).message || '删除失败');
        }
      }
    );
  };

  const handleToggleCatalogStatus = (record: CatalogView, checked: boolean) => {
    const nextStatus: CatalogView['status'] = checked ? 'enabled' : 'disabled';
    if (nextStatus === record.status) return;
    const action = nextStatus === 'enabled' ? '启用' : '停用';

    highImpact.confirm(
      {
        title: `${action}模型 ${record.displayName}?`,
        okText: `确认${action}`,
        tone: nextStatus === 'enabled' ? 'warning' : 'danger',
        subject: record.displayName,
        impact:
          nextStatus === 'enabled'
            ? '启用后，该模型可重新被授权用户调用。'
            : '停用后，该模型将暂时不能被网关解析。',
        recoverability:
          nextStatus === 'enabled'
            ? '可再次停用，不会修改模型配置。'
            : '不会删除模型配置，可重新启用。',
        auditNote: '状态变更将写入审计记录。'
      },
      async () => {
        setStatusToggleModelId(record.id);
        try {
          await updateCatalog.mutateAsync({
            id: record.id,
            body: { status: nextStatus }
          });
          message.success(nextStatus === 'enabled' ? '已启用' : '已停用');
        } catch (err) {
          message.error((err as Error).message || '状态更新失败');
        } finally {
          setStatusToggleModelId(undefined);
        }
      }
    );
  };

  const enableTenantGrant = async (record: CatalogView) => {
    if (!currentTenantId) {
      message.error('无法确定当前企业，请重新选择企业后重试。');
      return;
    }
    if (tenantGrantsByCatalogId.has(record.id)) return;
    setGrantToggleModelId(record.id);
    try {
      await createGrant.mutateAsync({
        modelCatalogId: record.id,
        scope: 'tenant',
        subjectId: currentTenantId
      });
      message.success('已设为全员可用');
    } catch (err) {
      message.error((err as Error).message || '设置失败');
    } finally {
      setGrantToggleModelId(undefined);
    }
  };

  const disableTenantGrant = (record: CatalogView, grant: GrantView) => {
    highImpact.confirm(
      {
        title: `关闭 ${record.displayName} 的全员可用权限？`,
        okText: '确认关闭',
        tone: 'warning',
        subject: record.displayName,
        impact: ['关闭后，企业成员将不再默认获得该模型的使用权限。', '已单独授权的成员不受影响。'],
        recoverability: '如需恢复，可在模型操作菜单中选择「开放企业全员」。',
        auditNote: '该变更会写入审计记录，便于追踪授权范围调整。'
      },
      async () => {
        setGrantToggleModelId(record.id);
        try {
          await deleteGrant.mutateAsync(grant.id);
          message.success('已关闭全员可用');
        } catch (err) {
          message.error((err as Error).message || '关闭失败');
          throw err;
        } finally {
          setGrantToggleModelId(undefined);
        }
      }
    );
  };

  const handleToggleTenantGrant = (record: CatalogView, checked: boolean) => {
    const grant = tenantGrantsByCatalogId.get(record.id);
    if (checked) {
      void enableTenantGrant(record);
      return;
    }
    if (grant) {
      disableTenantGrant(record, grant);
    }
  };

  const stopRowNavigate = (event: MouseEvent) => {
    event.stopPropagation();
  };

  const closeDetailDrawer = () => {
    setDetailDrawerModelId(undefined);
    if (searchParams.get('section')) {
      const next = new URLSearchParams(searchParams);
      next.delete('section');
      setSearchParams(next, { replace: true });
    }
  };

  const priceToggleLabel = priceDisplayUnit === '1m' ? '切换为千 Token' : '切换为百万 Token';
  const togglePriceUnit = () => setPriceDisplayUnit((current) => (current === '1m' ? '1k' : '1m'));
  const selectedOrder =
    tableState.order === 'asc' ? 'ascend' : tableState.order === 'desc' ? 'descend' : null;
  const singlePage = summary && tableState.page === 1 && catalogTotal <= tableState.pageSize;
  const grantLabel = (record: CatalogView) =>
    tenantGrantLabel({
      error: grantsQuery.error,
      loading: grantsQuery.isLoading,
      data: grantsQuery.data,
      summary,
      open: tenantGrantsByCatalogId.has(record.id)
    });
  const renderActions = (record: CatalogView) => (
    <span onClick={stopRowNavigate}>
      <TableActionGroup
        className="tenant-model-row-actions"
        maxVisible={summary ? 0 : 1}
        moreLabel="更多"
        actions={[
          {
            key: 'edit',
            label: '编辑',
            ariaLabel: '编辑',
            onClick: () => openEditCatalogModal(record)
          },
          {
            key: 'status',
            label: record.status === 'enabled' ? '停用' : '启用',
            ariaLabel: `${record.status === 'enabled' ? '停用' : '启用'} ${record.displayName}`,
            onClick: () => handleToggleCatalogStatus(record, record.status !== 'enabled')
          },
          {
            key: 'grant',
            label: tenantGrantsByCatalogId.has(record.id) ? '改为按授权' : '开放企业全员',
            ariaLabel: `${record.displayName} 企业全员`,
            disabled: Boolean(grantsQuery.error) || grantsQuery.isLoading || !currentTenantId,
            onClick: () => handleToggleTenantGrant(record, !tenantGrantsByCatalogId.has(record.id))
          },
          {
            key: 'view-requests',
            label: '查看请求',
            type: 'link',
            ariaLabel: `查看模型 ${record.displayName} 的网关请求`,
            onClick: () => {
              const tenantId = routeTenantId || currentTenantId;
              if (!tenantId) {
                message.warning('无法确定当前企业');
                return;
              }
              navigate(
                rebaseAdminHref(gatewayRequestTracesPath(tenantId, { model: record.id }), pathname)
              );
            }
          },
          {
            key: 'delete',
            label: '删除',
            ariaLabel: '删除',
            danger: true,
            onClick: () => handleDeleteCatalog(record)
          },
          {
            key: 'default',
            label: catalogDefault.data?.modelCatalogId === record.id ? '默认模型' : '设为默认',
            ariaLabel: `将 ${record.displayName} 设为模型库默认模型`,
            disabled:
              record.status !== 'enabled' ||
              setCatalogDefault.isPending ||
              catalogDefault.data?.modelCatalogId === record.id,
            onClick: async () => {
              try {
                await setCatalogDefault.mutateAsync(record.id);
                message.success('已设为模型库默认模型；已有个人选择不变');
              } catch (error) {
                message.error((error as Error).message || '设置失败');
              }
            }
          }
        ]}
      />
    </span>
  );
  const modelColumns: ProColumns<CatalogView>[] = [
    {
      title: '模型',
      dataIndex: 'displayName',
      key: 'displayName',
      search: false,
      sorter: true,
      sortOrder: tableState.sort === 'displayName' ? selectedOrder : null,
      fixed: isWide && !summary ? 'left' : undefined,
      width: isNarrow ? undefined : summary ? '27.3%' : '20%',
      render: (_dom, record) => {
        const logo = providerLogo(record.providerId);
        return (
          <div className="model-display-cell">
            <ListItemButton
              variant="row"
              className="model-name"
              title={record.displayName}
              onClick={(event) => {
                event.stopPropagation();
                navigate(
                  rebaseAdminHref(
                    modelDetailPath(
                      routeTenantId || currentTenantId || '',
                      record.id,
                      searchParams
                    ),
                    pathname
                  )
                );
              }}
            >
              <span className="model-display-title">
                {logo ? <BrandLogoAvatar logo={logo} size={19} /> : <Box size={19} aria-hidden />}
                <span>{record.displayName}</span>
              </span>
            </ListItemButton>
            <div className="model-identifiers" onClick={stopRowNavigate}>
              <Text
                type="secondary"
                copyable={{ text: record.modelId }}
                ellipsis={{ tooltip: record.modelId }}
              >
                {record.modelId}
              </Text>
              {catalogDefault.data?.modelCatalogId === record.id && (
                <Tag bordered={false}>默认模型</Tag>
              )}
            </div>
            {isNarrow ? (
              <div className="model-row-facts">
                <span>
                  {providerName(record.providerId)} · {modelCapabilityText(record)}
                </span>
                <span>
                  {formatModelContextWindow(record.contextLength) || '—'} Token ·{' '}
                  {grantLabel(record)}
                </span>
                <ModelPriceCell record={record} priceDisplayUnit={priceDisplayUnit} summaryOnly />
              </div>
            ) : null}
          </div>
        );
      }
    },
    {
      title: '供应商',
      dataIndex: 'providerId',
      key: 'providerId',
      search: false,
      width: summary ? '18.75%' : '11%',
      responsive: ['md'],
      render: (_dom, record) =>
        providersById.has(record.providerId) ? (
          <Link
            className="model-provider-link"
            to={rebaseAdminHref(
              tenantRoute(routeTenantId || currentTenantId || '', 'endpoints', {
                provider: record.providerId
              }),
              pathname
            )}
            onClick={stopRowNavigate}
          >
            {providerName(record.providerId)}
          </Link>
        ) : (
          providerName(record.providerId)
        )
    },
    {
      title: '能力',
      dataIndex: 'modelFeatures',
      key: 'capabilities',
      width: summary ? '18.25%' : undefined,
      search: false,
      responsive: ['md'],
      render: (_dom, record) =>
        summary ? (
          modelCapabilityText(record) || '—'
        ) : (
          <GlobalTagList tags={modelDisplayTags(record)} max={4} size="small" />
        )
    },
    {
      title: '上下文',
      dataIndex: 'contextLength',
      key: 'contextLength',
      hideInTable: summary,
      search: false,
      sorter: true,
      sortOrder: tableState.sort === 'contextLength' ? selectedOrder : null,
      responsive: ['md'],
      render: (_dom, record) => (
        <Text className="model-nowrap">
          {formatModelContextWindow(record.contextLength)
            ? `${formatModelContextWindow(record.contextLength)} Token`
            : '—'}
        </Text>
      )
    },
    {
      title: (
        <span className="model-price-unit-toggle">
          Token 价格
          <IconButton
            size="small"
            label={priceToggleLabel}
            icon={<ArrowLeftRight size={14} aria-hidden />}
            onClick={togglePriceUnit}
          />
        </span>
      ),
      key: 'pricing',
      hideInTable: summary,
      search: false,
      responsive: ['md'],
      render: (_dom, record) => (
        <ModelPriceCell record={record} priceDisplayUnit={priceDisplayUnit} />
      )
    },
    {
      title: '企业全员',
      key: 'tenantGrant',
      width: summary ? '16.8%' : undefined,
      search: false,
      responsive: ['md'],
      render: (_dom, record) => (
        <span aria-busy={grantToggleModelId === record.id}>{grantLabel(record)}</span>
      )
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      search: false,
      sorter: true,
      sortOrder: tableState.sort === 'status' ? selectedOrder : null,
      width: isNarrow || summary ? undefined : '8%',
      render: (_dom, record) => {
        const enabled = record.status === 'enabled';
        return (
          <div className="model-status-cell">
            <Tag
              variant="filled"
              className="tenant-list-badge"
              data-tone={enabled ? 'success' : 'default'}
              aria-label={`${record.displayName} 状态`}
              aria-busy={statusToggleModelId === record.id}
            >
              {enabled ? '启用' : '停用'}
            </Tag>
            {summary && renderActions(record)}
          </div>
        );
      }
    },
    {
      title: '操作',
      key: 'actions',
      hideInTable: summary,
      valueType: 'option',
      search: false,
      fixed: isWide ? 'right' : undefined,
      ...(isNarrow ? {} : { width: '10%' }),
      render: (_dom, record) => renderActions(record)
    }
  ];

  const priceUnit = (
    <span className="model-price-unit-toggle">
      <Text type="secondary">价格 / {priceDisplayUnit === '1m' ? '百万 Token' : '千 Token'}</Text>
      <Button
        type="text"
        onClick={() => setPriceDisplayUnit((current) => (current === '1m' ? '1k' : '1m'))}
      >
        {priceDisplayUnit === '1m' ? '切换为千 Token' : '切换为百万 Token'}
      </Button>
    </span>
  );

  return (
    <ProPageContainer
      surface="admin"
      className="tenant-models-page"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
    >
      {highImpact.node}
      <div className="tenant-models-body">
        <PageHeader
          title="模型"
          description="管理企业可调用的渠道模型、价格、协议路由与全员可用范围。"
          actions={
            <IconButton
              label="刷新"
              icon={<RefreshCw size={16} aria-hidden />}
              loading={catalogTableQuery.isFetching}
              onClick={() => void catalogTableQuery.refetch()}
            />
          }
          primaryAction={
            <Button type="primary" onClick={openCreateCatalogModal}>
              新增模型
            </Button>
          }
        />
        <PagePanel aria-label="模型列表" flush>
          <TenantListToolbar
            label="模型状态"
            value={modelFilters.status}
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'enabled', label: '启用' },
              { value: 'disabled', label: '停用' }
            ]}
            onChange={(value) => applyModelQuery({ status: value === 'all' ? undefined : value })}
            search={{
              placeholder: '搜索模型',
              'aria-label': '搜索名称、调用标识或供应商',
              value: keywordDraft,
              onChange: setKeywordDraft
            }}
            onReset={filtersActive ? resetModelFilters : undefined}
          >
            {canSummarize && (
              <IconButton
                label={detailed ? '收起筛选与明细' : '筛选与明细'}
                active={detailed}
                aria-expanded={detailed}
                icon={<SlidersHorizontal size={16} />}
                onClick={() => {
                  const next = new URLSearchParams(searchParams);
                  next.set('details', detailed ? '0' : '1');
                  setSearchParams(next, { replace: true });
                }}
              />
            )}
            {!summary && (
              <>
                <Select
                  key="provider"
                  className="tenant-models-filter tenant-models-filter-provider"
                  aria-label="供应商"
                  value={selectedProviderFilter}
                  options={providerFilterOptions}
                  showSearch
                  optionFilterProp="searchLabel"
                  onChange={(value) =>
                    applyModelQuery({ provider: value === 'all' ? undefined : value })
                  }
                />
                <Select
                  key="source"
                  className="tenant-models-filter tenant-models-filter-source"
                  aria-label="来源"
                  value={modelFilters.modelSource}
                  options={[
                    { value: 'all', label: '全部来源' },
                    { value: 'open', label: '开源' },
                    { value: 'closed', label: '闭源' },
                    { value: 'unknown', label: '未知' }
                  ]}
                  onChange={(value) =>
                    applyModelQuery({ modelSource: value === 'all' ? undefined : value })
                  }
                />
                {isNarrow && (
                  <Button key="unit" onClick={togglePriceUnit}>
                    {priceToggleLabel}
                  </Button>
                )}
              </>
            )}
          </TenantListToolbar>
          <DataProTable<CatalogView, ModelQueryForm>
            rowKey="id"
            className={summary ? 'tenant-models-table model-summary' : 'tenant-models-table'}
            tableLayout={summary ? 'fixed' : 'auto'}
            scroll={summary ? { x: 720 } : undefined}
            cardBordered={false}
            columns={modelColumns}
            dataSource={catalogTableQuery.error ? [] : scopedCatalog}
            loading={catalogTableQuery.isLoading}
            columnsStateKey="tenant-model-catalog-protable-v2"
            loadError={
              catalogTableQuery.error
                ? {
                    message: '模型列表加载失败',
                    onRetry: () => {
                      void catalogTableQuery.refetch();
                    }
                  }
                : null
            }
            onRow={(record) => ({
              onClick: () => setDetailDrawerModelId(record.id),
              style: { cursor: 'pointer' }
            })}
            search={false}
            options={false}
            toolBarRender={false}
            pagination={
              singlePage
                ? false
                : {
                    current: catalogTableQuery.data?.pagination?.current ?? tableState.page,
                    pageSize: catalogTableQuery.data?.pagination?.pageSize ?? tableState.pageSize,
                    total: catalogTotal
                  }
            }
            onChange={(pagination, _filters, sorter) => {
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
              emptyText: crossTenantScope ? (
                '当前管理范围暂无模型'
              ) : filtersActive ? (
                <ContentState
                  title="没有匹配的模型"
                  description={
                    activeProvider ? `${activeProvider.name} 下没有符合条件的模型。` : undefined
                  }
                  actions={<Button onClick={resetModelFilters}>清除筛选</Button>}
                />
              ) : providersQuery.isSuccess && !providers.length ? (
                <ContentState
                  title="尚未接入供应商"
                  description="先配置上游服务地址和凭据，再添加模型并授权给成员。"
                  actions={
                    <Button
                      type="primary"
                      onClick={() =>
                        navigate(
                          rebaseAdminHref(
                            tenantRoute(routeTenantId || currentTenantId || '', 'endpoints'),
                            pathname
                          )
                        )
                      }
                    >
                      接入供应商
                    </Button>
                  }
                />
              ) : (
                <ContentState
                  title="还没有模型"
                  description="从已接入的供应商添加模型后，即可授权给成员使用。"
                  actions={
                    <Button type="primary" onClick={openCreateCatalogModal}>
                      新增模型
                    </Button>
                  }
                />
              )
            }}
          />
          {singlePage && !catalogTableQuery.error && scopedCatalog.length > 0 && (
            <div className="enterprise-record-count">当前显示 {scopedCatalog.length} 条记录</div>
          )}
        </PagePanel>
      </div>

      <Modal
        title="编辑渠道模型"
        open={catalogModal.open}
        overlaySize="full"
        className="admin-form-modal"
        onCancel={closeCatalogModal}
        onOk={handleSaveCatalog}
        confirmLoading={updateCatalog.isPending}
        okText="保存"
        cancelText="取消"
        destroyOnHidden
      >
        <ModelCatalogForm<CatalogForm>
          form={catalogForm}
          priceMode="tiers"
          pricingSource={catalogModal.record}
          providerOptions={catalogProviderOptions}
          modelSpecsQuery={modelSpecsQuery}
          providerPlaceholder="先在「供应商」中接入"
          configSubtitle="选择供应商，并填写该渠道实际接受的模型 ID 与名称。"
          checkingModel={checkingUpstreamModel}
          onCheckModel={handleCheckUpstreamModel}
          onModelSpecChange={(_modelSpecId, spec) => handleSelectModelSpec(spec)}
          extraConfigFields={!hasModelHub && <AssetLocalizationFields layout="model" />}
          sections={hasModelHub ? ['asset', 'channel', 'pricing'] : ['channel', 'pricing']}
        />
      </Modal>

      <Drawer
        title="模型详情"
        overlaySize="wide"
        open={Boolean(detailDrawerModelId)}
        onClose={closeDetailDrawer}
        destroyOnHidden
      >
        {detailDrawerModelId ? (
          <Suspense fallback={null}>
            <ModelDetailPage
              key={detailDrawerModelId}
              modelId={detailDrawerModelId}
              onExit={closeDetailDrawer}
            />
          </Suspense>
        ) : null}
      </Drawer>
    </ProPageContainer>
  );
}

export function capabilitiesForDeclaredProtocols(
  capabilities: CatalogForm['protocolCapabilities'],
  declared?: readonly ModelProtocol[]
): Partial<Record<ModelProtocol, ModelProtocolCapability>> {
  const result: Partial<Record<ModelProtocol, ModelProtocolCapability>> = {};
  const protocols =
    declared && declared.length > 0
      ? declared
      : (Object.keys(capabilities ?? {}) as ModelProtocol[]);
  for (const protocol of protocols) {
    const plugin = capabilities?.[protocol];
    if (!plugin) continue;
    const normalized = {
      ...plugin,
      evidence: plugin.evidence?.trim() || undefined
    };
    if (Object.values(normalized).some((value) => value !== undefined)) {
      result[protocol] = normalized;
    }
  }
  return result;
}

function catalogVisibleModelID(record: Pick<CatalogView, 'modelId' | 'upstreamModelId'>) {
  return record.upstreamModelId.trim() || record.modelId;
}

function discoveredModelID(model: DiscoveredProviderModel) {
  return (model.id || model.displayName || '').trim();
}

function formatBoundRange(
  min: number | null | undefined,
  max: number | null | undefined,
  inclusive: boolean
) {
  const start = Number(min || 0).toLocaleString('zh-CN');
  const end = max == null ? '不限' : Number(max).toLocaleString('zh-CN');
  return inclusive ? `[${start}, ${end}]` : `[${start}, ${end})`;
}

function formatModelContextWindow(tokens?: string | number) {
  return formatTokenWindow(tokens);
}

function modelDisplayTags(record: CatalogView) {
  const nonSourceTagRefs = record.tagRefs?.filter(
    (tag) => tag.type !== 'source' && tag.type !== 'context'
  );
  if (nonSourceTagRefs?.length) {
    return nonSourceTagRefs;
  }
  return catalogCapabilityLabels(record);
}

function ProviderOptionLabel({ name, logo }: { name: string; logo?: BrandLogoRecord }) {
  return (
    <span className="admin-provider-option-label">
      <BrandLogoAvatar
        logo={logo}
        label={name}
        className="admin-brand-logo admin-brand-logo-xs"
        imgClassName="admin-brand-logo-img"
        fallbackClassName="admin-brand-logo-fallback"
      />
      <span>{name}</span>
    </span>
  );
}

function modelCapabilityText(record: CatalogView) {
  return catalogCapabilityLabels(record).join(' · ');
}

function tenantGrantLabel(state: {
  error?: { status?: number } | null;
  loading: boolean;
  data: unknown;
  summary: boolean;
  open: boolean;
}) {
  if (state.error?.status === 403) return '无权查看';
  if (state.error) return '读取失败';
  if (state.loading || !state.data) return '读取中';
  if (state.summary) return state.open ? '可用' : '未开放';
  return state.open ? '开放' : '按授权';
}

function ModelPriceCell({
  record,
  priceDisplayUnit,
  summaryOnly
}: {
  record: CatalogView;
  priceDisplayUnit: ModelPriceDisplayUnit;
  summaryOnly?: boolean;
}) {
  const tiers = record.priceTiers?.length
    ? record.priceTiers
    : [
        {
          minInputTokens: 0,
          maxInputTokens: null,
          minOutputTokens: 0,
          maxOutputTokens: null,
          inputPricePer1k: record.inputPricePer1k,
          outputPricePer1k: record.outputPricePer1k,
          reasoningOutputPricePer1k: record.reasoningOutputPricePer1k,
          imageOutputPricePer1k: record.imageOutputPricePer1k,
          implicitCacheHitPricePer1k: record.implicitCacheHitPricePer1k,
          explicitCacheReadPricePer1k: record.explicitCacheReadPricePer1k,
          cacheCreationPricePer1k: record.cacheCreationPricePer1k
        }
      ];
  const minorPer1k = (current: number | undefined, legacy?: number) =>
    current === undefined || current === null ? legacy : Number(current) * 100;
  const money = (
    current: number | undefined,
    legacy: number | undefined,
    currency: CatalogView['priceCurrency']
  ) => formatModelTokenPrice(minorPer1k(current, legacy), currency, priceDisplayUnit);
  const primary = tiers[0];
  const primaryRows = [
    {
      label: '输入',
      value: `${money(
        primary?.inputPricePer1k ?? record.inputPricePer1k,
        record.inputPriceCentsPer1k,
        record.inputPriceCurrency ?? record.priceCurrency
      )}${tiers.length > 1 ? ' 起' : ''}`
    },
    {
      label: '输出',
      value: money(
        primary?.outputPricePer1k ?? record.outputPricePer1k,
        record.outputPriceCentsPer1k,
        record.outputPriceCurrency ?? record.priceCurrency
      )
    }
  ];
  if (summaryOnly) {
    return primaryRows.map((row) => (
      <span key={row.label}>
        {row.label} {row.value}
      </span>
    ));
  }
  const detailRows = tiers.flatMap((tier, index) => {
    const prefix = tiers.length > 1 ? `第 ${index + 1} 档 ` : '';
    return [
      {
        label: `${prefix}输入区间`,
        value: formatBoundRange(tier.minInputTokens, tier.maxInputTokens, false)
      },
      {
        label: `${prefix}输出区间`,
        value: formatBoundRange(tier.minOutputTokens ?? 0, tier.maxOutputTokens, true)
      },
      {
        label: `${prefix}输入`,
        value: money(
          tier.inputPricePer1k ?? record.inputPricePer1k,
          record.inputPriceCentsPer1k,
          record.inputPriceCurrency ?? record.priceCurrency
        )
      },
      {
        label: `${prefix}输出`,
        value: money(
          tier.outputPricePer1k ?? record.outputPricePer1k,
          record.outputPriceCentsPer1k,
          record.outputPriceCurrency ?? record.priceCurrency
        )
      },
      {
        label: `${prefix}推理输出`,
        value: money(
          tier.reasoningOutputPricePer1k ?? record.reasoningOutputPricePer1k,
          undefined,
          record.outputPriceCurrency ?? record.priceCurrency
        )
      },
      {
        label: `${prefix}图片输出`,
        value: money(
          tier.imageOutputPricePer1k ?? record.imageOutputPricePer1k,
          undefined,
          record.outputPriceCurrency ?? record.priceCurrency
        )
      },
      {
        label: `${prefix}隐式缓存命中`,
        value: money(
          tier.implicitCacheHitPricePer1k ?? record.implicitCacheHitPricePer1k,
          record.implicitCacheHitPriceCentsPer1k,
          record.cachePriceCurrency ?? record.priceCurrency
        )
      },
      {
        label: `${prefix}显式缓存读取`,
        value: money(
          tier.explicitCacheReadPricePer1k ?? record.explicitCacheReadPricePer1k,
          record.explicitCacheReadPriceCentsPer1k,
          record.cachePriceCurrency ?? record.priceCurrency
        )
      },
      {
        label: `${prefix}缓存创建`,
        value: money(
          tier.cacheCreationPricePer1k ?? record.cacheCreationPricePer1k,
          record.explicitCacheCreate5mPriceCentsPer1k,
          record.cachePriceCurrency ?? record.priceCurrency
        )
      }
    ];
  });
  return (
    <div className="model-price-cell">
      {primaryRows.map((row) => (
        <div key={row.label} className="model-price-row">
          <Text type="secondary">{row.label}</Text>
          <Text>{row.value}</Text>
        </div>
      ))}
      <Popover
        trigger="click"
        placement="leftTop"
        title="价格详情"
        classNames={{ root: 'model-price-popover' }}
        styles={{
          root: { width: 320, maxWidth: 'calc(100vw - 24px)' },
          container: { maxHeight: 'calc(100vh - 24px)', overflowY: 'auto' }
        }}
        getPopupContainer={() => document.body}
        destroyOnHidden
        content={
          <Descriptions size="small" column={1} colon={false} style={{ width: '100%' }}>
            {detailRows.map((row) => (
              <Descriptions.Item key={row.label} label={row.label}>
                {row.value}
              </Descriptions.Item>
            ))}
            {record.maxOutputTokens != null ? (
              <Descriptions.Item label="最大输出">
                {formatModelContextWindow(record.maxOutputTokens)} Tokens
              </Descriptions.Item>
            ) : null}
          </Descriptions>
        }
      >
        {/* 拦住冒泡：价格详情只开本悬浮框，不触发行点击打开的详情抽屉。 */}
        <Button
          type="link"
          size="small"
          inline
          aria-label="价格详情"
          style={{ width: 'fit-content' }}
          onClick={(event) => event.stopPropagation()}
        >
          价格详情
        </Button>
      </Popover>
    </div>
  );
}

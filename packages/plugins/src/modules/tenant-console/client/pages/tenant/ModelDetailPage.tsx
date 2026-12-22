import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { AssetLocalizationFields } from '@keeco/components/advanced/AssetLocalizationFields';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { checkSavedChatModel } from '@keeco/shared/modelReadiness';
import { catalogCapabilityLabels, modelTypeLabel } from '@keeco/shared/modelConfiguration';
import { ModelVideoJobs } from './ModelVideoJobs';
import { formatRangeBound } from './range-bound';
import { EnterpriseResult } from './EnterpriseResult';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { modelResourceConfirmation } from './modelResourceConfirmation';
import { ModelDetailShortcut, ModelInfoPanel } from './ModelInfoPanel';
import {
  isGenerativeProtocolRouteProtocol,
  protocolRouteProtocolLabel
} from '@keeco/shared/domain/protocolRouteGraph';
import { useManagementDraft, useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { localizedAsset, assetLocalization } from '@keeco/contracts';
import { useCommunityModelHub } from '@keeco/shared/hooks/useCommunityModelHub';
import {
  Alert,
  App,
  Button,
  Disclosure,
  Drawer,
  Form,
  InlineTabs,
  Modal,
  QueryState,
  Select,
  Space,
  Tag,
  UnitInputNumber,
  Tooltip,
  Typography,
  useHighImpactConfirm
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Box, ExternalLink } from 'lucide-react';
import { useContext, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  apiProblemCode,
  providersApi,
  type CatalogView,
  type InferencePrice,
  type ModelPriceTier,
  type ModelProtocol,
  type ModelProtocolCapability,
  type ModelSpecView,
  type PriceCurrency,
  type ProtocolRouteEdge,
  type ProtocolRouteGraph,
  type ProtocolRouteGraphVerifyResult,
  type ProtocolRouteStrategy,
  type UpdateCatalogRequest
} from '@keeco/shared/api';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { modelCatalogPath } from './modelDetailNavigation';
import { useAuth, useCan } from '@keeco/shared/auth';
import { resolveModelProviderLogo } from '@keeco/shared/branding';
import {
  DEFAULT_MODEL_PRICE_DISPLAY_UNIT,
  DEFAULT_MODEL_PRICE_INPUT_UNIT,
  MEDIA_INFERENCE_INTERFACES,
  editedProtocolRouteGraph,
  findModelReference,
  formatModelTokenPrice,
  formatTokenWindow,
  hasOpenProtocolRoute,
  modelReferenceContextLengthLabel,
  modelReferenceStatusLabel,
  normalizeProtocolRouteProtocol,
  parseTokenWindow,
  protocolRouteStrategyLabel,
  validateProtocolRouteGraph,
  type ModelPriceDisplayUnit
} from '@keeco/shared/domain';
import {
  useCatalog,
  useGrantedCatalogModel,
  useGrants,
  useModelSpecs,
  useProtocolRouteGraph,
  useProviderRoutes,
  useProviders,
  useUpdateCatalog,
  useUpdateProtocolRouteGraph,
  useVerifyProtocolRouteGraph
} from '@keeco/shared/hooks';
import {
  ModelCatalogForm,
  ProPageContainer,
  ProtocolRouteTableEditor,
  modelSpecCatalogDefaults,
  protocolRouteGraphEdgesEqual,
  type ModelCatalogFormSection,
  type ModelCatalogFormValues,
  type ModelCatalogProviderOption,
  type ProtocolRouteFilterState
} from '@keeco/components/advanced';
import { normalizeInferencePricing } from '@keeco/components/advanced';
import { DataProDetail } from '@keeco/components/advanced/DataProDetail';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import {
  buildModelPriceTiersPayload,
  capabilitiesForDeclaredProtocols,
  catalogPriceFormValues
} from './ModelsPage';
import './ModelDetailPage.css';
import './ModelEditorActions.css';
import { gatewayRequestTracesPath } from './gatewayRequestNavigation';
import { rebaseAdminHref, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';

const { Text } = Typography;

const PRICE_CURRENCY_LABELS: Record<PriceCurrency, { name: string; unit: string }> = {
  CNY: { name: '人民币', unit: '元' },
  USD: { name: '美元', unit: '$' }
};

const DETAIL_SECTIONS = ['info', 'protocol', 'price', 'videos'] as const;
type DetailSection = (typeof DETAIL_SECTIONS)[number];

function isDetailSection(value: string): value is DetailSection {
  return (DETAIL_SECTIONS as readonly string[]).includes(value);
}

function formatPriceSectionLabel(record: CatalogView): string {
  const currencies = new Set([
    record.inputPriceCurrency ?? record.priceCurrency,
    record.outputPriceCurrency ?? record.priceCurrency,
    record.cachePriceCurrency ?? record.priceCurrency
  ]);
  return Array.from(currencies)
    .map((currency) => {
      const info = PRICE_CURRENCY_LABELS[currency];
      return info ? `${info.name} ${currency} · ${info.unit}` : currency || '—';
    })
    .join(' / ');
}

type CatalogForm = ModelCatalogFormValues & {
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
};

export interface ModelDetailPageProps {
  /** 抽屉模式：详情目标来自表格行状态而非 URL 的 id。 */
  modelId?: string;
  /** 抽屉模式：用关闭抽屉替代页内「返回列表」导航。 */
  onExit?: () => void;
}

export default function ModelDetailPage({
  modelId: modelIdProp,
  onExit
}: ModelDetailPageProps = {}) {
  const { tid: routeTenantId, section } = useAdminRouteQuery();
  const [searchParams, setSearchParams] = useSearchParams();
  const modelId = modelIdProp ?? searchParams.get('id')?.trim() ?? '';
  const { user } = useAuth();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const scope = useContext(ManagementScopeContext);
  const canViewRequests = useCan('usage.viewAll');
  const { message } = App.useApp();
  const highImpact = useHighImpactConfirm();
  const [disableId, setDisableId] = useState<string>();

  const tenantId = routeTenantId || user?.tenantId || '';

  const activeSection: DetailSection = isDetailSection(section) ? section : 'info';

  const handleSectionChange = (key: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('section', key);
    setSearchParams(next, { replace: true });
  };

  const catalogQuery = useCatalog({ retry: false });
  const grantedOnly =
    Boolean(scope?.tenantId && modelId) &&
    catalogQuery.error?.status === 403 &&
    apiProblemCode(catalogQuery.error) === 'modelhub_unauthorized';
  const grantedQuery = useGrantedCatalogModel(scope?.tenantId ?? '', modelId, grantedOnly);
  const detailQuery = grantedOnly ? grantedQuery : catalogQuery;
  const managedModel = !catalogQuery.error
    ? catalogQuery.data?.find((item) => item.id === modelId && item.tenantId === tenantId)
    : undefined;
  const model =
    grantedOnly && !grantedQuery.error ? (grantedQuery.data ?? undefined) : managedModel;
  const canManage = Boolean(managedModel);
  const providersQuery = useProviders({ enabled: canManage });
  const { revision: modelHubRevision } = useCommunityModelHub();
  const hasModelHub = useHostFeature('communityModelHub');
  const modelSpecsQuery = useModelSpecs({ enabled: hasModelHub && canManage });
  const grantsQuery = useGrants({ enabled: Boolean(model), retry: false });
  const routesQuery = useProviderRoutes(canManage ? modelId : undefined);
  const protocolRouteGraphQuery = useProtocolRouteGraph(canManage ? modelId : undefined);
  const updateCatalog = useUpdateCatalog();
  const updateProtocolRouteGraph = useUpdateProtocolRouteGraph(modelId || 'none');
  const verifyProtocolRouteGraph = useVerifyProtocolRouteGraph(modelId || 'none');

  const [editSection, setEditSection] = useState<ModelCatalogFormSection[] | null>(null);
  const [checkingUpstreamModel, setCheckingUpstreamModel] = useState(false);
  const [routeVerifyResult, setRouteVerifyResult] = useState<ProtocolRouteGraphVerifyResult | null>(
    null
  );
  const [showRouteResult, setShowRouteResult] = useState(false);
  const [verifyUnavailable, setVerifyUnavailable] = useState(false);
  const verifyGenerationRef = useRef(0);
  const [draftGraph, setDraftGraph] = useState<ProtocolRouteGraph | null>(null);
  // 协议路由表格的视图筛选（入口/上游/策略），不影响图数据本身。
  const [routeFilters, setRouteFilters] = useState<ProtocolRouteFilterState>({});
  const [priceDisplayUnit, setPriceDisplayUnit] = useState<ModelPriceDisplayUnit>(
    DEFAULT_MODEL_PRICE_DISPLAY_UNIT
  );
  const [catalogForm] = Form.useForm<CatalogForm>();
  const assetExtras = useRef<HTMLDetailsElement>(null);

  const catalogDraft = useManagementFormDraft(
    canManage && Boolean(editSection),
    updateCatalog.isPending
  );
  const savedGraph = protocolRouteGraphQuery.data;
  const routeGraph = draftGraph ?? savedGraph;
  const draftRouteEdges = routeGraph?.edges ?? [];
  const routeGraphDirty =
    !!draftGraph &&
    (!protocolRouteGraphEdgesEqual(draftGraph.edges, savedGraph?.edges ?? []) ||
      JSON.stringify(draftGraph.routing) !== JSON.stringify(savedGraph?.routing));
  useManagementDraft(routeGraphDirty, updateProtocolRouteGraph.isPending);
  const codingAgentNativeGaps = useMemo(() => {
    const hasEnabledChannel = (routesQuery.data ?? []).some(
      (route) => !route.status || route.status === 'enabled'
    );
    if (hasEnabledChannel) return [];
    return draftRouteEdges
      .filter(
        (edge) =>
          edge.strategy === 'native' &&
          edge.ingressProtocol === edge.upstreamProtocol &&
          isGenerativeProtocolRouteProtocol(edge.ingressProtocol)
      )
      .map((edge) => normalizeProtocolRouteProtocol(edge.ingressProtocol) ?? edge.ingressProtocol);
  }, [draftRouteEdges, routesQuery.data]);
  const routeVerifyDenied =
    hasOpenProtocolRoute(draftRouteEdges) &&
    routeVerifyResult != null &&
    (routeVerifyResult.status !== 'ok' || routeVerifyResult.failedCount > 0);
  const failedRoute = routeVerifyResult?.edges.find((edge) => edge.status === 'failed');
  const canSaveProtocolRouteGraph =
    routeGraphDirty &&
    !routeVerifyDenied &&
    !verifyUnavailable &&
    !verifyProtocolRouteGraph.isPending;
  const patchProtocolRouting = (
    graph: ProtocolRouteGraph,
    patch: Partial<NonNullable<ProtocolRouteGraph['routing']>>
  ) => {
    verifyGenerationRef.current += 1;
    setDraftGraph({
      ...graph,
      routing: {
        version: 1,
        strategy: 'priority',
        maxAttempts: 1,
        retryStatuses: [429, 503],
        requiredTags: [],
        cooldownMs: 30_000,
        ...graph.routing,
        ...patch
      }
    });
    setRouteVerifyResult(null);
  };

  const providers = (canManage && providersQuery.data) || [];
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const modelSpec = useMemo(() => {
    if (!canManage || !model?.modelSpecId) return undefined;
    return (modelSpecsQuery.data ?? []).find((spec) => spec.id === model.modelSpecId);
  }, [canManage, model, modelSpecsQuery.data]);
  const modelReference = useMemo(() => {
    if (!model) return undefined;
    return findModelReference({
      modelId: model.modelId,
      upstreamModelId: model.upstreamModelId,
      ...assetLocalization(model),
      providerName: providersById.get(model.providerId)?.name
    });
  }, [modelHubRevision, model, providersById]);

  const tenantGrantEnabled = useMemo(() => {
    if (!model || !tenantId) return false;
    return (grantsQuery.data ?? []).some(
      (grant) =>
        grant.modelCatalogId === model.id &&
        grant.scope === 'tenant' &&
        grant.status === 'enabled' &&
        grant.subjectId === tenantId
    );
  }, [grantsQuery.data, model, tenantId]);

  const availability =
    grantsQuery.error?.status === 403
      ? '无权查看'
      : grantsQuery.error
        ? '读取失败'
        : grantsQuery.isLoading
          ? '读取中'
          : tenantGrantEnabled
            ? '开放'
            : '按授权';
  const priceTiers = useMemo(() => (model ? resolvePriceTiers(model) : []), [model]);

  const catalogProviderOptions = useMemo<ModelCatalogProviderOption[]>(
    () =>
      providers.map((provider) => ({
        value: provider.id,
        label: provider.name,
        baseUrl: provider.baseUrl,
        searchLabel: `${provider.name} ${provider.providerKey}`,
        logo: resolveModelProviderLogo(provider.name, provider.baseUrl),
        disabled: provider.status !== 'active'
      })),
    [providers]
  );

  const provider = model ? providersById.get(model.providerId) : undefined;
  const openDocUrl = modelSpec?.openDocUrl?.trim() || modelReference?.docsUrl?.trim() || '';
  const publisher =
    modelSpec?.publisher?.trim() ||
    modelSpec?.vendor?.trim() ||
    model?.modelVendor?.trim() ||
    modelReference?.publisher ||
    '—';

  const fillEditForm = (record: CatalogView) => {
    const reference = findModelReference({
      modelId: record.modelId,
      upstreamModelId: record.upstreamModelId,
      ...assetLocalization(record),
      providerName: providersById.get(record.providerId)?.name
    });
    const modelSpecId = record.modelSpecId ?? (hasModelHub ? reference?.id : undefined);
    catalogForm.resetFields();
    catalogForm.setFieldsValue({
      ...assetLocalization(record),
      publicModelId: reference?.defaultModelId,
      modelSpecId,
      providerId: record.providerId,
      upstreamModelId: record.upstreamModelId.trim() || record.modelId,
      upstreamModelName: record.upstreamModelName,
      baseModelName: record.baseModelName,
      ...assetLocalization(record),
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
  };

  const openSectionEdit = (sections: ModelCatalogFormSection[]) => {
    if (!model) return;
    setEditSection(sections);
  };

  const closeEdit = () => {
    if (editSection?.includes('pricing')) catalogForm.resetFields();
    setEditSection(null);
    setCheckingUpstreamModel(false);
  };

  const handleEditOpenChange = (open: boolean) => {
    if (open && model) {
      fillEditForm(model);
      return;
    }
    if (!open) {
      catalogForm.resetFields();
      setCheckingUpstreamModel(false);
    }
  };

  const editModalTitle =
    editSection?.includes('pricing') && editSection.length === 1
      ? '编辑 Token 价格'
      : editSection?.includes('asset') && editSection.length === 1
        ? hasModelHub
          ? '编辑标准模型资产'
          : '编辑模型信息'
        : editSection?.includes('channel')
          ? '编辑渠道模型'
          : '编辑';

  const handleSelectModelSpec = (spec?: ModelSpecView) => {
    if (!spec) return;
    catalogForm.setFieldsValue(modelSpecCatalogDefaults(spec));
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
        (item) => (item.id || item.displayName || '').trim() === upstreamModelID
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
      message.warning('未在上游模型列表中找到该 ID，仍可保存，请确认供应商支持该调用 ID');
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'errorFields' in err) return;
      message.error((err as Error).message || '上游模型校验失败');
    } finally {
      setCheckingUpstreamModel(false);
    }
  };

  const handleSaveProtocolRouteGraph = async () => {
    if (!modelId || !routeGraph) return;
    const validation = validateProtocolRouteGraph(draftRouteEdges, routeGraph.protocols);
    if (!validation.valid) {
      message.error(validation.reason);
      return;
    }
    if (hasOpenProtocolRoute(draftRouteEdges)) {
      const verifyResult = await runProtocolRouteVerify(routeGraph, { notify: false });
      if (!verifyResult) return;
      if (verifyResult.status !== 'ok' || verifyResult.failedCount > 0) {
        setShowRouteResult(true);
        return;
      }
    }
    try {
      await updateProtocolRouteGraph.mutateAsync(routeGraph);
      setDraftGraph(null);
      message.success('协议路由图已保存');
      if (
        model?.status === 'enabled' &&
        routeGraph.edges.some(
          (edge) =>
            edge.strategy !== 'reject' && isGenerativeProtocolRouteProtocol(edge.ingressProtocol)
        )
      )
        await checkSavedChatModel(modelId, (text) => message.warning(text));
    } catch (err) {
      message.error((err as Error).message || '协议路由图保存失败');
    }
  };

  const runProtocolRouteVerify = async (
    graph: ProtocolRouteGraph,
    options?: { notify?: boolean }
  ): Promise<ProtocolRouteGraphVerifyResult | null> => {
    if (!modelId) return null;
    const validation = validateProtocolRouteGraph(graph.edges, graph.protocols);
    if (!validation.valid) {
      message.error(validation.reason);
      return null;
    }
    const generation = ++verifyGenerationRef.current;
    try {
      const result = await verifyProtocolRouteGraph.mutateAsync(graph);
      if (generation !== verifyGenerationRef.current) return null;
      setVerifyUnavailable(false);
      setRouteVerifyResult(result);
      setShowRouteResult(false);
      if (options?.notify === false) return result;
      if (result.openEdgeCount === 0) {
        message.warning('当前没有任何开通通路');
      } else if (result.status === 'ok' && !result.failedCount) {
        message.success(`配置检查通过（${result.okCount} 条通路）；供应商实调用尚未验证`);
      } else {
        setShowRouteResult(true);
      }
      return result;
    } catch (err) {
      if (generation !== verifyGenerationRef.current) return null;
      setRouteVerifyResult(null);
      setVerifyUnavailable(true);
      message.error((err as Error).message || '配置检查失败');
      return null;
    }
  };

  const handleVerifyProtocolRouteGraph = async () => {
    if (!routeGraph) return;
    await runProtocolRouteVerify(routeGraph, { notify: true });
  };

  const handleProtocolRouteGraphChange = (edges: ProtocolRouteEdge[]) => {
    if (!routeGraph) return;
    const next = editedProtocolRouteGraph(routeGraph, edges);
    setDraftGraph(next);
    setRouteVerifyResult(null);
    setVerifyUnavailable(false);
    void runProtocolRouteVerify(next, { notify: false });
  };

  const discardProtocolRouteDraft = () => {
    verifyGenerationRef.current += 1;
    setDraftGraph(null);
    setRouteVerifyResult(null);
    setVerifyUnavailable(false);
  };

  const updateModelStatus = async (id: string, status: 'enabled' | 'disabled') => {
    try {
      await updateCatalog.mutateAsync({ id, body: { status } });
      message.success(status === 'enabled' ? '已启用' : '已停用');
      setDisableId(undefined);
    } catch (err) {
      message.error((err as Error).message || '状态更新失败');
      if (status === 'enabled') throw err;
    }
  };
  const handleToggleStatus = () => {
    if (!model) return;
    if (model.status === 'enabled') {
      setDisableId(model.id);
      return;
    }
    highImpact.confirm(
      {
        title: '启用模型',
        okText: '确认启用',
        tone: 'warning',
        subject: [model.displayName, provider?.name].filter(Boolean).join(' · '),
        impact: '启用后，该模型可重新被授权用户调用。',
        recoverability: '不会删除模型配置，可再次更改状态。',
        auditNote: '状态变更将写入审计记录。'
      },
      () => updateModelStatus(model.id, 'enabled')
    );
  };

  const handleSave = async () => {
    if (!canManage || !model) return;
    try {
      await catalogForm.validateFields();
      const values = catalogForm.getFieldsValue(true) as CatalogForm;
      const payload = buildCatalogUpdatePayload(values, model, editSection ?? []);
      if ('error' in payload) {
        message.error(payload.error);
        return;
      }
      await updateCatalog.mutateAsync({ id: model.id, body: payload });
      message.success('模型已更新');
      closeEdit();
      if (
        editSection?.includes('channel') &&
        model.status === 'enabled' &&
        (model.nativeProtocols?.some(isGenerativeProtocolRouteProtocol) ||
          model.modelTypes.some((type) => type === 'text' || type === 'chat'))
      )
        await checkSavedChatModel(model.id, (text) => message.warning(text));
      await catalogQuery.refetch();
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'errorFields' in err) {
        if (
          assetExtras.current &&
          catalogForm
            .getFieldsError()
            .some(({ name, errors }) => name[0] !== 'modelSpecId' && errors.length)
        ) {
          assetExtras.current.open = true;
          assetExtras.current.scrollIntoView?.({ block: 'nearest' });
        }
        return;
      }
      message.error((err as Error).message || '保存失败');
    }
  };

  const listHref = rebaseAdminHref(modelCatalogPath(tenantId, searchParams), pathname);
  const followLink = (href: string) => (event: MouseEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
      return;
    event.preventDefault();
    navigate(href);
  };
  const frame = (children: ReactNode) =>
    onExit ? (
      children
    ) : activeSection === 'videos' || !model ? (
      <PagePanel className="model-detail-panel">{children}</PagePanel>
    ) : (
      <div className="enterprise-detail-grid">
        <PagePanel className="model-detail-panel">{children}</PagePanel>
        <ModelInfoPanel
          title="模型信息"
          items={[
            { label: '上游模型', value: model.upstreamModelId },
            { label: '来源', value: provider?.name || model.modelVendor },
            { label: '状态', value: model.status === 'enabled' ? '已启用' : '已停用' }
          ]}
          actions={
            canManage
              ? [
                  { label: '编辑渠道模型', onClick: () => openSectionEdit(['channel']) },
                  { label: '编辑 Token 价格', onClick: () => openSectionEdit(['pricing']) }
                ]
              : undefined
          }
        />
      </div>
    );

  const requestsHref = model
    ? rebaseAdminHref(gatewayRequestTracesPath(tenantId, { model: model.id }), pathname)
    : '';
  const requestsButton =
    canViewRequests && model ? (
      <Button variant="outlined" href={requestsHref} onClick={followLink(requestsHref)}>
        查看请求
      </Button>
    ) : null;
  const toggleButton =
    canManage && model ? (
      <Button variant="outlined" danger={model.status === 'enabled'} onClick={handleToggleStatus}>
        {model.status === 'enabled' ? '停用模型' : '启用模型'}
      </Button>
    ) : null;
  const statusTag = model ? (
    <Tag color={model.status === 'enabled' ? 'success' : 'default'} bordered={false}>
      {model.status === 'enabled' ? '启用' : '停用'}
    </Tag>
  ) : null;
  const subtitle = model
    ? [provider?.name, model.modelVendor].filter(Boolean).join(' · ')
    : undefined;

  const narrowForm = useMobileForm();
  const priceEditor = editSection?.length === 1 && editSection[0] === 'pricing';
  const editForm =
    canManage && !hasModelHub && editSection?.includes('asset') ? (
      <AssetLocalizationFields layout="model" />
    ) : canManage && editSection ? (
      <ModelCatalogForm<CatalogForm>
        form={catalogForm}
        onValuesChange={catalogDraft.changed}
        showSectionTitles={priceEditor}
        renderAssetDetails={(spec, fields) => (
          <div className="model-asset-details">
            {spec && (
              <FieldGrid
                columns={1}
                items={[
                  {
                    label: '用途',
                    value:
                      spec.modelTypes.map(modelTypeLabel).join(' · ') ||
                      spec.modalities.map(modelTypeLabel).join(' · ')
                  },
                  { label: '模型发布方', value: spec.publisher || spec.vendor }
                ]}
              />
            )}
            <StatusNotice as="div" tone="info" role="note">
              更换资产后，请重新检查协议路由和计价。
            </StatusNotice>
            <Disclosure ref={assetExtras}>
              <Disclosure.Summary>多语言与补充信息</Disclosure.Summary>
              <div className="model-asset-extras">{fields}</div>
            </Disclosure>
          </div>
        )}
        omitFormWrapper={!priceEditor}
        configSubtitle={
          editSection.includes('channel') ? '填写渠道实际接受的模型 ID 和名称。' : undefined
        }
        priceMode="tiers"
        pricingSource={model}
        sections={editSection}
        providerOptions={catalogProviderOptions}
        modelSpecsQuery={modelSpecsQuery}
        providerPlaceholder="先在「供应商」中接入"
        checkingModel={checkingUpstreamModel}
        onCheckModel={handleCheckUpstreamModel}
        onModelSpecChange={(_modelSpecId, spec) => handleSelectModelSpec(spec)}
      />
    ) : null;
  const [reason, ...remedy] = failedRoute?.message.trim().split('。') ?? [];
  const routeReport =
    showRouteResult && activeSection === 'protocol' && canManage && routeVerifyDenied ? (
      <EnterpriseResult
        failure
        title={reason || '配置检查未通过'}
        description={[
          (remedy.filter(Boolean).join('。') || '请检查通道与路由规则后重试') + '。',
          routeGraphDirty && '当前草稿已保留。'
        ]
          .filter(Boolean)
          .join('')}
        actions={
          <Button type="primary" onClick={() => setShowRouteResult(false)}>
            修改路由
          </Button>
        }
      >
        <FieldGrid
          columns={1}
          items={[
            failedRoute && {
              label: '入口协议',
              value: protocolRouteProtocolLabel(failedRoute.ingressProtocol)
            },
            failedRoute &&
              failedRoute.ingressProtocol !== failedRoute.upstreamProtocol && {
                label: '上游协议',
                value: protocolRouteProtocolLabel(failedRoute.upstreamProtocol)
              },
            routeGraph?.routing?.requiredTags?.length && {
              label: '必需标签',
              value: routeGraph.routing.requiredTags.join('、')
            },
            routeVerifyResult &&
              routeVerifyResult.failedCount > 1 && {
                label: '检查未通过',
                value: routeVerifyResult.failedCount + ' 条通路'
              }
          ]}
        />
      </EnterpriseResult>
    ) : null;
  const detail = (
    <DataProDetail
      isLoading={detailQuery.isLoading || (canManage && providersQuery.isLoading)}
      error={detailQuery.error ?? (canManage ? providersQuery.error : null)}
      data={model}
      isEmpty={(item) => !item}
      onRetry={() => {
        void detailQuery.refetch();
        if (canManage) void providersQuery.refetch();
      }}
      emptyDescription="未找到该模型"
      errorMessage="模型详情加载失败"
    >
      {(record) => {
        if (routeReport) return routeReport;
        return (
          <>
            {onExit ? (
              <DetailSummary
                icon={
                  <BrandLogoAvatar
                    logo={
                      provider
                        ? resolveModelProviderLogo(provider.name, provider.baseUrl)
                        : undefined
                    }
                    label={provider?.name ?? record.displayName}
                    className="admin-brand-logo admin-brand-logo-sm"
                    imgClassName="admin-brand-logo-img"
                    fallbackClassName="admin-brand-logo-fallback"
                  />
                }
                title={record.displayName}
                meta={statusTag}
                subtitle={subtitle}
                actions={
                  <>
                    {requestsButton}
                    {toggleButton}
                  </>
                }
              />
            ) : null}

            {frame(
              <>
                {!onExit && (
                  <>
                    <EnterpriseDetailHeader
                      icon={Box}
                      title={activeSection === 'protocol' ? '协议路由' : record.displayName}
                      meta={statusTag}
                      description={
                        activeSection === 'protocol'
                          ? record.displayName
                          : [
                              provider?.name,
                              catalogCapabilityLabels({ ...record, baseUrl: provider?.baseUrl })[0]
                            ]
                              .filter(Boolean)
                              .join(' · ') || subtitle
                      }
                    />
                    {activeSection === 'info' && (
                      <div className="model-detail-shortcuts">
                        <FieldGrid
                          columns={1}
                          items={[
                            canManage && {
                              label: '渠道配置',
                              value: (
                                <ModelDetailShortcut onClick={() => openSectionEdit(['channel'])}>
                                  编辑渠道
                                </ModelDetailShortcut>
                              )
                            },
                            canManage && {
                              label: '标准模型资产',
                              value: (
                                <ModelDetailShortcut onClick={() => openSectionEdit(['asset'])}>
                                  编辑资产信息
                                </ModelDetailShortcut>
                              )
                            },
                            {
                              label: '物理通道',
                              value: (
                                <ModelDetailShortcut
                                  onClick={() => handleSectionChange('protocol')}
                                >
                                  协议路由
                                </ModelDetailShortcut>
                              )
                            },
                            {
                              label: '计费',
                              value: (
                                <ModelDetailShortcut onClick={() => handleSectionChange('price')}>
                                  查看价格
                                </ModelDetailShortcut>
                              )
                            },
                            {
                              label: '最大输出',
                              value: formatTokenWindow(
                                record.maxOutputTokens ??
                                  modelSpec?.maxOutputTokens ??
                                  modelReference?.maxOutputTokens
                              )
                                ? formatTokenWindow(
                                    record.maxOutputTokens ??
                                      modelSpec?.maxOutputTokens ??
                                      modelReference?.maxOutputTokens
                                  ) + ' Token'
                                : null
                            },
                            canViewRequests && {
                              label: '模型请求',
                              value: (
                                <ModelDetailShortcut
                                  href={requestsHref}
                                  onClick={followLink(requestsHref)}
                                >
                                  查看请求
                                </ModelDetailShortcut>
                              )
                            }
                          ]}
                        />
                      </div>
                    )}
                    {activeSection === 'info' && (
                      <footer className="enterprise-detail-actions">
                        <EnterpriseDetailBack
                          label="返回模型列表"
                          onBack={() => navigate(listHref)}
                        />
                        {toggleButton}
                      </footer>
                    )}
                  </>
                )}
                <InlineTabs
                  className="model-detail-tabs"
                  activeKey={activeSection}
                  onChange={handleSectionChange}
                  items={[
                    { key: 'info', label: '基本信息' },
                    { key: 'protocol', label: '协议路由' },
                    { key: 'price', label: '价格' },
                    { key: 'videos', label: '我的视频任务' }
                  ]}
                />

                {activeSection === 'videos' && <ModelVideoJobs modelId={record.id} />}
                {activeSection === 'info' && (
                  <>
                    <DetailSection
                      title={onExit ? '渠道配置' : '渠道参数'}
                      extra={
                        onExit &&
                        canManage && (
                          <Button variant="outlined" onClick={() => openSectionEdit(['channel'])}>
                            编辑渠道
                          </Button>
                        )
                      }
                    >
                      <FieldGrid
                        items={[
                          { label: '调用标识', value: record.modelId, copy: true },
                          { label: '供应商', value: provider?.name ?? '—' },
                          { label: '上游模型标识', value: record.upstreamModelId, copy: true },
                          { label: '上游模型名称', value: record.upstreamModelName },
                          {
                            label: '上下文',
                            value: formatTokenWindow(record.contextLength)
                              ? `${formatTokenWindow(record.contextLength)} Token`
                              : ''
                          },
                          { label: '来源', value: modelSourceLabel(record.modelSource) },
                          {
                            label: '企业全员',
                            value: (
                              <span
                                className={
                                  availability === '读取失败'
                                    ? 'model-detail-read-failed'
                                    : undefined
                                }
                              >
                                {availability}
                              </span>
                            )
                          },
                          {
                            label: '原生联网搜索',
                            value: record.webSearchEnabled === false ? '关闭' : '开启'
                          },
                          {
                            label: '类型 / 能力',
                            wide: true,
                            value: catalogCapabilityLabels({
                              ...record,
                              baseUrl: provider?.baseUrl
                            }).join(' · ')
                          },
                          { label: '标签', wide: true, value: modelTagText(record) },
                          { label: '模型 ID', value: record.id, copy: true }
                        ]}
                      />
                    </DetailSection>

                    <DetailSection
                      title={onExit ? '标准模型资产' : '资产详情'}
                      extra={
                        onExit && canManage ? (
                          <Button variant="outlined" onClick={() => openSectionEdit(['asset'])}>
                            编辑资产信息
                          </Button>
                        ) : null
                      }
                    >
                      {modelSpec || modelReference ? (
                        <FieldGrid
                          items={[
                            {
                              label: '官方名称',
                              value: modelSpec?.officialName || modelReference?.displayName
                            },
                            { label: '发布者', value: publisher },
                            {
                              label: '发布日期',
                              value: modelSpec?.releaseDate || modelReference?.releasedAt
                            },
                            {
                              label: '发布状态',
                              value: modelSpec
                                ? modelSpecStatusLabel(modelSpec.status)
                                : modelReference
                                  ? modelReferenceStatusLabel(modelReference.status)
                                  : ''
                            },
                            {
                              label: '基础模型',
                              value: modelSpec?.baseModelName || record.baseModelName
                            },
                            {
                              label: '模态',
                              value: modalityText(
                                modelSpec?.modalities ?? modelReference?.modalities
                              )
                            },
                            {
                              label: '上下文',
                              // The asset detail shows 最大输出 from the matched
                              // spec/reference; it must not drop the context
                              // window those same sources carry.
                              value: modelSpec?.contextWindow
                                ? `${formatTokenWindow(modelSpec.contextWindow)} Token`
                                : modelReference
                                  ? `${modelReferenceContextLengthLabel(modelReference)} Token`
                                  : ''
                            },
                            {
                              label: '最大输出',
                              value: modelSpec?.maxOutputTokens
                                ? `${formatTokenWindow(modelSpec.maxOutputTokens)} Token`
                                : modelReference?.maxOutputTokens
                                  ? `${formatTokenWindow(modelReference.maxOutputTokens)} Token`
                                  : ''
                            },
                            {
                              label: '文档',
                              value: openDocUrl ? (
                                <a href={openDocUrl} target="_blank" rel="noreferrer">
                                  <Space size={4}>
                                    <span>查看模型文档</span>
                                    <ExternalLink size={13} aria-hidden />
                                  </Space>
                                </a>
                              ) : (
                                ''
                              )
                            },
                            {
                              label: '描述',
                              wide: true,
                              value:
                                modelSpec?.description?.trim() ||
                                modelReference?.description?.trim()
                            },
                            {
                              label: '资产 ID',
                              value: modelSpec?.id || modelReference?.id,
                              copy: true
                            }
                          ]}
                        />
                      ) : (
                        <Text type="secondary">未关联平台模型资产</Text>
                      )}
                    </DetailSection>
                  </>
                )}

                {activeSection === 'protocol' && (
                  <div className="model-detail-protocol">
                    {codingAgentNativeGaps.length > 0 ? (
                      <Alert
                        showIcon
                        type="warning"
                        title="尚无启用的物理通道"
                        description="Coding Agent 只列出同时具备原生协议和启用通道的模型。"
                      />
                    ) : null}
                    {routeVerifyDenied ? (
                      <Alert
                        showIcon
                        type="error"
                        title="配置检查未通过"
                        action={<Button onClick={() => setShowRouteResult(true)}>查看结果</Button>}
                        description={
                          <div>
                            <p>
                              {failedRoute?.message || '请检查通道与路由规则后重试。'}
                              {routeGraphDirty && '当前草稿已保留。'}
                            </p>
                            <FieldGrid
                              items={[
                                failedRoute && {
                                  label: '入口协议',
                                  value: failedRoute.ingressProtocol
                                },
                                failedRoute && {
                                  label: '上游协议',
                                  value: failedRoute.upstreamProtocol
                                },
                                routeGraph?.routing?.requiredTags?.length && {
                                  label: '必需标签',
                                  value: routeGraph.routing.requiredTags.join('、')
                                }
                              ]}
                            />
                          </div>
                        }
                      />
                    ) : null}
                    {verifyUnavailable ? (
                      <Alert
                        showIcon
                        type="warning"
                        title="配置检查暂不可用，请稍后重试。未保存的修改已保留。"
                      />
                    ) : null}
                    {canManage ? (
                      <QueryState
                        isLoading={protocolRouteGraphQuery.isLoading}
                        error={protocolRouteGraphQuery.error}
                        data={routeGraph}
                        isEmpty={() => false}
                        onRetry={() => void protocolRouteGraphQuery.refetch()}
                        errorMessage="协议路由加载失败"
                      >
                        {(graph) => {
                          const requiredTagOptions = [
                            ...new Set([
                              ...(graph.routing?.requiredTags ?? []),
                              ...(routesQuery.data ?? []).flatMap(
                                (route) => route.complianceTags ?? []
                              )
                            ])
                          ].map((tag) => ({ value: tag, label: tag }));
                          const routing = graph.routing;
                          const retryStatuses = routing?.retryStatuses ?? [429, 503];
                          const cooldownMs = routing?.cooldownMs ?? 30_000;
                          const maxAttempts = routing?.maxAttempts ?? 1;
                          return (
                            <>
                              {/* 筛选与设置两行共用同一行样式：标签 + 控件，节奏一致。 */}
                              <div className="model-detail-route-row">
                                <Tooltip title="只影响下方表格显示哪些协议组合，不修改路由数据">
                                  <Text type="secondary" className="model-detail-row-tag">
                                    筛选
                                  </Text>
                                </Tooltip>
                                {(['ingressProtocol', 'upstreamProtocol'] as const).map((key) => (
                                  <Select
                                    key={key}
                                    className="model-detail-route-filter"
                                    aria-label={key === 'ingressProtocol' ? '入口协议' : '上游协议'}
                                    value={routeFilters[key] ?? 'all'}
                                    options={[
                                      {
                                        value: 'all',
                                        label:
                                          key === 'ingressProtocol'
                                            ? '全部入口协议'
                                            : '全部上游协议'
                                      },
                                      ...routeFilterOptions(graph.edges, key)
                                    ]}
                                    onChange={(value: string) =>
                                      setRouteFilters((current) => ({
                                        ...current,
                                        [key]: value === 'all' ? undefined : value
                                      }))
                                    }
                                  />
                                ))}
                                <Select
                                  className="model-detail-route-filter"
                                  aria-label="策略"
                                  value={routeFilters.strategy ?? 'all'}
                                  options={[
                                    { value: 'all', label: '全部策略' },
                                    ...(['native', 'pass', 'reject'] as const).map((value) => ({
                                      value,
                                      label: protocolRouteStrategyLabel(value)
                                    }))
                                  ]}
                                  onChange={(value: ProtocolRouteStrategy | 'all') =>
                                    setRouteFilters((current) => ({
                                      ...current,
                                      strategy: value === 'all' ? undefined : value
                                    }))
                                  }
                                />
                              </div>
                              <div className="model-detail-route-row">
                                <Tooltip title="路由策略决定多通道候选的排序；最大尝试次数与重试状态码决定何时切换通道；冷却时间控制故障通道的暂停时长；必需标签限制可用的下游通道">
                                  <Text type="secondary" className="model-detail-row-tag">
                                    路由设置
                                  </Text>
                                </Tooltip>
                                <Select
                                  className="model-detail-route-setting"
                                  prefix="策略"
                                  aria-label="路由策略"
                                  value={routing?.strategy ?? 'priority'}
                                  disabled={updateProtocolRouteGraph.isPending}
                                  options={[
                                    { value: 'priority', label: '优先级' },
                                    { value: 'weighted', label: '同优先级按权重分配' }
                                  ]}
                                  onChange={(strategy: 'priority' | 'weighted') =>
                                    patchProtocolRouting(graph, { strategy })
                                  }
                                />
                                <Select
                                  className="model-detail-route-setting"
                                  prefix="最多尝试"
                                  aria-label="最大尝试次数"
                                  value={maxAttempts}
                                  disabled={updateProtocolRouteGraph.isPending}
                                  options={Array.from({ length: 8 }, (_, i) => ({
                                    value: i + 1,
                                    label: String(i + 1)
                                  }))}
                                  onChange={(value: number) =>
                                    patchProtocolRouting(graph, { maxAttempts: value })
                                  }
                                />
                                <Select
                                  className="model-detail-route-setting model-detail-route-setting-wide"
                                  placeholder="重试状态码"
                                  aria-label="重试状态码"
                                  mode="multiple"
                                  allowClear
                                  maxTagCount="responsive"
                                  value={retryStatuses}
                                  disabled={updateProtocolRouteGraph.isPending}
                                  options={[
                                    { value: 429, label: '429' },
                                    { value: 503, label: '503' }
                                  ]}
                                  onChange={(values: (429 | 503)[]) =>
                                    patchProtocolRouting(graph, { retryStatuses: values })
                                  }
                                />
                                <Select
                                  className="model-detail-route-setting model-detail-route-setting-wide"
                                  placeholder="必需标签"
                                  aria-label="必需标签"
                                  mode="multiple"
                                  allowClear
                                  showSearch
                                  tokenSeparators={[',', '，']}
                                  maxTagCount="responsive"
                                  value={routing?.requiredTags ?? []}
                                  disabled={updateProtocolRouteGraph.isPending}
                                  options={requiredTagOptions}
                                  onChange={(values: string[]) =>
                                    patchProtocolRouting(graph, {
                                      requiredTags: values.slice(0, 32)
                                    })
                                  }
                                />
                                <UnitInputNumber
                                  className="model-detail-route-setting"
                                  prefix="冷却"
                                  aria-label="冷却时间"
                                  unit="ms"
                                  min={0}
                                  max={300_000}
                                  step={1_000}
                                  precision={0}
                                  value={cooldownMs}
                                  disabled={updateProtocolRouteGraph.isPending}
                                  onChange={(value) =>
                                    patchProtocolRouting(graph, {
                                      cooldownMs: Number(value ?? 0)
                                    })
                                  }
                                />
                                {maxAttempts > 1 ? (
                                  <Alert
                                    className="model-detail-route-note"
                                    type="info"
                                    showIcon
                                    title={`仅在供应商返回${retryStatuses.length ? retryStatuses.join(' 或 ') : '已配置状态码之外不再重试'}且尚未输出内容时切换通道；失败通道冷却 ${cooldownMs} ms 后再次参与候选。`}
                                  />
                                ) : null}
                              </div>
                              <ProtocolRouteTableEditor
                                edges={graph.edges}
                                disabled={
                                  updateProtocolRouteGraph.isPending ||
                                  verifyProtocolRouteGraph.isPending
                                }
                                filters={routeFilters}
                                verification={routeVerifyResult?.edges ?? null}
                                onChange={handleProtocolRouteGraphChange}
                              />
                              <div className="model-detail-route-actions">
                                {routeGraphDirty && (
                                  <Text className="model-detail-route-draft">有未保存修改</Text>
                                )}
                                <Button
                                  variant="outlined"
                                  disabled={!routeGraphDirty || updateProtocolRouteGraph.isPending}
                                  onClick={discardProtocolRouteDraft}
                                >
                                  放弃修改
                                </Button>
                                <Button
                                  variant="outlined"
                                  loading={verifyProtocolRouteGraph.isPending}
                                  disabled={
                                    !draftRouteEdges.length || updateProtocolRouteGraph.isPending
                                  }
                                  onClick={() => void handleVerifyProtocolRouteGraph()}
                                >
                                  检查配置
                                </Button>
                                <Button
                                  type="primary"
                                  disabled={!canSaveProtocolRouteGraph}
                                  loading={updateProtocolRouteGraph.isPending}
                                  onClick={() => void handleSaveProtocolRouteGraph()}
                                >
                                  保存路由
                                </Button>
                              </div>
                            </>
                          );
                        }}
                      </QueryState>
                    ) : (
                      <Text type="secondary">查看协议路由需要模型管理权限</Text>
                    )}
                  </div>
                )}

                {activeSection === 'price' && (
                  <>
                    <DetailSection
                      title="Token 价格"
                      description={
                        <>
                          <span>{formatPriceSectionLabel(record)}</span>{' '}
                          <span>/ {priceDisplayUnit === '1k' ? '千 Token' : '百万 Token'}</span>
                        </>
                      }
                      extra={
                        <>
                          <Button
                            type="text"
                            onClick={() =>
                              setPriceDisplayUnit((current) => (current === '1m' ? '1k' : '1m'))
                            }
                          >
                            {priceDisplayUnit === '1m' ? '切换为千 Token' : '切换为百万 Token'}
                          </Button>
                          {canManage ? (
                            <Button variant="outlined" onClick={() => openSectionEdit(['pricing'])}>
                              编辑价格
                            </Button>
                          ) : null}
                        </>
                      }
                    >
                      {priceTiers.length === 0 ? (
                        <Text type="secondary">暂无定价</Text>
                      ) : (
                        priceTiers.map((tier, index) => (
                          <div key={index} className="model-detail-price-tier">
                            {priceTiers.length > 1 ? (
                              <h4 className="model-detail-price-tier-title">分段 {index + 1}</h4>
                            ) : null}
                            <FieldGrid
                              items={[
                                {
                                  label: '输入区间',
                                  value: formatInputTokenRange(
                                    tier.minInputTokens,
                                    tier.maxInputTokens
                                  )
                                },
                                {
                                  label: '输出区间',
                                  value: formatOutputTokenRange(
                                    tier.minOutputTokens ?? 0,
                                    tier.maxOutputTokens
                                  )
                                },
                                {
                                  label: '输入',
                                  value: formatTierPrice(
                                    tier.inputPricePer1k,
                                    tier.inputPriceCentsPer1k,
                                    record.inputPriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                },
                                {
                                  label: '输出',
                                  value: formatTierPrice(
                                    tier.outputPricePer1k,
                                    tier.outputPriceCentsPer1k,
                                    record.outputPriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                },
                                {
                                  label: '推理输出',
                                  value: formatTierPrice(
                                    tier.reasoningOutputPricePer1k,
                                    undefined,
                                    record.outputPriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                },
                                {
                                  label: '图片输出',
                                  value: formatTierPrice(
                                    tier.imageOutputPricePer1k,
                                    undefined,
                                    record.outputPriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                },
                                {
                                  label: '隐式缓存命中',
                                  value: formatTierPrice(
                                    tier.implicitCacheHitPricePer1k,
                                    tier.implicitCacheHitPriceCentsPer1k,
                                    record.cachePriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                },
                                {
                                  label: '显式缓存读取',
                                  value: formatTierPrice(
                                    tier.explicitCacheReadPricePer1k,
                                    tier.explicitCacheReadPriceCentsPer1k,
                                    record.cachePriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                },
                                {
                                  label: '缓存创建',
                                  value: formatTierPrice(
                                    tier.cacheCreationPricePer1k,
                                    tier.explicitCacheCreate5mPriceCentsPer1k ??
                                      tier.explicitCacheCreate1hPriceCentsPer1k,
                                    record.cachePriceCurrency ?? record.priceCurrency,
                                    priceDisplayUnit
                                  )
                                }
                              ]}
                            />
                          </div>
                        ))
                      )}

                      <Text type="secondary" className="model-detail-price-note">
                        输入上限不包含，输出上限包含；不限表示无上限。
                      </Text>
                    </DetailSection>

                    <NonLanguagePricingSection
                      protocolCapabilities={record.protocolCapabilities}
                      inferencePricing={record.inferencePricing}
                    />
                  </>
                )}
                {!onExit && activeSection !== 'info' && (
                  <footer className="enterprise-detail-actions">
                    <EnterpriseDetailBack label="返回模型列表" onBack={() => navigate(listHref)} />
                    {requestsButton}
                    {toggleButton}
                  </footer>
                )}
              </>
            )}
          </>
        );
      }}
    </DataProDetail>
  );
  const content = (
    <>
      {highImpact.node}
      {canManage && model && disableId === model.id && model.status === 'enabled' && (
        <Modal
          {...modelResourceConfirmation}
          open
          title="停用模型"
          okText="确认停用"
          cancelText="取消"
          okButtonProps={{ danger: true, disabled: updateCatalog.isPending }}
          confirmLoading={updateCatalog.isPending}
          onCancel={() => {
            if (!updateCatalog.isPending) setDisableId(undefined);
          }}
          onOk={() => updateModelStatus(model.id, 'disabled')}
        >
          <p className="model-resource-warning">
            停用后，使用该模型的新请求将无法发起。模型配置将保留，可重新启用。状态变更将写入审计记录。
          </p>
          <FieldGrid
            columns={1}
            items={[
              { label: '模型', value: model.displayName },
              { label: '供应商', value: provider?.name || model.modelVendor }
            ]}
          />
        </Modal>
      )}
      {detail}

      {priceEditor ? (
        <Drawer
          title={editModalTitle}
          rootClassName="model-detail-price-drawer"
          open={canManage}
          overlaySize="standard"
          onClose={closeEdit}
          afterOpenChange={handleEditOpenChange}
          footer={
            <div className="model-detail-route-actions">
              <Button onClick={closeEdit} disabled={updateCatalog.isPending}>
                取消
              </Button>
              <Button
                type="primary"
                onClick={() => void handleSave()}
                loading={updateCatalog.isPending}
              >
                保存
              </Button>
            </div>
          }
        >
          {editForm}
        </Drawer>
      ) : (
        <Modal
          title={
            <span className="model-detail-edit-title">
              <span className="enterprise-detail-icon">
                <Box size={20} aria-hidden />
              </span>
              {editModalTitle}
            </span>
          }
          open={canManage && Boolean(editSection)}
          mobileFullscreen={editSection?.includes('asset') ? false : undefined}
          cancelButtonProps={
            editSection?.includes('asset') ? { color: 'primary', variant: 'outlined' } : undefined
          }
          overlaySize="standard"
          className={
            editSection?.includes('asset')
              ? 'admin-form-modal model-detail-edit-modal model-asset-editor'
              : 'admin-form-modal model-detail-edit-modal'
          }
          onCancel={closeEdit}
          afterOpenChange={handleEditOpenChange}
          onOk={() => void handleSave()}
          confirmLoading={updateCatalog.isPending}
          okText="保存"
          cancelText="取消"
          destroyOnHidden
          forceRender
        >
          <Form<CatalogForm>
            form={catalogForm}
            onValuesChange={catalogDraft.changed}
            layout={narrowForm ? 'vertical' : 'horizontal'}
            labelCol={narrowForm ? undefined : { flex: '31%' }}
            wrapperCol={narrowForm ? undefined : { flex: '1' }}
            labelAlign="left"
            colon={false}
          >
            {editForm}
          </Form>
        </Modal>
      )}
    </>
  );

  if (onExit) {
    return (
      <div className="tenant-model-detail-page tenant-model-detail-drawer-body">{content}</div>
    );
  }
  return (
    <ProPageContainer surface="admin" className="tenant-model-detail-page">
      {content}
    </ProPageContainer>
  );
}

/** 筛选下拉选项：按边矩阵中实际出现的协议去重。 */
function routeFilterOptions(
  edges: readonly ProtocolRouteEdge[],
  key: 'ingressProtocol' | 'upstreamProtocol'
) {
  const values = [
    ...new Set(edges.map((edge) => normalizeProtocolRouteProtocol(edge[key]) ?? edge[key]))
  ];
  return values.map((value) => ({ value, label: value }));
}

function buildCatalogUpdatePayload(
  values: CatalogForm,
  model: CatalogView,
  sections: ModelCatalogFormSection[]
): UpdateCatalogRequest | { error: string } {
  if (sections.includes('pricing')) {
    const tiers = buildModelPriceTiersPayload(
      values.priceTiers,
      values.priceUnit ?? DEFAULT_MODEL_PRICE_INPUT_UNIT,
      model
    );
    if (!tiers) return { error: '请至少配置一档价格，且输入、输出分段区间均需连续' };
    return {
      pricing: {
        ...model.pricing,
        ...tiers,
        inferencePricing: normalizeInferencePricing(
          values.inferencePricing ?? model.inferencePricing
        )
      }
    };
  }
  const baseModelName =
    values.baseModelName?.trim() || localizedAsset(values, 'zh-CN').name.trim() || '';
  const modelIdentifier = values.upstreamModelId?.trim() || baseModelName;
  const upstreamModelName = values.upstreamModelName?.trim() || modelIdentifier;
  const displayName =
    localizedAsset(values, 'zh-CN').name.trim() || baseModelName || modelIdentifier;
  return {
    webSearchEnabled: values.webSearchEnabled ?? model.webSearchEnabled ?? true,
    providerId: values.providerId ?? '',
    modelSpecId: values.modelSpecId,
    upstreamModelId: modelIdentifier,
    upstreamModelName,
    baseModelName: baseModelName || modelIdentifier,
    ...assetLocalization({ ...values, name: values.name ?? displayName }),
    modelVendor: values.modelVendor?.trim() || undefined,
    modelTypes: values.modelTypes ?? [],
    modelFeatures: values.capabilities ?? [],
    protocolCapabilities: capabilitiesForDeclaredProtocols(
      values.protocolCapabilities ?? model.protocolCapabilities
    ),
    ...(sections.includes('channel') ? { maxOutputTokens: values.maxOutputTokens ?? null } : {}),
    contextLength: parseTokenWindow(values.contextLength) || undefined,
    modelSource: values.modelSource ?? 'unknown',
    status: model.status
  };
}

function modelSourceLabel(source?: CatalogView['modelSource']) {
  if (source === 'open') return '开源';
  if (source === 'closed') return '闭源';
  return '未知';
}

function modelSpecStatusLabel(status: ModelSpecView['status']) {
  if (status === 'stable') return '已发布';
  if (status === 'preview') return '预览';
  return '已弃用';
}

const modalityLabels: Record<string, string> = {
  text: '文本',
  image: '图像',
  audio: '音频',
  video: '视频',
  document: '文档'
};

export function modalityText(values: readonly string[] | undefined) {
  if (!values?.length) return '—';
  return values.map((value) => modalityLabels[value] ?? value).join('、');
}

function modelTagText(record: CatalogView) {
  const labels = modelDisplayTags(record)
    .map((tag) => (typeof tag === 'string' ? tag : tag.label))
    .filter(Boolean);
  return labels.join(' · ') || '—';
}

function modelDisplayTags(record: CatalogView) {
  const nonSourceTagRefs = record.tagRefs?.filter(
    (tag) => tag.type !== 'source' && tag.type !== 'context'
  );
  if (nonSourceTagRefs?.length) return nonSourceTagRefs;
  return [...(record.modelTypes ?? []), ...(record.modelFeatures ?? [])].filter(
    (tag): tag is string => Boolean(tag)
  );
}

function resolvePriceTiers(record: CatalogView): ModelPriceTier[] {
  if (record.priceTiers?.length) return record.priceTiers;
  return [
    {
      minInputTokens: 0,
      maxInputTokens: null,
      minOutputTokens: 0,
      maxOutputTokens: null,
      inputPricePer1k: record.inputPricePer1k ?? record.inputPriceCentsPer1k / 100,
      outputPricePer1k: record.outputPricePer1k ?? record.outputPriceCentsPer1k / 100,
      implicitCacheHitPricePer1k:
        record.implicitCacheHitPricePer1k ?? record.implicitCacheHitPriceCentsPer1k / 100,
      explicitCacheReadPricePer1k:
        record.explicitCacheReadPricePer1k ?? record.explicitCacheReadPriceCentsPer1k / 100,
      cacheCreationPricePer1k:
        record.cacheCreationPricePer1k ?? record.explicitCacheCreate5mPriceCentsPer1k / 100,
      reasoningOutputPricePer1k: record.reasoningOutputPricePer1k,
      imageOutputPricePer1k: record.imageOutputPricePer1k,
      inputPriceCentsPer1k: record.inputPriceCentsPer1k,
      outputPriceCentsPer1k: record.outputPriceCentsPer1k,
      implicitCacheHitPriceCentsPer1k: record.implicitCacheHitPriceCentsPer1k,
      explicitCacheReadPriceCentsPer1k: record.explicitCacheReadPriceCentsPer1k,
      explicitCacheCreate5mPriceCentsPer1k: record.explicitCacheCreate5mPriceCentsPer1k,
      explicitCacheCreate1hPriceCentsPer1k: record.explicitCacheCreate1hPriceCentsPer1k
    }
  ];
}

function formatInputTokenRange(min: number, max?: number | null) {
  const start = formatRangeBound(Number(min || 0));
  if (max == null) return `[${start}, 不限)`;
  return `[${start}, ${formatRangeBound(max)})`;
}

function formatOutputTokenRange(min: number, max?: number | null) {
  const start = formatRangeBound(Number(min || 0));
  if (max == null) return `[${start}, 不限]`;
  return `[${start}, ${formatRangeBound(max)}]`;
}

function formatTierPrice(
  per1k: number | undefined,
  legacyMinorPer1k: number | undefined,
  currency: PriceCurrency | undefined,
  unit: ModelPriceDisplayUnit
) {
  const minorPer1k = per1k === undefined || per1k === null ? legacyMinorPer1k : Number(per1k) * 100;
  return formatModelTokenPrice(minorPer1k, currency, unit);
}

function NonLanguagePricingSection({
  protocolCapabilities,
  inferencePricing
}: {
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
  inferencePricing?: Partial<Record<ModelProtocol, InferencePrice>>;
}) {
  const declared = MEDIA_INFERENCE_INTERFACES.filter(
    ({ protocol }) => protocolCapabilities?.[protocol]?.nonStreaming === true
  );
  return (
    <DetailSection title="非语言接口计费">
      {declared.length === 0 ? (
        <Text type="secondary">此模型未声明非语言接口。</Text>
      ) : (
        <FieldGrid
          items={declared.map(({ protocol, label }) => {
            const price = inferencePricing?.[protocol];
            return {
              key: protocol,
              label,
              value: price?.unit
                ? price.pricePerUnit !== undefined
                  ? `${price.pricePerUnit} / ${price.unit}`
                  : price.unit
                : '未配置'
            };
          })}
        />
      )}
    </DetailSection>
  );
}

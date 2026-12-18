import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { Box, Check, Layers, ArrowLeft } from 'lucide-react';
import { EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { checkSavedChatModel } from '@keeco/shared/modelReadiness';
import { isGenerativeProtocolRouteProtocol } from '@keeco/shared/domain/protocolRouteGraph';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { localizedAsset, assetLocalization } from '@keeco/contracts';
import { PrimaryActionButton } from '@keeco/components/basic';
import {
  Alert,
  App,
  Button,
  CopyableText,
  Disclosure,
  Form,
  ListItemButton,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  catalogApi,
  providersApi,
  type CreateCatalogRequest,
  type ModelProtocol,
  type ModelProtocolCapability,
  type ProtocolRouteGraph,
  type ProtocolRouteEdge
} from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { modelTypeLabel } from '@keeco/shared/modelConfiguration';
import { modelPriceInputOption } from '@keeco/shared/modelPricing';
import { ModelInfoPanel } from './ModelInfoPanel';
import { EnterpriseResult } from './EnterpriseResult';
import {
  DEFAULT_MODEL_PRICE_INPUT_UNIT,
  createCatalogProtocolSeedFromRouteEdges,
  defaultProtocolRouteGraph,
  hasOpenProtocolRoute,
  parseTokenWindow
} from '@keeco/shared/domain';
import { useCreateCatalog, useModelSpecs, useProviders } from '@keeco/shared/hooks';
import {
  ModelCatalogForm,
  ProtocolRouteTableEditor,
  defaultModelCatalogPriceTierValue,
  type ModelCatalogFormValues,
  type ModelCatalogProviderOption
} from '@keeco/components/advanced';
import { ProPageContainer } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  buildModelPriceTiersPayload,
  matchProviderModelSpec,
  providerModelCatalogDefaults,
  providerModelDraftFromSearchParams
} from './ModelsPage';
import './ModelCatalogCreatePage.css';
import './ModelEditorActions.css';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { catalogFilters, modelCatalogPath, modelDetailPath } from './modelDetailNavigation';

import { normalizeInferencePricing } from '@keeco/components/advanced';

const { Text } = Typography;

type CatalogForm = ModelCatalogFormValues & {
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
};

const STEP_ITEMS = [
  { title: '标准资产' },
  { title: '渠道信息' },
  { title: '协议路由' },
  { title: '价格' }
] as const;

const STEP_FIELDS: Array<Array<keyof CatalogForm>> = [
  ['modelSpecId'],
  ['providerId', 'upstreamModelId', 'upstreamModelName', 'maxOutputTokens'],
  [],
  ['priceUnit', 'priceTiers']
];

export default function ModelCatalogCreatePage() {
  const { tid: routeTenantId } = useAdminRouteQuery();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const { message } = App.useApp();
  const tenantId = routeTenantId || user?.tenantId || '';

  const createdId = searchParams.get('created');
  const providersQuery = useProviders({ enabled: !createdId });
  const hasModelHub = useHostFeature('communityModelHub');
  const modelSpecsQuery = useModelSpecs({ enabled: hasModelHub && !createdId });
  const createCatalog = useCreateCatalog();
  const saving = useRef(false);
  const recovery = location.state?.catalogRecovery;
  const pendingGraph: ProtocolRouteGraph | undefined =
    createdId &&
    recovery?.tenantId === tenantId &&
    recovery?.userId === user?.id &&
    recovery?.graph?.modelId === createdId
      ? recovery.graph
      : undefined;
  const [saveError, setSaveError] = useState('');
  const [editingRoute, setEditingRoute] = useState(false);

  const [form] = Form.useForm<CatalogForm>();
  const [step, setStep] = useState(0);
  const stepRoot = useRef<HTMLDivElement>(null);
  const assetExtras = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    stepRoot.current?.closest('.console-page-scroll')?.scrollTo?.(0, 0);
  }, [step, createdId, editingRoute]);
  const [submitting, setSubmitting] = useState(false);
  const pageDraft = useManagementFormDraft(!createdId, submitting);
  const [checkingUpstreamModel, setCheckingUpstreamModel] = useState(false);
  const [draftRouteEdges, setDraftRouteEdges] = useState<ProtocolRouteEdge[]>(
    () => defaultProtocolRouteGraph('draft').edges
  );
  const [draftApplied, setDraftApplied] = useState(false);

  const selectedProviderId = Form.useWatch('providerId', form) as string | undefined;
  const tenant = useContext(ManagementToolbarContext);
  const selectedAssetId = Form.useWatch('modelSpecId', form);
  const selectedAsset = modelSpecsQuery.data?.find((asset) => asset.id === selectedAssetId);
  const pricing = modelPriceInputOption(
    Form.useWatch('priceUnit', form) ?? DEFAULT_MODEL_PRICE_INPUT_UNIT
  );
  const providers = providersQuery.data ?? [];
  const providersById = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);

  const catalogProviderOptions = useMemo<ModelCatalogProviderOption[]>(
    () =>
      providers.map((p) => ({
        label: p.name,
        value: p.id,
        baseUrl: p.baseUrl,
        searchLabel: `${p.providerKey} ${p.name} ${p.baseUrl}`
      })),
    [providers]
  );

  const seedPreview = useMemo(
    () => createCatalogProtocolSeedFromRouteEdges(draftRouteEdges),
    [draftRouteEdges]
  );

  useEffect(() => {
    if (createdId || draftApplied || !providersQuery.isSuccess || !modelSpecsQuery.isSuccess)
      return;
    const draft = providerModelDraftFromSearchParams(searchParams);
    const providerId = searchParams.get('provider')?.trim();
    if (draft) {
      const matchedSpec = form.isFieldTouched('modelSpecId')
        ? undefined
        : matchProviderModelSpec(modelSpecsQuery.data, draft);
      const defaults = providerModelCatalogDefaults(draft, matchedSpec);
      if (!providersById.has(draft.providerId)) delete defaults.providerId;
      for (const name of Object.keys(defaults) as Array<keyof typeof defaults>) {
        const value = defaults[name];
        if (value !== undefined && !form.isFieldTouched(name)) form.setFieldValue(name, value);
      }
      if (matchedSpec) message.success(`已自动匹配平台标准模型 ${matchedSpec.baseModelName}`);
    } else if (providerId && providersById.has(providerId) && !form.isFieldTouched('providerId')) {
      form.setFieldValue('providerId', providerId);
    }
    setDraftApplied(true);
  }, [
    createdId,
    draftApplied,
    form,
    message,
    modelSpecsQuery.data,
    modelSpecsQuery.isSuccess,
    providersById,
    providersQuery.isSuccess,
    searchParams
  ]);

  const modelPath = (id: string) =>
    rebaseAdminHref(modelDetailPath(tenantId, id, searchParams), location.pathname);
  // Leaving returns to the page that opened the form; a direct visit returns to the
  // model list filtered by the provider the form was opened for.
  const leave = () => {
    if (location.key !== 'default') navigate(-1);
    else navigate(rebaseAdminHref(modelCatalogPath(tenantId, searchParams), location.pathname));
  };

  const handleCheckUpstreamModel = async () => {
    try {
      const providerId = form.getFieldValue('providerId') as string | undefined;
      const upstreamModelID = String(form.getFieldValue('upstreamModelId') ?? '').trim();
      if (!providerId) {
        message.error('请先选择供应商');
        return;
      }
      if (!upstreamModelID) {
        message.error('请输入上游模型 ID');
        return;
      }
      setCheckingUpstreamModel(true);
      const response = await providersApi.discoverModels({ providerId });
      const upstreamModels = response.data ?? [];
      const exactMatch = upstreamModels.find(
        (item) => (item.id || item.displayName || '').trim() === upstreamModelID
      );
      if (exactMatch) {
        if (!form.getFieldValue('upstreamModelName')?.trim()) {
          form.setFieldValue('upstreamModelName', exactMatch.displayName || exactMatch.id);
        }
        if (form.getFieldValue('maxOutputTokens') == null && exactMatch.maxOutputTokens)
          form.setFieldValue('maxOutputTokens', exactMatch.maxOutputTokens);
        if (!form.getFieldValue('contextLength') && exactMatch.contextLength) {
          form.setFieldValue('contextLength', exactMatch.contextLength);
        }
        message.success(`已在上游模型列表中找到 ${upstreamModelID}`);
        return;
      }
      message.warning('未在上游模型列表中找到该 ID，仍可保存，请确认供应商支持该调用 ID');
    } catch (err) {
      message.error((err as Error).message || '上游模型校验失败');
    } finally {
      setCheckingUpstreamModel(false);
    }
  };

  const validateRouteStep = () => {
    if (!selectedProviderId) {
      message.error('请先选择供应商');
      return false;
    }
    if (!hasOpenProtocolRoute(draftRouteEdges)) {
      message.error('请至少开通一条协议通路（原生或通路）');
      return false;
    }
    if (!seedPreview.ok) {
      message.error(seedPreview.reason);
      return false;
    }
    return true;
  };

  const goNext = async () => {
    const fields = STEP_FIELDS[step];
    if (fields.length > 0) {
      try {
        await form.validateFields(fields);
      } catch {
        return;
      }
    }
    if (step === 2 && !validateRouteStep()) return;
    setStep((current) => (current === step ? step + 1 : current));
  };

  const goPrev = () => setStep((current) => Math.max(current - 1, 0));

  const buildCreatePayload = (values: CatalogForm): CreateCatalogRequest | null => {
    const seed = createCatalogProtocolSeedFromRouteEdges(draftRouteEdges);
    if (!seed.ok) {
      message.error(seed.reason);
      return null;
    }
    const tiersPayload = buildModelPriceTiersPayload(
      values.priceTiers,
      values.priceUnit ?? DEFAULT_MODEL_PRICE_INPUT_UNIT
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
      webSearchEnabled: values.webSearchEnabled ?? true,
      providerId: values.providerId ?? '',
      modelSpecId: values.modelSpecId,
      modelId: modelIdentifier,
      protocol: seed.nativeProtocol ?? seed.supportedProtocols[0],
      upstreamModelId: modelIdentifier,
      upstreamModelName,
      baseModelName: baseModelName || modelIdentifier,
      ...assetLocalization({ ...values, name: values.name ?? displayName }),
      modelVendor: values.modelVendor?.trim() || undefined,
      modelTypes: values.modelTypes ?? [],
      modelFeatures: values.capabilities ?? [],
      maxOutputTokens: values.maxOutputTokens ?? undefined,
      contextLength: parseTokenWindow(values.contextLength) || undefined,
      modelSource: values.modelSource ?? 'unknown',
      pricing: {
        ...tiersPayload,
        inferencePricing: normalizeInferencePricing(values.inferencePricing)
      }
    };
  };

  const handleSubmit = async () => {
    if (saving.current || (createdId && !pendingGraph)) return;
    if (pendingGraph && !hasOpenProtocolRoute(pendingGraph.edges)) {
      message.error('请至少开通一条协议通路（原生或通路）');
      return;
    }
    saving.current = true;
    setEditingRoute(false);
    setSubmitting(true);
    setSaveError('');
    try {
      let graph = pendingGraph;
      if (!createdId) {
        try {
          await form.validateFields();
        } catch {
          const invalidStep = STEP_FIELDS.findIndex((fields) =>
            form.getFieldsError(fields).some((field) => field.errors.length)
          );
          if (invalidStep < 0 && assetExtras.current) assetExtras.current.open = true;
          setStep(Math.max(0, invalidStep));
          return;
        }
        if (!validateRouteStep()) {
          setStep(2);
          return;
        }
        const payload = buildCreatePayload(form.getFieldsValue(true));
        if (!payload) {
          setStep(3);
          return;
        }
        const created = await createCatalog.mutateAsync(payload);
        graph = { ...defaultProtocolRouteGraph(created.id), edges: draftRouteEdges };
        // The browser history entry survives refresh, with only the pending graph.
        pageDraft.saved(() =>
          setSearchParams(
            { ...catalogFilters(searchParams), tid: tenantId, created: created.id },
            { replace: true, state: { catalogRecovery: { tenantId, userId: user?.id, graph } } }
          )
        );
      }
      if (!graph) return;
      await catalogApi.putProtocolRouteGraph(graph.modelId, graph);
      if (
        graph.edges.some(
          (edge) =>
            edge.strategy !== 'reject' && isGenerativeProtocolRouteProtocol(edge.ingressProtocol)
        )
      )
        await checkSavedChatModel(graph.modelId, (text) => message.warning(text));
      message.success('渠道模型已保存');
      navigate(modelPath(graph.modelId), { replace: true });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存失败');
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  };

  if (createdId) {
    const created =
      pendingGraph && createCatalog.data?.id === createdId ? createCatalog.data : undefined;
    const modelName = created?.displayName || created?.upstreamModelName || created?.modelId;
    const retry = pendingGraph && (
      <PrimaryActionButton loading={submitting} onClick={() => void handleSubmit()}>
        重试保存协议路由
      </PrimaryActionButton>
    );
    return (
      <ProPageContainer surface="admin" className="model-catalog-create-page">
        <div ref={stepRoot} className="model-catalog-create-content">
          {editingRoute && pendingGraph ? (
            <PagePanel title="编辑协议路由" className="model-catalog-create-panel">
              {saveError && <Alert showIcon type="warning" title={saveError} />}
              <ProtocolRouteTableEditor
                edges={pendingGraph.edges}
                onChange={(edges) =>
                  setSearchParams(searchParams, {
                    replace: true,
                    state: {
                      catalogRecovery: {
                        tenantId,
                        userId: user?.id,
                        graph: { ...pendingGraph, edges }
                      }
                    }
                  })
                }
              />
              <div className="model-catalog-create-actions">
                <Button onClick={() => setEditingRoute(false)}>返回结果</Button>
                {retry}
              </div>
            </PagePanel>
          ) : (
            <EnterpriseResult
              failure
              title={submitting ? '渠道模型已创建，正在保存协议路由' : '已创建模型，路由尚未保存'}
              description={
                saveError ||
                (pendingGraph
                  ? '无需重新创建模型。'
                  : '未找到当前账号的路由草稿，请进入模型详情确认配置。')
              }
              actions={
                <>
                  {pendingGraph && (
                    <Button type="text" disabled={submitting} onClick={() => setEditingRoute(true)}>
                      返回编辑
                    </Button>
                  )}
                  <Button
                    disabled={submitting}
                    onClick={() => navigate(modelPath(createdId), { replace: true })}
                  >
                    查看模型
                  </Button>
                  {retry}
                </>
              }
            >
              <FieldGrid
                columns={1}
                items={[
                  {
                    label: '渠道模型',
                    value: <CopyableText value={createdId}>{modelName || createdId}</CopyableText>
                  },
                  {
                    label: '渠道信息',
                    value: (
                      <Tag color="processing" bordered={false}>
                        已创建
                      </Tag>
                    )
                  },
                  {
                    label: '协议路由',
                    value: (
                      <Space wrap size="small">
                        <Tag color="warning" bordered={false}>
                          {submitting ? '保存中' : pendingGraph ? '待保存' : '待确认'}
                        </Tag>
                        {pendingGraph && (
                          <span>
                            已开启{' '}
                            {pendingGraph.edges.filter((edge) => edge.strategy !== 'reject').length}{' '}
                            条通路
                          </span>
                        )}
                      </Space>
                    )
                  }
                ]}
              />
            </EnterpriseResult>
          )}
        </div>
      </ProPageContainer>
    );
  }

  return (
    <ProPageContainer surface="admin" className="model-catalog-create-page">
      <div className={step === 3 ? undefined : 'enterprise-detail-grid'}>
        <div ref={stepRoot} className="model-catalog-create-content">
          <PagePanel className="model-catalog-create-panel">
            {step !== 3 && (
              <EnterpriseDetailHeader
                icon={Box}
                title={step === 0 ? '标准模型资产' : STEP_ITEMS[step].title}
                description={`第 ${step + 1} 步，共 ${STEP_ITEMS.length} 步`}
              />
            )}
            {providersQuery.isError && (
              <Alert
                showIcon
                type="error"
                title="供应商资料加载失败"
                description={providersQuery.error.message}
                action={
                  <Button onClick={() => void providersQuery.refetch()}>重试加载供应商</Button>
                }
              />
            )}
            {saveError && (
              <Alert showIcon type="error" title="渠道模型保存失败" description={saveError} />
            )}
            {providersQuery.isSuccess && !providers.length && (
              <Alert
                showIcon
                type="warning"
                title="尚未接入供应商"
                description="添加模型前，请先配置上游服务地址和凭据。"
                action={
                  <Button
                    onClick={() =>
                      navigate(
                        rebaseAdminHref(tenantRoute(tenantId, 'endpoints'), location.pathname)
                      )
                    }
                  >
                    前往供应商
                  </Button>
                }
              />
            )}
            <ol className="model-catalog-create-steps" data-final={step === 3 || undefined}>
              {step === 3 && (
                <li>
                  <Button
                    type="text"
                    aria-label="返回"
                    icon={<ArrowLeft size={16} />}
                    disabled={submitting}
                    onClick={leave}
                  />
                </li>
              )}
              {STEP_ITEMS.map((item, index) => (
                <li
                  key={item.title}
                  aria-current={step === index ? 'step' : undefined}
                  data-done={index < step || undefined}
                >
                  {index < step ? (
                    <ListItemButton
                      variant="row"
                      disabled={submitting}
                      onClick={() => setStep(index)}
                    >
                      <span className="model-catalog-create-step-index">
                        <Check size={14} aria-hidden />
                      </span>
                      {item.title}
                    </ListItemButton>
                  ) : (
                    <span>
                      <span className="model-catalog-create-step-index">{index + 1}</span>
                      {item.title}
                    </span>
                  )}
                </li>
              ))}
            </ol>
            {step === 3 && (
              <div className="model-catalog-create-selection">
                <Layers size={20} aria-hidden />
                <strong>{selectedAsset?.officialName || selectedAsset?.baseModelName}</strong>
                <span>{selectedProviderId && providersById.get(selectedProviderId)?.name}</span>
              </div>
            )}

            <Form
              form={form}
              layout="vertical"
              onValuesChange={pageDraft.changed}
              className="model-catalog-create-form"
              disabled={submitting}
              initialValues={{
                modelSource: 'unknown',
                priceUnit: DEFAULT_MODEL_PRICE_INPUT_UNIT,
                priceTiers: [defaultModelCatalogPriceTierValue()]
              }}
            >
              <div
                className="model-catalog-create-fields"
                style={{ display: step === 0 ? 'block' : 'none' }}
              >
                {hasModelHub ? (
                  <ModelCatalogForm<CatalogForm>
                    form={form}
                    omitFormWrapper
                    showSectionTitles={false}
                    sections={['asset']}
                    priceMode="tiers"
                    providerOptions={catalogProviderOptions}
                    modelSpecsQuery={modelSpecsQuery}
                    renderAssetDetails={(spec, fields) => (
                      <div className="model-detail-shortcuts">
                        {spec && (
                          <FieldGrid
                            columns={1}
                            items={[
                              { label: '发布方', value: spec.publisher || spec.vendor },
                              {
                                label: '用途',
                                value: spec.modelTypes.map(modelTypeLabel).join(' · ')
                              },
                              {
                                label: '模态',
                                value: spec.modalities.map(modelTypeLabel).join(' · ')
                              },
                              {
                                label: '工具调用',
                                value: spec.modelFeatures.some(
                                  (value) => value.toLowerCase() === 'tools'
                                )
                                  ? '支持'
                                  : '未声明'
                              }
                            ]}
                          />
                        )}
                        <Disclosure ref={assetExtras}>
                          <Disclosure.Summary>多语言与补充信息</Disclosure.Summary>
                          {fields}
                        </Disclosure>
                      </div>
                    )}
                  />
                ) : (
                  <Alert
                    type="warning"
                    showIcon
                    title="社区模型库未启用"
                    description="请联系管理员配置社区模型库，再选择标准模型资产。"
                  />
                )}
              </div>

              <div
                className="model-catalog-create-fields"
                style={{ display: step === 1 ? 'block' : 'none' }}
              >
                <ModelCatalogForm<CatalogForm>
                  form={form}
                  omitFormWrapper
                  showSectionTitles={false}
                  sections={['channel']}
                  priceMode="tiers"
                  providerOptions={catalogProviderOptions}
                  modelSpecsQuery={modelSpecsQuery}
                  providerPlaceholder="先在「供应商」中接入"
                  checkingModel={checkingUpstreamModel}
                  onCheckModel={() => void handleCheckUpstreamModel()}
                />
              </div>

              <div style={{ display: step === 2 ? 'block' : 'none' }}>
                <Space orientation="vertical" size={12} style={{ width: '100%' }}>
                  {!selectedProviderId ? (
                    <Alert showIcon type="warning" title="请先完成渠道信息中的供应商选择" />
                  ) : null}
                  {!seedPreview.ok && hasOpenProtocolRoute(draftRouteEdges) ? (
                    <Alert showIcon type="error" title={seedPreview.reason} />
                  ) : null}
                  {selectedProviderId && !hasOpenProtocolRoute(draftRouteEdges) ? (
                    <Alert
                      showIcon
                      type="info"
                      title="还没有开通的协议通路"
                      description="点击「查看全部协议组合」，至少将一组入口协议设为原生或通路后再继续。"
                    />
                  ) : null}
                  <ProtocolRouteTableEditor
                    edges={draftRouteEdges}
                    disabled={submitting}
                    onChange={(edges) => {
                      pageDraft.changed();
                      setDraftRouteEdges(edges);
                    }}
                  />
                </Space>
              </div>

              <div style={{ display: step === 3 ? 'block' : 'none' }}>
                <ModelCatalogForm<CatalogForm>
                  form={form}
                  omitFormWrapper
                  showSectionTitles={false}
                  sections={['pricing']}
                  priceMode="tiers"
                  providerOptions={catalogProviderOptions}
                  modelSpecsQuery={modelSpecsQuery}
                />
              </div>
            </Form>

            {step !== 3 && hasModelHub && (
              <StatusNotice tone="info">
                {
                  [
                    '选择资产后，渠道将继承对应的能力声明。',
                    '上游模型 ID 必须与供应商提供的标识完全一致。',
                    '保存前至少开启一条协议通路。'
                  ][step]
                }
              </StatusNotice>
            )}
            <div className="model-catalog-create-actions">
              {step === 3 && (
                <Text type="secondary" className="model-catalog-create-step-name">
                  第 {step + 1} 步，共 {STEP_ITEMS.length} 步
                </Text>
              )}
              <Button type="text" disabled={submitting} onClick={leave}>
                取消
              </Button>
              {step > 0 && (
                <Button disabled={submitting} onClick={goPrev}>
                  上一步
                </Button>
              )}
              {step < STEP_ITEMS.length - 1 ? (
                <PrimaryActionButton disabled={!hasModelHub} onClick={() => void goNext()}>
                  下一步
                </PrimaryActionButton>
              ) : (
                <PrimaryActionButton loading={submitting} onClick={() => void handleSubmit()}>
                  创建模型
                </PrimaryActionButton>
              )}
            </div>
          </PagePanel>
        </div>
        {step !== 3 && (
          <ModelInfoPanel
            title="模型信息"
            items={[
              { label: '企业', value: tenant?.name || tenantId },
              {
                label: '标准资产',
                value: selectedAsset?.officialName || selectedAsset?.baseModelName || '待选择'
              },
              {
                label: '计价单位',
                value: `${pricing.currency === 'USD' ? '美元' : '元'} / ${pricing.displayUnit === '1k' ? '千' : '百万'} Token`
              }
            ]}
          />
        )}
      </div>
    </ProPageContainer>
  );
}

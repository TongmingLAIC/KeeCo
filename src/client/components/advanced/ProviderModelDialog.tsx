import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  Alert,
  Button,
  Checkbox,
  Collapse,
  Form,
  FormFull,
  FormSection,
  Input,
  InputNumber,
  Modal,
  Radio,
  Select,
  Switch,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { isSetupLanguageProtocol, type LanguageProtocol } from '@keeco/contracts/language-protocol';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { ModelParameterProfileEditor } from './ModelNativeCapabilitiesFields';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { requiresManualModelRegistration } from '@keeco/contracts/omniroute/model-service-setup';
import { providerCatalogModel } from '@keeco/contracts/provider-catalog-model';
import { sha256Hex } from '@keeco/contracts/sha256';
import {
  isSpeechSynthesisFormat,
  isVolcengineSpeechProtocol,
  SPEECH_SYNTHESIS_PROTOCOL,
  SPEECH_SYNTHESIS_FORMATS,
  type SpeechSynthesisFormat
} from '@keeco/shared/domain';
import type {
  CreateCatalogRequest,
  DiscoveredProviderModel,
  ModelParameterProfile,
  ModelProtocol,
  CatalogView,
  ProviderView,
  DiscoverProviderModelsResponse,
  UpdateCatalogRequest
} from '@keeco/shared/api/types';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { useModelServices } from '@keeco/shared/hooks/modelServices';
import { formatTokenWindow } from '@keeco/shared/format';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  modelConnectionOptions,
  modelLanguageProtocol,
  serviceState
} from '@keeco/shared/modelConfiguration';
import {
  modelInputLabels,
  reportedModelCapabilityLabels
} from '@keeco/shared/composerModelCapabilities';
import {
  recommendedModelConfig,
  recommendedModelFields,
  type ModelInputModality,
  type RecommendedModelConfig
} from '@keeco/shared/selfModelRecommendation';
import './ProviderModelDialog.css';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

interface SelfModelValues {
  upstreamModelId?: string;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
}

const optionalModalities = ['image', 'audio', 'video'] as const satisfies ModelInputModality[];

function RecommendationLabels({
  recommendation,
  model
}: {
  recommendation: RecommendedModelConfig;
  model: DiscoveredProviderModel;
}) {
  const labels = [
    ...(recommendation.contextLength ? [formatTokenWindow(recommendation.contextLength)] : []),
    ...reportedModelCapabilityLabels(model)
  ];
  if (!labels.length) return null;
  return (
    <span className="self-model-features">
      {labels.map((label) => (
        <span key={label}>{label}</span>
      ))}
    </span>
  );
}

/**
 * Adds models to a service the user already connected, or edits one of them. Saving never
 * calls the model: verifying a model and making it the default stay with the list row.
 */
export function ProviderModelDialog({
  scope,
  discover,
  create,
  update,
  initialProtocol,
  provider,
  models,
  editing,
  onClose,
  onEditConnection
}: {
  scope: 'personal' | 'enterprise';
  initialProtocol?: LanguageProtocol;
  discover?: (id: string, protocol?: LanguageProtocol) => Promise<DiscoverProviderModelsResponse>;
  create: { isPending: boolean; mutateAsync(body: CreateCatalogRequest): Promise<CatalogView> };
  update: {
    isPending: boolean;
    mutateAsync(input: { id: string; body: UpdateCatalogRequest }): Promise<CatalogView>;
  };
  provider: ProviderView;
  /** Every model already registered under this service. */
  models: CatalogView[];
  /** Present to edit this model; absent to add models to the service. */
  editing?: CatalogView;
  onClose(): void;
  onEditConnection?(): void;
}) {
  useInterfaceLanguage();
  useModelServices();
  const queryClient = useQueryClient();
  const [form] = Form.useForm<SelfModelValues>();
  const options = modelConnectionOptions(provider);
  const operations = options.operations.filter(
    ({ protocol }) => hostCapability('modelOperations') || protocol === 'dashscope.asr.realtime'
  );
  const [selectedSpeechFormat, setSpeechFormat] = useState<SpeechSynthesisFormat>(
    () =>
      models.map((model) => model.nativeProtocols?.find(isSpeechSynthesisFormat)).find(Boolean) ??
      'openai.audio.speech'
  );
  const speechFormats = SPEECH_SYNTHESIS_FORMATS.filter(
    ({ value }) => !options.routes || options.routes.some((route) => route.protocol === value)
  );
  const speechFormat = speechFormats.some(({ value }) => value === selectedSpeechFormat)
    ? selectedSpeechFormat
    : SPEECH_SYNTHESIS_PROTOCOL;
  const [selectedKind, setKind] = useState<ModelProtocol | 'chat'>();
  const kind =
    selectedKind ?? (options.languages.length ? 'chat' : (operations[0]?.protocol ?? 'chat'));
  const [selectedProtocol, setProtocol] = useState<LanguageProtocol>();
  const protocol =
    selectedProtocol ??
    [
      initialProtocol,
      ...models.map(modelLanguageProtocol),
      matchSetupProvider(provider.baseUrl)?.protocol,
      options.languages[0]?.value
    ].find((candidate) => options.languages.some(({ value }) => value === candidate)) ??
    'openai.chat';
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [modalities, setModalities] = useState<ModelInputModality[]>();
  const [error, setError] = useState('');
  const [creating, setCreating] = useState<string>();
  const working = useRef(false);
  const busy = create.isPending || update.isPending;
  const upstreamModelId = (Form.useWatch('upstreamModelId', form) ?? '').trim();
  const operation = kind === 'chat' ? undefined : operations.find((item) => item.protocol === kind);
  /** The route new models take, or the route of the model being edited. */
  const route: ModelProtocol = editing
    ? ((scope === 'personal' ? editing.sessionProtocol : undefined) ??
      modelLanguageProtocol(editing) ??
      editing.nativeProtocols?.[0] ??
      'openai.chat')
    : kind === SPEECH_SYNTHESIS_PROTOCOL
      ? speechFormat
      : (operation?.protocol ?? protocol);
  const configurable = editing ? isSetupLanguageProtocol(route) : kind === 'chat';
  const storedProfile = editing?.protocolCapabilities?.[route]?.parameterProfile;
  const [profile, setProfile] = useState<ModelParameterProfile | null | undefined>(storedProfile);
  const canOverride =
    scope === 'personal' &&
    hostCapability('modelOperations') &&
    configurable &&
    Boolean(editing || upstreamModelId);
  const inheritedProfile =
    editing && editing.upstreamModelId === upstreamModelId
      ? editing.sessionParameterProfile
      : undefined;
  const invalidProfile = interfaceCopy('模型参数配置无效，请检查协议、控件、选项和绑定字段。');
  const speechSynthesis = kind === SPEECH_SYNTHESIS_PROTOCOL;
  const supported =
    !!editing ||
    (configurable ? options.languages.some(({ value }) => value === protocol) : !!operation);
  const manualOnly =
    isVolcengineSpeechProtocol(route) ||
    !discover ||
    !supported ||
    (!configurable && !!options.routes) ||
    requiresManualModelRegistration(provider.baseUrl, configurable ? protocol : undefined);
  const discoverable = provider.status === 'active' && provider.credentialStatus === 'ok';
  const discovery = useQuery({
    queryKey: [scope, 'model-discovery', provider.id, provider.updatedAt, route],
    queryFn: discover
      ? async () => {
          const result = await discover(provider.id, configurable ? protocol : undefined);
          void queryClient.invalidateQueries({
            queryKey: scope === 'personal' ? queryKeys.selfMaas.models : queryKeys.catalog
          });
          void queryClient.invalidateQueries({ queryKey: queryKeys.selfModels });
          return result;
        }
      : skipToken,
    enabled: !editing && !manualOnly && discoverable,
    retry: false,
    staleTime: 60_000
  });
  const discovered = useMemo(
    () => [
      ...new Map(
        (discovery.data?.data ?? [])
          .filter((row) => row.id.trim())
          .map((row) => [row.id, row] as const)
      ).values()
    ],
    [discovery.data]
  );
  const registered = new Map<string, CatalogView>(
    models.flatMap((model) =>
      (model.nativeProtocols ?? []).map(
        (native) => [`${native}\n${model.upstreamModelId}`, model] as const
      )
    )
  );
  const registeredKey = (id: string): string => `${route}\n${id}`;
  const recommend = (id: string, row?: DiscoveredProviderModel) =>
    recommendedModelConfig({ baseUrl: provider.baseUrl, upstreamModelId: id, discovered: row });
  const recommendation = configurable
    ? recommend(
        upstreamModelId,
        discovered.find((row) => row.id === upstreamModelId)
      )
    : undefined;
  const storedModalities = editing?.protocolCapabilities?.[route]?.inputModalities;
  const activeModalities = modalities ??
    storedModalities ??
    recommendation?.inputModalities ?? ['text'];
  const toggleModality = (modality: (typeof optionalModalities)[number], checked: boolean) => {
    const updated = new Set<ModelInputModality>(['text', ...activeModalities]);
    if (checked) updated.add(modality);
    else updated.delete(modality);
    setModalities([...updated]);
  };
  const query = search.trim().toLowerCase();
  // A provider's model list carries no protocol. Speech synthesis is inferred from the
  // declared audio output or an upstream id that names speech, the words that also keep a
  // model out of the chat candidates. Matches only move to the front: searching still
  // covers every model, so a speech model the provider did not label stays reachable.
  const matchesSpeechSynthesis = (row: DiscoveredProviderModel) =>
    row.providerCapabilities?.includes('audio-output') === true || /tts|speech|audio/i.test(row.id);
  const matching = speechSynthesis ? discovered.filter(matchesSpeechSynthesis) : [];
  const visible = (
    matching.length
      ? [...matching, ...discovered.filter((row) => !matchesSpeechSynthesis(row))]
      : discovered
  ).filter((row) =>
    [row.id, row.displayName, row.ownedBy].some((value) => value?.toLowerCase().includes(query))
  );
  const changeSource = (nextKind: ModelProtocol | 'chat', nextProtocol?: LanguageProtocol) => {
    setKind(nextKind);
    if (nextProtocol) setProtocol(nextProtocol);
    if (nextKind !== SPEECH_SYNTHESIS_PROTOCOL) setSpeechFormat('openai.audio.speech');
    setSelected(new Set());
    setModalities(undefined);
    setProfile(undefined);
    setSearch('');
    form.setFieldValue('upstreamModelId', '');
  };
  const createBody = (
    row: DiscoveredProviderModel,
    manual?: SelfModelValues
  ): CreateCatalogRequest => {
    const body = providerCatalogModel({
      providerId: provider.id,
      providerKey: provider.providerKey || provider.id,
      upstreamModelId: row.id,
      displayName: row.displayName,
      protocol: route,
      type: operation?.type ?? 'text',
      // A separately configured protocol of the same upstream model needs its own public alias.
      ...(models.some((model) => model.upstreamModelId === row.id)
        ? { modelId: 'model-' + sha256Hex(JSON.stringify([provider.id, row.id, route])) }
        : {})
    });
    if (!configurable) return body;
    const fields = recommendedModelFields(
      recommend(row.id, row),
      route,
      manual
        ? {
            contextLength: manual.contextLength,
            maxOutputTokens: manual.maxOutputTokens,
            ...(modalities ? { inputModalities: modalities } : {})
          }
        : {}
    );
    return {
      ...body,
      ...fields,
      ...(manual && canOverride && profile
        ? {
            protocolCapabilities: {
              [route]: { ...fields.protocolCapabilities?.[route], parameterProfile: profile }
            }
          }
        : {})
    };
  };
  const identityRules = [
    { required: Boolean(editing), whitespace: true, message: interfaceCopy('请填写模型 ID') },
    { max: 256 },
    {
      validator: (_rule: unknown, value: string | undefined) => {
        const id = value?.trim();
        if (!id)
          return editing || selected.size
            ? Promise.resolve()
            : Promise.reject(
                new Error(
                  interfaceCopy(
                    manualOnly ? '请填写模型 ID' : '打开列表中的模型开关，或填写模型 ID'
                  )
                )
              );
        const taken = registered.get(registeredKey(id));
        return taken && taken.id !== editing?.id
          ? Promise.reject(new Error(interfaceCopy('这个模型已添加')))
          : Promise.resolve();
      }
    }
  ];
  const submit = async (values: SelfModelValues) => {
    if (working.current || !supported || (canOverride && profile === null)) return;
    working.current = true;
    setError('');
    try {
      if (editing) {
        const body: UpdateCatalogRequest = {};
        const id = values.upstreamModelId?.trim();
        if (id && id !== editing.upstreamModelId) {
          body.upstreamModelId = id;
          // A display name nobody chose keeps following the ID.
          if (!editing.displayName || editing.displayName === editing.upstreamModelId)
            body.name = id;
        }
        if ((values.contextLength || undefined) !== (editing.contextLength || undefined))
          body.contextLength = values.contextLength || null;
        if ((values.maxOutputTokens || undefined) !== (editing.maxOutputTokens || undefined))
          body.maxOutputTokens = values.maxOutputTokens || null;
        if (
          configurable &&
          modalities &&
          (modalities.length !== storedModalities?.length ||
            modalities.some((modality) => !storedModalities?.includes(modality)))
        )
          body.protocolCapabilities = {
            ...editing.protocolCapabilities,
            [route]: { ...editing.protocolCapabilities?.[route], inputModalities: modalities }
          };
        if (canOverride && JSON.stringify(profile) !== JSON.stringify(storedProfile)) {
          const capabilities = { ...(body.protocolCapabilities ?? editing.protocolCapabilities) };
          const current = { ...capabilities[route] };
          if (profile) current.parameterProfile = profile;
          else delete current.parameterProfile;
          capabilities[route] = current;
          body.protocolCapabilities = capabilities;
        }
        if (Object.keys(body).length) await update.mutateAsync({ id: editing.id, body });
        onClose();
        return;
      }
      const manualId = values.upstreamModelId?.trim();
      const targets = [
        ...discovered.filter((row) => selected.has(row.id) && row.id !== manualId),
        ...(manualId
          ? [{ id: manualId, ...(discovered.find((row) => row.id === manualId) ?? {}) }]
          : [])
      ];
      const created: string[] = [];
      for (const row of targets) {
        setCreating(row.id);
        try {
          created.push(
            (await create.mutateAsync(createBody(row, row.id === manualId ? values : undefined))).id
          );
        } catch (reason) {
          if (
            row.id === manualId &&
            profile &&
            reason instanceof ApiError &&
            apiProblemCode(reason) === 'modelhub_invalid_request'
          ) {
            setError(invalidProfile);
            setSelected(new Set(targets.slice(created.length).map((row) => row.id)));
            return;
          }
          break;
        }
      }
      // Whatever was not created stays switched on or typed, ready for another attempt.
      setSelected(new Set(targets.slice(created.length).map((row) => row.id)));
      if (created.length < targets.length) {
        setError(interfaceCopy(created.length ? '其余模型添加失败，请重试' : '添加失败，请重试'));
        return;
      }
      onClose();
    } catch (reason) {
      setError(
        profile &&
          reason instanceof ApiError &&
          apiProblemCode(reason) === 'modelhub_invalid_request'
          ? invalidProfile
          : interfaceCopy('保存失败，请重试')
      );
    } finally {
      setCreating(undefined);
      working.current = false;
    }
  };
  const pending =
    [...selected].filter((id) => id !== upstreamModelId).length + (upstreamModelId ? 1 : 0);
  return (
    <Modal
      open
      className="self-model-dialog"
      title={interfaceCopy(editing ? '编辑模型' : '添加模型')}
      overlaySize="standard"
      okText={
        editing
          ? interfaceCopy('保存')
          : pending > 1
            ? `${interfaceCopy('添加')} (${pending})`
            : interfaceCopy('添加')
      }
      cancelText={interfaceCopy('取消')}
      confirmLoading={busy}
      okButtonProps={{ disabled: !supported || (canOverride && profile === null) }}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: false }}
      onCancel={busy ? undefined : onClose}
      onOk={() => form.submit()}
    >
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        disabled={busy || !supported}
        initialValues={{
          upstreamModelId: editing?.upstreamModelId ?? '',
          contextLength: editing?.contextLength || undefined,
          maxOutputTokens: editing?.maxOutputTokens ?? undefined
        }}
        onFinish={(values) => void submit(values)}
      >
        {error && <Alert type="error" showIcon role="alert" title={error} />}
        {!supported && (
          <Alert
            type="warning"
            showIcon
            title={interfaceCopy('当前设备或连接不支持此模型服务。')}
          />
        )}
        {!editing && (
          <Form.Item label={interfaceCopy('类型')}>
            <Select
              showSearch={{ optionFilterProp: 'label' }}
              aria-label={interfaceCopy('类型')}
              value={kind}
              onChange={(next) => changeSource(next)}
              options={[
                ...(options.languages.length
                  ? [{ value: 'chat', label: interfaceCopy('对话') }]
                  : []),
                ...operations.map((item) => ({
                  value: item.protocol,
                  label: interfaceCopy(item.label)
                }))
              ]}
            />
          </Form.Item>
        )}
        {configurable && !editing && options.languages.length > 1 && (
          <Form.Item label={interfaceCopy('接口格式')}>
            <Radio.Group
              aria-label={interfaceCopy('接口格式')}
              value={protocol}
              options={options.languages}
              onChange={(event) => changeSource('chat', event.target.value as LanguageProtocol)}
            />
          </Form.Item>
        )}
        {speechSynthesis && !editing && speechFormats.length > 1 && (
          <Form.Item label={interfaceCopy('接口格式')}>
            <Radio.Group
              aria-label={interfaceCopy('接口格式')}
              value={speechFormat}
              options={speechFormats.map(({ value, label }) => ({
                value,
                label: interfaceCopy(label)
              }))}
              onChange={(event) => {
                setSpeechFormat(event.target.value as SpeechSynthesisFormat);
                setSelected(new Set());
                setSearch('');
                form.setFieldValue('upstreamModelId', '');
              }}
            />
          </Form.Item>
        )}
        {!editing && !manualOnly && (
          <FormSection title={interfaceCopy('从服务获取')}>
            <FormFull>
              {!discoverable ? (
                <Alert
                  type="warning"
                  showIcon
                  title={interfaceCopy(serviceState(provider))}
                  {...(onEditConnection
                    ? {
                        action: (
                          <Button type="text" onClick={onEditConnection}>
                            {interfaceCopy('编辑连接')}
                          </Button>
                        )
                      }
                    : {})}
                />
              ) : (
                <>
                  <div className="self-model-discovery-tools">
                    <UnifiedSearchInput
                      type="search"
                      aria-label={interfaceCopy('搜索模型')}
                      placeholder={interfaceCopy('搜索模型')}
                      value={search}
                      onChange={setSearch}
                      allowClear
                    />
                    <Button
                      variant="outlined"
                      icon={<RefreshCw size={15} />}
                      loading={discovery.isFetching}
                      disabled={busy}
                      onClick={() => void discovery.refetch()}
                    >
                      {interfaceCopy('刷新')}
                    </Button>
                  </div>
                  {discovery.isError ? (
                    <Alert
                      type="error"
                      showIcon
                      title={interfaceCopy('模型列表加载失败')}
                      action={
                        <Button type="text" onClick={() => void discovery.refetch()}>
                          {interfaceCopy('重试')}
                        </Button>
                      }
                    />
                  ) : discovery.isPending ? (
                    <ContentLoadingIsolation>
                      <ContentState busy title={interfaceCopy('读取中')} />
                    </ContentLoadingIsolation>
                  ) : !discovered.length ? (
                    <p className="self-model-list-note" role="status">
                      {interfaceCopy('服务未返回模型列表')}
                    </p>
                  ) : !visible.length ? (
                    <p className="self-model-list-note" role="status">
                      {interfaceCopy('没有匹配的模型')}
                    </p>
                  ) : (
                    <ul className="self-model-list" aria-label={interfaceCopy('服务提供的模型')}>
                      {visible.map((row) => {
                        const added = registered.get(registeredKey(row.id));
                        const name =
                          row.displayName && row.displayName !== row.id
                            ? `${row.displayName} · ${row.id}`
                            : row.id;
                        return (
                          <li
                            key={row.id}
                            className="self-model-choice"
                            data-added={added ? true : undefined}
                          >
                            <span className="self-model-choice-copy">
                              <strong>{name}</strong>
                              {configurable && (
                                <RecommendationLabels
                                  recommendation={recommend(row.id, row)}
                                  model={row}
                                />
                              )}
                            </span>
                            {added && (
                              <span className="self-model-added">{interfaceCopy('已添加')}</span>
                            )}
                            {/* A registered model is switched from the service's own list. */}
                            <Switch
                              checked={added ? added.status !== 'disabled' : selected.has(row.id)}
                              disabled={Boolean(added) || busy}
                              loading={creating === row.id}
                              aria-label={name}
                              onChange={(checked) =>
                                setSelected((current) => {
                                  const next = new Set(current);
                                  if (checked) next.add(row.id);
                                  else next.delete(row.id);
                                  return next;
                                })
                              }
                            />
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </FormFull>
          </FormSection>
        )}
        <FormSection title={editing || manualOnly ? undefined : interfaceCopy('手动添加')}>
          <FormFull>
            <Form.Item
              name="upstreamModelId"
              label={interfaceCopy(route === 'volcengine.tts.http' ? '资源 ID' : '模型 ID')}
              rules={identityRules}
              // While adding, an empty ID is fine as long as the list above supplies the models.
              {...(editing ? {} : { validateTrigger: 'onSubmit' })}
            >
              <Input
                autoComplete="off"
                spellCheck={false}
                maxLength={256}
                onChange={() => {
                  if (!editing) setProfile(undefined);
                }}
              />
            </Form.Item>
          </FormFull>
          {configurable && (
            <>
              <Form.Item name="contextLength" label={interfaceCopy('上下文窗口')}>
                <InputNumber
                  min={1}
                  precision={0}
                  placeholder={recommendation?.contextLength?.toString()}
                  className="self-model-number"
                />
              </Form.Item>
              <Form.Item name="maxOutputTokens" label={interfaceCopy('最大输出 Token 数')}>
                <InputNumber
                  min={1}
                  max={2147483647}
                  precision={0}
                  placeholder={recommendation?.maxOutputTokens?.toString()}
                  className="self-model-number"
                />
              </Form.Item>
              <FormFull>
                <Form.Item label={interfaceCopy('输入类型')}>
                  <div
                    className="self-model-input-types"
                    role="group"
                    aria-label={interfaceCopy('输入类型')}
                  >
                    <Checkbox checked disabled>
                      {interfaceCopy(modelInputLabels.text)}
                    </Checkbox>
                    {optionalModalities.map((modality) => (
                      <Checkbox
                        key={modality}
                        checked={activeModalities.includes(modality)}
                        onChange={(event) => toggleModality(modality, event.target.checked)}
                      >
                        {interfaceCopy(modelInputLabels[modality])}
                      </Checkbox>
                    ))}
                  </div>
                </Form.Item>
              </FormFull>
              {canOverride && (
                <FormFull>
                  <Collapse
                    size="small"
                    items={[
                      {
                        key: 'parameters',
                        label: interfaceCopy('会话参数（JSON）'),
                        children: (
                          <>
                            <p>
                              {interfaceCopy(
                                '在 controls 中配置会话输入框模型菜单里的推理强度等选项。仅对当前模型的 {{protocol}} 接口生效，留空时使用服务默认设置。',
                                { protocol: route }
                              )}
                            </p>
                            <Form.Item
                              validateStatus={profile === null ? 'error' : undefined}
                              help={profile === null ? invalidProfile : undefined}
                            >
                              <ModelParameterProfileEditor
                                label={interfaceCopy('会话参数（JSON）')}
                                value={profile}
                                inherited={inheritedProfile}
                                onChange={(next) => {
                                  setError('');
                                  setProfile(next);
                                }}
                              />
                            </Form.Item>
                            {profile !== undefined ? (
                              <Button onClick={() => setProfile(undefined)}>
                                {interfaceCopy('恢复默认')}
                              </Button>
                            ) : (
                              inheritedProfile && (
                                <Button onClick={() => setProfile(inheritedProfile)}>
                                  {interfaceCopy('编辑默认参数的副本')}
                                </Button>
                              )
                            )}
                          </>
                        )
                      }
                    ]}
                  />
                </FormFull>
              )}
            </>
          )}
        </FormSection>
      </Form>
    </Modal>
  );
}

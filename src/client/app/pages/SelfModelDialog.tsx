import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  Alert,
  Button,
  Checkbox,
  Disclosure,
  Form,
  FormFull,
  FormSection,
  Input,
  InputNumber,
  Modal,
  Radio,
  Select,
  Spin,
  Switch,
  UnifiedSearchInput
} from '@keeco/components/basic';
import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { selfMaasProvidersApi } from '@keeco/shared/api';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { hasMobileNativeCarrier } from '@keeco/shared/api/mobileNativeTransport';
import type {
  CreateCatalogRequest,
  DiscoveredProviderModel,
  ModelProtocol,
  SelfMaasCatalogView,
  SelfMaasProviderView,
  UpdateCatalogRequest
} from '@keeco/shared/api/types';
import { useCreateSelfMaasModel, useUpdateSelfMaasModel } from '@keeco/shared/hooks';
import { formatTokenWindow } from '@keeco/shared/format';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  LANGUAGE_PROTOCOL_OPTIONS,
  catalogOperations,
  modelLanguageProtocol,
  serviceState
} from '@keeco/shared/modelConfiguration';
import { modelInputLabels } from '@keeco/shared/composerModelCapabilities';
import {
  recommendedModelConfig,
  recommendedModelFields,
  type ModelInputModality,
  type RecommendedModelConfig
} from '@keeco/shared/selfModelRecommendation';
import './SelfModelDialog.css';

interface SelfModelValues {
  upstreamModelId?: string;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
}

const sameMembers = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((member) => b.includes(member));

const optionalModality: ModelInputModality[] = ['image', 'video', 'audio'];

function RecommendationLabels({ recommendation }: { recommendation: RecommendedModelConfig }) {
  const labels = [
    ...(recommendation.contextLength ? [formatTokenWindow(recommendation.contextLength)] : []),
    ...(recommendation.inputModalities ?? [])
      .filter((modality) => modality !== 'text')
      .map((modality) => interfaceCopy(modelInputLabels[modality]))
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
export function SelfModelDialog({
  provider,
  models,
  editing,
  onClose,
  onEditConnection
}: {
  provider: SelfMaasProviderView;
  /** Every model already registered under this service. */
  models: SelfMaasCatalogView[];
  /** Present to edit this model; absent to add models to the service. */
  editing?: SelfMaasCatalogView;
  onClose(): void;
  onEditConnection?(): void;
}) {
  useInterfaceLanguage();
  const create = useCreateSelfMaasModel();
  const update = useUpdateSelfMaasModel();
  const [form] = Form.useForm<SelfModelValues>();
  const [kind, setKind] = useState<ModelProtocol | 'chat'>('chat');
  const [protocol, setProtocol] = useState<LanguageProtocol>(
    () =>
      models.map(modelLanguageProtocol).find(Boolean) ??
      matchSetupProvider(provider.baseUrl)?.protocol ??
      'openai.chat'
  );
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  /** Input kinds the user set by hand; until then a new model follows its recommendation. */
  const [modalities, setModalities] = useState<ModelInputModality[]>();
  const [error, setError] = useState('');
  const [creating, setCreating] = useState<string>();
  const working = useRef(false);
  const busy = create.isPending || update.isPending;
  const upstreamModelId = (Form.useWatch('upstreamModelId', form) ?? '').trim();
  const operation =
    kind === 'chat' ? undefined : catalogOperations.find((item) => item.protocol === kind);
  /** The route new models take, or the route of the model being edited. */
  const route: ModelProtocol = editing
    ? (modelLanguageProtocol(editing) ?? editing.nativeProtocols?.[0] ?? 'openai.chat')
    : (operation?.protocol ?? protocol);
  const configurable = editing ? modelLanguageProtocol(editing) !== undefined : kind === 'chat';
  const discoverable = provider.status === 'active' && provider.credentialStatus === 'ok';
  const discovery = useQuery({
    queryKey: ['self', 'maas', 'discovery', provider.id, route],
    queryFn: () =>
      selfMaasProvidersApi.discoverModels(provider.id, configurable ? protocol : undefined),
    enabled: !editing && discoverable,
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
  const registered = new Map<string, SelfMaasCatalogView>(
    models.map((model) => [`${model.nativeProtocols?.[0] ?? ''}\n${model.upstreamModelId}`, model])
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
  const activeModalities = useMemo<ModelInputModality[]>(() => {
    const stored = editing?.protocolCapabilities?.[route]?.inputModalities;
    return modalities ?? stored ?? recommendation?.inputModalities ?? ['text'];
  }, [editing, modalities, recommendation?.inputModalities, route]);
  const query = search.trim().toLowerCase();
  const visible = discovered.filter((row) =>
    [row.id, row.displayName, row.ownedBy].some((value) => value?.toLowerCase().includes(query))
  );
  const changeSource = (nextKind: ModelProtocol | 'chat', nextProtocol?: LanguageProtocol) => {
    setKind(nextKind);
    if (nextProtocol) setProtocol(nextProtocol);
    setSelected(new Set());
    setModalities(undefined);
    setSearch('');
    form.setFieldValue('upstreamModelId', '');
  };
  const toggleModality = (modality: ModelInputModality, checked: boolean) =>
    setModalities(
      checked
        ? [...activeModalities, modality]
        : activeModalities.filter((item) => item !== modality)
    );
  const createBody = (
    row: DiscoveredProviderModel,
    manual?: SelfModelValues
  ): CreateCatalogRequest => {
    const body: CreateCatalogRequest = {
      providerId: provider.id,
      // A correlation token, never an entity ID; the catalog assigns the row its own ID.
      modelId: `model-${createClientCorrelationToken().slice('client:'.length)}`,
      upstreamModelId: row.id,
      name: row.displayName || row.id,
      protocol: route,
      modelTypes: [operation?.type ?? 'text'],
      modelFeatures:
        operation?.protocol === 'dashscope.asr.realtime' ? ['realtime-transcription'] : []
    };
    if (!configurable) return body;
    return {
      ...body,
      ...recommendedModelFields(
        recommend(row.id, row),
        route,
        manual
          ? {
              contextLength: manual.contextLength,
              maxOutputTokens: manual.maxOutputTokens,
              inputModalities: modalities
            }
          : {}
      )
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
            : Promise.reject(new Error(interfaceCopy('打开列表中的模型开关，或填写模型 ID')));
        const taken = registered.get(registeredKey(id));
        return taken && taken.id !== editing?.id
          ? Promise.reject(new Error(interfaceCopy('这个模型已添加')))
          : Promise.resolve();
      }
    }
  ];
  const submit = async (values: SelfModelValues) => {
    if (working.current) return;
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
        const stored = editing.protocolCapabilities?.[route]?.inputModalities;
        if (configurable && modalities && !sameMembers(modalities, stored ?? []))
          body.protocolCapabilities = {
            ...editing.protocolCapabilities,
            [route]: { ...editing.protocolCapabilities?.[route], inputModalities: [...modalities] }
          };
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
        } catch {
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
    } catch {
      setError(interfaceCopy('保存失败，请重试'));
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
        disabled={busy}
        initialValues={{
          upstreamModelId: editing?.upstreamModelId ?? '',
          contextLength: editing?.contextLength || undefined,
          maxOutputTokens: editing?.maxOutputTokens ?? undefined
        }}
        onFinish={(values) => void submit(values)}
      >
        {error && <Alert type="error" showIcon role="alert" title={error} />}
        {!editing && (
          <Form.Item label={interfaceCopy('类型')}>
            <Select
              showSearch={{ optionFilterProp: 'label' }}
              aria-label={interfaceCopy('类型')}
              value={kind}
              onChange={(next) => changeSource(next)}
              options={[
                { value: 'chat', label: interfaceCopy('对话') },
                ...catalogOperations
                  .filter(
                    (item) =>
                      !hasMobileNativeCarrier() || item.protocol === 'dashscope.asr.realtime'
                  )
                  .map((item) => ({ value: item.protocol, label: interfaceCopy(item.label) }))
              ]}
            />
          </Form.Item>
        )}
        {configurable && !editing && !matchSetupProvider(provider.baseUrl) && (
          <Form.Item label={interfaceCopy('接口格式')}>
            <Radio.Group
              aria-label={interfaceCopy('接口格式')}
              value={protocol}
              options={LANGUAGE_PROTOCOL_OPTIONS}
              onChange={(event) => changeSource('chat', event.target.value as LanguageProtocol)}
            />
          </Form.Item>
        )}
        {!editing && (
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
                    <Spin />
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
                                <RecommendationLabels recommendation={recommend(row.id, row)} />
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
        <FormSection title={editing ? undefined : interfaceCopy('手动添加')}>
          <FormFull>
            <Form.Item
              name="upstreamModelId"
              label={interfaceCopy('模型 ID')}
              rules={identityRules}
              // While adding, an empty ID is fine as long as the list above supplies the models.
              {...(editing ? {} : { validateTrigger: 'onSubmit' })}
            >
              <Input autoComplete="off" spellCheck={false} maxLength={256} />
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
                <Disclosure className="self-model-advanced">
                  <Disclosure.Summary>{interfaceCopy('高级配置')}</Disclosure.Summary>
                  <div className="self-model-modalities">
                    <span>{interfaceCopy('输入类型')}</span>
                    <Checkbox checked disabled>
                      {interfaceCopy(modelInputLabels.text)}
                    </Checkbox>
                    {optionalModality.map((modality) => (
                      <Checkbox
                        key={modality}
                        checked={activeModalities.includes(modality)}
                        onChange={(event) => toggleModality(modality, event.target.checked)}
                      >
                        {interfaceCopy(modelInputLabels[modality])}
                      </Checkbox>
                    ))}
                  </div>
                </Disclosure>
              </FormFull>
            </>
          )}
        </FormSection>
      </Form>
    </Modal>
  );
}

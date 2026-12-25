import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice, type NoticeTone } from '@keeco/components/basic/StatusNotice';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { saveSpeechModel } from '@keeco/shared/api/speechModelPreference';
import { useSpeechModelPreferenceKey } from '@keeco/shared/hooks/useSpeechModelPreferenceKey';
import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import {
  ProviderKeyField,
  ProviderAdministration,
  ProviderMark
} from '@keeco/components/advanced/ProviderConnectionFields';
import { canSelectForChat, modelTypeLabel, serviceState } from '@keeco/shared/modelConfiguration';
import { reportedModelCapabilityLabels } from '@keeco/shared/composerModelCapabilities';
import { ModelUsageLine } from './ModelUsageLine';
import { TranscriptionCheck } from './TranscriptionCheck';
import { ModelActions } from '../model-services/modelAction';
import { SelfModelDialog } from './SelfModelDialog';
import type { UsageBreakdown } from '@keeco/shared/api';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import {
  Alert,
  App,
  Button,
  Form,
  Input,
  ListItemButton,
  Modal,
  Select,
  Switch,
  Tooltip,
  UnifiedSearchInput
} from '@keeco/components/basic';
import {
  useSelfModels,
  useSelfMaasProviders,
  useSelfMaasModels,
  useSelfUsage,
  useUpdateSelfMaasProvider,
  useDeleteSelfMaasProvider,
  useDeleteSelfMaasModel,
  useUpdateSelfMaasModel
} from '@keeco/shared/hooks';
import type { AuthorizedModel, SelfMaasCatalogView, SelfMaasProviderView } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { useUserDefaultModel } from '../../shared/hooks/useUserDefaultModel';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { ModelSetupWizard } from '../onboarding/ModelConnectionForm';
import { ModelServiceConnectionDialog } from '../model-services/ModelServiceConnectionDialog';
import { connectionReady } from '../model-services/serviceDirectory';
import detailIcon from '@keeco/shared/assets/mobile/models/settingsDetail.svg';
import infoIcon from '@keeco/shared/assets/mobile/models/info.svg';
import sheetModel from '@keeco/shared/assets/mobile/models/sheetModel.svg';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { DefaultModelSetup } from '../onboarding/DefaultModelSetup';
import { checkModelReadiness, modelCheckFailure } from '../onboarding/modelReadiness';
import './PersonalModelSettings.css';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { HostCapabilityUnavailable } from '@keeco/components/advanced/HostCapabilityUnavailable';

const addressLabel = (value: string) => {
  try {
    return new URL(value).host;
  } catch {
    return '地址无效';
  }
};
const fetchSpeechModels = optionalContribution<() => Promise<readonly { modelId: string }[]>>(
  'settings.speechModels',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/settings.speechModels.ts',
    { eager: true, import: 'default' }
  )
);
export function PersonalModelSettings({
  view = 'all',
  sharedSearch,
  focusedModel
}: {
  view?: 'all' | 'default' | 'services';
  sharedSearch?: string;
  focusedModel?: Pick<SelfMaasCatalogView, 'id' | 'providerId'>;
}) {
  const { user } = useAuth();
  const showAuthorizedModels = view === 'all';
  const available = useSelfModels({
    allOperations: true,
    scopeKey: authSubjectId(user),
    enabled: showAuthorizedModels && !!authSubjectId(user)
  });
  const providers = useSelfMaasProviders();
  const models = useSelfMaasModels();
  const modelOperations = hostCapability('modelOperations');
  const canChangeStatus = useHostFeature('modelStatus');
  const usage = useSelfUsage(
    { days: 30, sections: 'by_model,by_provider' },
    { enabled: modelOperations && view !== 'default' && !!authSubjectId(user), staleTime: 60_000 }
  );
  const [transcription, setTranscription] = useState<{ id: string; name: string }>();
  const speechPreferenceKey = useSpeechModelPreferenceKey();
  const [selectingSpeech, setSelectingSpeech] = useState(false);
  const defaults = useUserDefaultModel();
  const remove = useDeleteSelfMaasProvider();
  const removeModel = useDeleteSelfMaasModel();
  const updateModel = useUpdateSelfMaasModel();
  const { modal, message } = App.useApp();
  const [localSelectedId, setSelectedId] = useState<string>();
  const selectedId = focusedModel?.providerId ?? localSelectedId;
  const [openedService, setOpenedService] = useState<SelfMaasProviderView>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  useEffect(() => {
    setSelectedId(undefined);
  }, [sharedSearch]);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState<{ provider?: SelfMaasProviderView }>();
  const [editingModel, setEditingModel] = useState<SelfMaasCatalogView>();
  const [choosing, setChoosing] = useState<{ modelId?: string }>();
  const [testing, setTesting] = useState<string>();
  const [switching, setSwitching] = useState<string>();
  /** What the last test or switch of a model came to, shown beside that model. */
  const [notices, setNotices] = useState<Record<string, { tone: NoticeTone; text: string }>>({});
  const [error, setError] = useState('');
  const [localSearch, setLocalSearch] = useState('');
  const search = sharedSearch ?? localSearch;
  const services = providers.data ?? [];
  const filteredServices = services.filter((service) =>
    [
      service.name,
      service.alias,
      addressLabel(service.baseUrl),
      ...(models.data ?? [])
        .filter((model) => model.providerId === service.id)
        .flatMap((model) => [
          model.displayName,
          model.upstreamModelName,
          model.upstreamModelId,
          ...reportedModelCapabilityLabels(model)
        ])
    ].some((value) => value?.toLowerCase().includes(search.trim().toLowerCase()))
  );
  const selected = services.find((service) => service.id === selectedId);
  const providerModels = (models.data ?? []).filter((model) => model.providerId === selectedId);
  const visibleModels = focusedModel
    ? providerModels.filter((model) => model.id === focusedModel.id)
    : providerModels;
  const unavailable = selected && !connectionReady(selected);
  const refresh = () => {
    void providers.refetch();
    void models.refetch();
    void defaults.refetch();
    if (showAuthorizedModels) void available.refetch();
  };
  const openDefault = () => setChoosing({});
  async function useForSpeech(id: string) {
    if (!fetchSpeechModels || !speechPreferenceKey || selectingSpeech) return;
    setSelectingSpeech(true);
    try {
      if (!(await fetchSpeechModels()).some((model) => model.modelId === id)) {
        void message.error(interfaceCopy('转写模型不可用或授权已失效，请重新选择。'));
        return;
      }
      saveSpeechModel(speechPreferenceKey, id);
      void message.success(interfaceCopy('已设为转写模型'));
    } catch {
      void message.error(interfaceCopy('转写模型保存失败，请重试。'));
    } finally {
      setSelectingSpeech(false);
    }
  }

  const testNote = interfaceCopy('验证会产生少量用量。');
  async function testModel(model: SelfMaasCatalogView) {
    if (testing) return;
    setTesting(model.id);
    try {
      const result = await checkModelReadiness(model.id);
      const passed = result.status === 'available';
      setNotices((current) => ({
        ...current,
        [model.id]: {
          tone: passed ? 'success' : 'error',
          text: passed ? interfaceCopy('可用') : modelCheckFailure(result)
        }
      }));
    } catch {
      setNotices((current) => ({
        ...current,
        [model.id]: {
          tone: 'error',
          text: interfaceCopy('模型验证失败，请检查连接或选择其他模型。')
        }
      }));
    } finally {
      setTesting(undefined);
    }
  }
  async function toggleModel(model: SelfMaasCatalogView, enabled: boolean) {
    if (switching) return;
    setSwitching(model.id);
    setNotices((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => id !== model.id))
    );
    try {
      await updateModel.mutateAsync({
        id: model.id,
        body: { status: enabled ? 'enabled' : 'disabled' }
      });
      void defaults.refetch();
    } catch {
      // The switch follows the stored status, so a failed write leaves it where it was.
      setNotices((current) => ({
        ...current,
        [model.id]: {
          tone: 'error',
          text: interfaceCopy(enabled ? '启用失败，请重试' : '停用失败，请重试')
        }
      }));
    } finally {
      setSwitching(undefined);
    }
  }

  const deleteService = (service: SelfMaasProviderView) => {
    const count = (models.data ?? []).filter((model) => model.providerId === service.id).length;
    modal.confirm({
      title: interfaceCopy('删除服务'),
      content: `删除“${service.name}”及其 ${count} 个模型后，将无法继续使用此连接。`,
      okText: interfaceCopy('删除'),
      cancelText: interfaceCopy('取消'),
      okType: 'danger',
      onOk: async () => {
        try {
          await remove.mutateAsync(service.id);
          setOpenedService(undefined);
          setSelectedId(undefined);
          refresh();
        } catch {
          void message.error(interfaceCopy('删除失败，请重试'));
          throw new Error('delete_failed');
        }
      }
    });
  };
  return (
    <div className="personal-model-settings">
      {(view !== 'services' || focusedModel) && defaults.isError && (
        <Alert
          type="error"
          title={interfaceCopy('默认模型读取失败')}
          action={
            <Button type="text" onClick={() => void defaults.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      )}
      {modelOperations && usage.isError && view !== 'default' && (
        <Alert
          type="warning"
          title={interfaceCopy('用量统计暂不可用')}
          action={
            <Button type="text" onClick={() => void usage.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      )}
      {error && <Alert type="error" title={error} />}
      {focusedModel && !selected ? (
        <ContentState title={interfaceCopy('连接已不可用')} />
      ) : selected && (view !== 'services' || focusedModel) ? (
        <>
          {!focusedModel && (
            <>
              <div className="personal-model-toolbar">
                <Button
                  type="text"
                  icon={<ChevronLeft size={16} />}
                  onClick={() => {
                    setSelectedId(undefined);
                    setEditingModel(undefined);
                    setError('');
                  }}
                >
                  {interfaceCopy('全部服务')}
                </Button>
                <ProviderAdministration provider={selected} />
                <Button variant="outlined" onClick={() => setEditing(true)}>
                  {interfaceCopy('编辑连接')}
                </Button>
              </div>
              <div className="personal-model-service-heading">
                <ProviderMark name={selected.name} address={selected.baseUrl} />
                <div>
                  <h2>{selected.name}</h2>
                  <span>
                    {selected.baseUrl} · {interfaceCopy(serviceState(selected))}
                    {selected.apiKeyPreview && ' · ' + selected.apiKeyPreview}
                  </span>
                  {usage.isSuccess && (
                    <ModelUsageLine
                      row={usage.data.byProvider?.find((row) => row.id === selected.id)}
                    />
                  )}
                </div>
              </div>
              <div className="personal-model-toolbar">
                <h2>{interfaceCopy('模型')}</h2>
                <Button
                  variant="outlined"
                  icon={<Plus size={16} />}
                  disabled={selected.status !== 'active'}
                  onClick={() => setAdding({ provider: selected })}
                >
                  {interfaceCopy('添加模型')}
                </Button>
              </div>
            </>
          )}
          {models.isError ? (
            <Alert
              type="error"
              title={interfaceCopy('模型读取失败')}
              action={
                <Button type="text" onClick={() => void models.refetch()}>
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          ) : models.isPending ? (
            <ContentState busy title={interfaceCopy('读取中')} />
          ) : (
            <>
              {!hostCapability('modelOperations') &&
                visibleModels.some((model) =>
                  model.nativeProtocols?.includes('openai.audio.transcriptions')
                ) && <HostCapabilityUnavailable capability="modelOperations" />}
              <ul className="personal-model-list">
                {visibleModels.map((model) => {
                  const check: { tone: NoticeTone; text: string } | undefined =
                    testing === model.id
                      ? { tone: 'loading', text: interfaceCopy('测试中…') }
                      : notices[model.id];
                  const disabled = model.status === 'disabled';
                  const capabilities = reportedModelCapabilityLabels(model);
                  return (
                    <li
                      key={model.id}
                      className="personal-model-row"
                      data-disabled={disabled || undefined}
                    >
                      <div className="personal-model-row-copy">
                        <strong>
                          {focusedModel && <img alt="" src={detailIcon} />}
                          {model.displayName || model.upstreamModelName || model.upstreamModelId}
                        </strong>
                        {!focusedModel && (
                          <small>{(model.modelTypes ?? []).map(modelTypeLabel).join(' / ')}</small>
                        )}
                        {focusedModel && (
                          <dl className="mobile-model-fields">
                            <dt>{interfaceCopy('服务名称')}</dt>
                            <dd>{selected.alias || selected.name}</dd>
                            <dt>{interfaceCopy('上游模型 ID')}</dt>
                            <dd>{model.upstreamModelId}</dd>
                            {!!model.modelTypes?.length && (
                              <>
                                <dt>{interfaceCopy('类型')}</dt>
                                <dd>{model.modelTypes.map(modelTypeLabel).join(' / ')}</dd>
                              </>
                            )}
                            {!!model.contextLength && (
                              <>
                                <dt>{interfaceCopy('上下文长度')}</dt>
                                <dd>{model.contextLength.toLocaleString()}</dd>
                              </>
                            )}
                            {!!model.maxOutputTokens && (
                              <>
                                <dt>{interfaceCopy('最大输出长度')}</dt>
                                <dd>{model.maxOutputTokens.toLocaleString()}</dd>
                              </>
                            )}
                          </dl>
                        )}
                        {capabilities.length > 0 && (
                          <span className="personal-model-feature-list">
                            {capabilities.map((label) => (
                              <span key={label}>{label}</span>
                            ))}
                          </span>
                        )}
                        {usage.isSuccess && (
                          <ModelUsageLine
                            row={usage.data.byModel?.find((row) => row.id === model.id)}
                          />
                        )}
                        {model.id === defaults.data?.defaultModelId && (
                          <StatusNotice
                            as="span"
                            tone={defaults.data.available ? 'info' : 'warning'}
                          >
                            {interfaceCopy(
                              defaults.data.available ? '默认模型' : '默认模型暂不可用'
                            )}
                          </StatusNotice>
                        )}
                        {check && (
                          <StatusNotice
                            as="span"
                            tone={check.tone}
                            role={check.tone === 'error' ? 'alert' : 'status'}
                          >
                            {check.text}
                          </StatusNotice>
                        )}
                      </div>
                      <div className="personal-model-row-actions">
                        {modelOperations && (
                          <ModelActions
                            protocols={model.nativeProtocols}
                            model={model.id}
                            disabled={disabled || unavailable}
                          />
                        )}
                        {hostCapability('modelOperations') &&
                          model.nativeProtocols?.includes('openai.audio.transcriptions') && (
                            <Button
                              type="text"
                              disabled={model.status === 'disabled' || selected.status !== 'active'}
                              onClick={() =>
                                setTranscription({
                                  id: model.id,
                                  name: model.displayName || model.upstreamModelId
                                })
                              }
                            >
                              {interfaceCopy('语音转写')}
                            </Button>
                          )}
                        {model.nativeProtocols?.includes('dashscope.asr.realtime') &&
                          fetchSpeechModels &&
                          speechPreferenceKey && (
                            <Button
                              type="text"
                              disabled={
                                selectingSpeech ||
                                model.status === 'disabled' ||
                                selected.status !== 'active'
                              }
                              onClick={() => void useForSpeech(model.id)}
                            >
                              {interfaceCopy('设为转写模型')}
                            </Button>
                          )}
                        {canSelectForChat(model) && (
                          <Button
                            type="text"
                            disabled={disabled || unavailable}
                            onClick={() => setChoosing({ modelId: model.id })}
                          >
                            {interfaceCopy('选择使用')}
                          </Button>
                        )}
                        {modelOperations && (
                          <Button type="text" onClick={() => setEditingModel(model)}>
                            {interfaceCopy('编辑')}
                          </Button>
                        )}
                        {canSelectForChat(model) && (
                          <Tooltip title={testNote} trigger={['hover', 'focus']}>
                            <Button
                              type="text"
                              aria-description={testNote}
                              loading={testing === model.id}
                              disabled={disabled || unavailable}
                              onClick={() => void testModel(model)}
                            >
                              {interfaceCopy('测试')}
                            </Button>
                          </Tooltip>
                        )}
                        {modelOperations && (
                          <Button
                            type="text"
                            disabled={removeModel.isPending}
                            onClick={() =>
                              modal.confirm({
                                title: interfaceCopy('删除模型'),
                                content: `删除“${model.displayName || model.upstreamModelId}”后，将无法在会话中选择它。`,
                                okText: interfaceCopy('删除'),
                                cancelText: interfaceCopy('取消'),
                                okType: 'danger',
                                onOk: async () => {
                                  try {
                                    await removeModel.mutateAsync(model.id);
                                    refresh();
                                  } catch {
                                    setError(interfaceCopy('模型删除失败，请重试'));
                                    throw new Error('delete_failed');
                                  }
                                }
                              })
                            }
                          >
                            {interfaceCopy('删除')}
                          </Button>
                        )}
                      </div>
                      <Switch
                        className="personal-model-switch"
                        checked={!disabled}
                        disabled={
                          !canChangeStatus || Boolean(switching) || (disabled && unavailable)
                        }
                        loading={switching === model.id}
                        aria-label={model.displayName || model.upstreamModelId}
                        onChange={(checked) => void toggleModel(model, checked)}
                      />
                      {focusedModel && canSelectForChat(model) && (
                        <small className="mobile-model-usage-note">
                          <img alt="" src={infoIcon} />
                          {testNote}
                        </small>
                      )}
                    </li>
                  );
                })}
                {!visibleModels.length && (
                  <li className="personal-model-no-models">
                    {interfaceCopy(focusedModel ? '此模型已不可用' : '尚未添加模型')}
                  </li>
                )}
              </ul>
            </>
          )}
          {modelOperations && !focusedModel && (
            <Button
              className="personal-model-delete"
              type="text"
              danger
              disabled={remove.isPending}
              onClick={() => deleteService(selected)}
            >
              {interfaceCopy('删除服务')}
            </Button>
          )}
        </>
      ) : (
        <>
          {view !== 'services' && (
            <div className="personal-model-default-row">
              <div>
                <span>{interfaceCopy('会话默认模型')}</span>
                {!defaults.isError && (
                  <strong>
                    {defaults.isPending
                      ? interfaceCopy('正在读取')
                      : defaults.data?.displayName || interfaceCopy('尚未选择')}
                    {(defaults.data?.effectiveModelId ||
                      (defaults.data?.defaultModelId && defaults.data.defaultModelId !== 'auto')) &&
                    !defaults.data?.available
                      ? ` · ${interfaceCopy('暂不可用')}`
                      : ''}
                  </strong>
                )}
                {!defaults.isError && defaults.data?.available && (
                  <span>{interfaceCopy(modelSourceLabel(defaults.data.modelAccessSource))}</span>
                )}
              </div>
              <Button variant="outlined" onClick={openDefault}>
                {interfaceCopy('更换')}
              </Button>
            </div>
          )}
          {view !== 'default' && (
            <>
              {sharedSearch === undefined && (
                <div className="personal-model-toolbar personal-model-source-actions">
                  {(services.length > 0 ||
                    (showAuthorizedModels && (available.data?.length ?? 0) > 0)) && (
                    <UnifiedSearchInput
                      type="search"
                      aria-label={interfaceCopy('搜索模型或服务')}
                      placeholder={interfaceCopy('搜索模型或服务')}
                      value={search}
                      onChange={setLocalSearch}
                      allowClear
                    />
                  )}
                  <Button type="primary" icon={<Plus size={16} />} onClick={() => setAdding({})}>
                    {interfaceCopy('连接服务')}
                  </Button>
                </div>
              )}
              {showAuthorizedModels && (
                <AuthorizedModelSources
                  models={available.data ?? []}
                  pending={available.isPending}
                  failed={available.isError}
                  search={search}
                  retry={() => void available.refetch()}
                  usage={usage.isSuccess ? usage.data.byModel : undefined}
                  transcribe={setTranscription}
                  choose={(model) =>
                    setChoosing({
                      modelId: model.modelId.startsWith('connected/')
                        ? model.modelId
                        : model.modelCatalogId || model.id || model.modelId
                    })
                  }
                />
              )}
              {(sharedSearch === undefined ||
                services.length > 0 ||
                providers.isPending ||
                providers.isError) && (
                <>
                  <div className="personal-model-toolbar">
                    <h2>{interfaceCopy('自行连接')}</h2>
                  </div>
                  {providers.isError ? (
                    <Alert
                      type="error"
                      title={interfaceCopy('模型服务读取失败')}
                      action={
                        <Button type="text" onClick={() => void providers.refetch()}>
                          {interfaceCopy('重试')}
                        </Button>
                      }
                    />
                  ) : providers.isPending ? (
                    <ContentState busy title={interfaceCopy('读取中')} />
                  ) : (
                    <ul className="personal-model-list personal-provider-cards">
                      {filteredServices.map((service) => (
                        <li key={service.id}>
                          <ListItemButton
                            variant={view === 'services' ? 'card' : undefined}
                            className="personal-model-service-row"
                            onClick={() =>
                              view === 'services'
                                ? setOpenedService(service)
                                : setSelectedId(service.id)
                            }
                          >
                            <ProviderMark name={service.name} address={service.baseUrl} />
                            <span className="personal-model-row-copy">
                              <strong>{service.alias || service.name}</strong>
                              <span>
                                {service.alias && service.alias !== service.name
                                  ? `${service.name} · `
                                  : null}
                                {addressLabel(service.baseUrl)}
                                {models.isSuccess &&
                                  ' · ' +
                                    interfaceCopy('{{count}} 个模型', {
                                      count: models.data.filter(
                                        (model) => model.providerId === service.id
                                      ).length
                                    })}
                              </span>
                              {usage.isSuccess && (
                                <ModelUsageLine
                                  row={usage.data.byProvider?.find((row) => row.id === service.id)}
                                />
                              )}
                            </span>
                            <span
                              className="personal-model-status"
                              data-ready={serviceState(service) === '已配置'}
                            >
                              {interfaceCopy(serviceState(service))}
                            </span>
                            <ChevronRight size={16} aria-hidden />
                          </ListItemButton>
                        </li>
                      ))}
                      {!filteredServices.length && (
                        <li className="personal-model-no-models">
                          {interfaceCopy(services.length ? '没有匹配的服务' : '尚未连接服务')}
                        </li>
                      )}
                    </ul>
                  )}
                </>
              )}
            </>
          )}
        </>
      )}
      {transcription && (
        <TranscriptionCheck {...transcription} close={() => setTranscription(undefined)} />
      )}
      {adding?.provider && selected && (
        <SelfModelDialog
          provider={adding.provider}
          models={providerModels}
          onClose={() => setAdding(undefined)}
          onEditConnection={() => {
            setAdding(undefined);
            setEditing(true);
          }}
        />
      )}
      {editingModel && selected && (
        <SelfModelDialog
          provider={selected}
          models={providerModels}
          editing={editingModel}
          onClose={() => setEditingModel(undefined)}
        />
      )}
      {adding && !adding.provider && (
        <ModelSetupWizard
          manage
          storageKey="model-service-settings"
          onClose={() => setAdding(undefined)}
          onConnected={() => {
            setAdding(undefined);
            refresh();
          }}
        />
      )}
      {choosing && (
        <DefaultModelSetup
          initialModelId={choosing.modelId}
          onClose={() => setChoosing(undefined)}
          onReady={() => {
            setChoosing(undefined);
            refresh();
          }}
        />
      )}
      {view === 'services' && openedService && (
        <ModelServiceConnectionDialog
          choice={matchSetupProvider(openedService.baseUrl)?.id ?? 'custom'}
          provider={openedService}
          models={(models.data ?? []).filter((model) => model.providerId === openedService.id)}
          leadingAction={(busy) =>
            modelOperations && (
              <Button
                className="model-settings-delete"
                htmlType="button"
                color="danger"
                variant="solid"
                disabled={remove.isPending || busy}
                onClick={() => setConfirmingDelete(true)}
              >
                {interfaceCopy('删除服务')}
              </Button>
            )
          }
          onAddModel={(provider) => {
            setSelectedId(provider.id);
            setAdding({ provider });
            setOpenedService(undefined);
          }}
          onClose={() => setOpenedService(undefined)}
          onConnected={() => {
            setOpenedService(undefined);
            refresh();
          }}
        />
      )}
      {confirmingDelete && openedService && (
        <Modal
          open
          overlaySize="compact"
          title={interfaceCopy('删除服务')}
          okText={interfaceCopy('删除')}
          cancelText={interfaceCopy('取消')}
          okType="danger"
          confirmLoading={remove.isPending}
          onCancel={() => {
            if (!remove.isPending) setConfirmingDelete(false);
          }}
          onOk={async () => {
            try {
              await remove.mutateAsync(openedService.id);
              setConfirmingDelete(false);
              setOpenedService(undefined);
              setSelectedId(undefined);
              refresh();
            } catch {
              void message.error(interfaceCopy('删除失败，请重试'));
            }
          }}
        >
          {`删除“${openedService.name}”及其 ${(models.data ?? []).filter((model) => model.providerId === openedService.id).length} 个模型后，将无法继续使用此连接。`}
        </Modal>
      )}
      {editing && selected && (
        <EditService
          service={selected}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            refresh();
          }}
        />
      )}
    </div>
  );
}
const modelSourceLabel = (source?: import('@keeco/contracts').ModelAccessSource) =>
  source === 'self-connected'
    ? '自行连接'
    : source === 'account-authorized'
      ? '账号授权'
      : source === 'enterprise'
        ? '企业提供'
        : '来源未确认';

function AuthorizedModelSources({
  models,
  pending,
  failed,
  search,
  usage,
  transcribe,
  retry,
  choose
}: {
  models: AuthorizedModel[];
  pending: boolean;
  failed: boolean;
  search: string;
  usage?: UsageBreakdown[];
  transcribe(value: { id: string; name: string }): void;
  retry(): void;
  choose(model: AuthorizedModel): void;
}) {
  const groups = [
    'account-authorized',
    'enterprise',
    ...(models.some((model) => !model.modelAccessSource) ? ['unknown'] : [])
  ] as const;
  return (
    <>
      {failed && (
        <Alert
          type="error"
          title={interfaceCopy('授权模型读取失败')}
          action={
            <Button type="text" onClick={retry}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      )}
      {groups.map((source) => {
        const owned = models.filter((model) => (model.modelAccessSource ?? 'unknown') === source);
        const rows = owned.filter((model) =>
          [model.displayName, model.providerName, model.modelId].some((value) =>
            value?.toLowerCase().includes(search.trim().toLowerCase())
          )
        );
        const title = interfaceCopy(
          source === 'unknown'
            ? '来源未确认'
            : modelSourceLabel(source as import('@keeco/contracts').ModelAccessSource)
        );
        const content = (
          <>
            {pending ? (
              <ContentState busy title={interfaceCopy('读取中')} />
            ) : (
              <ul className="personal-model-list">
                {!hostCapability('modelOperations') &&
                  rows.some((model) =>
                    model.nativeProtocols?.includes('openai.audio.transcriptions')
                  ) && (
                    <li>
                      <HostCapabilityUnavailable capability="modelOperations" />
                    </li>
                  )}
                {rows.map((model) => {
                  const name = model.displayName || model.modelId;
                  const id = model.modelId.startsWith('connected/')
                    ? model.modelId
                    : model.modelCatalogId || model.id || model.modelId;
                  const capabilities = reportedModelCapabilityLabels(model);
                  const action = hostCapability('modelOperations') && (
                    <ModelActions protocols={model.nativeProtocols} model={id} />
                  );
                  const info = (
                    <span className="personal-model-row-copy">
                      <strong>{name}</strong>
                      {model.providerName && <span>{model.providerName}</span>}
                      {capabilities.length > 0 && <small>{capabilities.join(' · ')}</small>}
                      {usage && <ModelUsageLine row={usage.find((row) => row.id === id)} />}
                    </span>
                  );
                  return (
                    <li key={id}>
                      {canSelectForChat(model) ? (
                        <>
                          <Button
                            type="text"
                            className="personal-model-service-row"
                            onClick={() => choose(model)}
                          >
                            {info}
                            <ChevronRight size={16} aria-hidden />
                          </Button>
                          {action}
                        </>
                      ) : (
                        <div className="personal-model-row">
                          {info}
                          {action}
                          {hostCapability('modelOperations') &&
                            model.nativeProtocols?.includes('openai.audio.transcriptions') && (
                              <Button onClick={() => transcribe({ id, name })}>
                                {interfaceCopy('语音转写')}
                              </Button>
                            )}
                        </div>
                      )}
                    </li>
                  );
                })}
                {!rows.length && (
                  <li className="personal-model-no-models">
                    {interfaceCopy(failed ? '未能读取' : search ? '没有匹配的模型' : '暂无模型')}
                  </li>
                )}
              </ul>
            )}
          </>
        );
        return (
          <section key={source} aria-label={title}>
            <div className="personal-model-toolbar">
              <h2>{title}</h2>
            </div>
            {content}
          </section>
        );
      })}
    </>
  );
}

export function EditService({
  service,
  onClose,
  onSaved
}: {
  service: SelfMaasProviderView;
  onClose(): void;
  onSaved(): void;
}) {
  const update = useUpdateSelfMaasProvider();
  const mobile = useMobileForm();
  const [form] = Form.useForm();
  const name = Form.useWatch('name', form);
  const working = useRef(false);
  const [error, setError] = useState('');
  return (
    <Modal
      open
      title={
        mobile ? (
          <span className="model-settings-dialog-title">
            <img src={sheetModel} alt="" />
            {interfaceCopy('编辑连接')}
          </span>
        ) : (
          interfaceCopy('编辑连接')
        )
      }
      overlaySize="compact"
      okText={interfaceCopy('保存')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={update.isPending}
      closable={!update.isPending}
      keyboard={!update.isPending}
      onOk={() => form.submit()}
      onCancel={() => {
        if (!update.isPending) onClose();
      }}
    >
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        initialValues={{
          name: service.name,
          alias: service.alias ?? '',
          baseUrl: service.baseUrl,
          status: service.status
        }}
        disabled={update.isPending}
        onFinish={async (values) => {
          if (working.current) return;
          working.current = true;
          setError('');
          try {
            const name = values.name.trim();
            const alias = values.alias?.trim() || '';
            await update.mutateAsync({
              id: service.id,
              body: {
                name,
                // The provider API clears an alias when it equals the service name.
                ...(alias !== (service.alias ?? '') ? { alias: alias || name } : {}),
                baseUrl: values.baseUrl.trim(),
                status: values.status,
                ...(values.apiKey?.trim() ? { apiKey: values.apiKey.trim() } : {})
              }
            });
            onSaved();
          } catch {
            setError(interfaceCopy('保存失败，请检查连接信息后重试'));
          } finally {
            update.reset();
            working.current = false;
          }
        }}
      >
        {error && <Alert type="error" title={error} />}
        <Form.Item
          name="name"
          label={interfaceCopy('服务名称')}
          rules={[{ required: true, whitespace: true }]}
        >
          <Input maxLength={128} />
        </Form.Item>
        <Form.Item name="alias" label={interfaceCopy('供应商别称')}>
          <Input maxLength={256} placeholder={name?.trim() || service.name} />
        </Form.Item>
        <Form.Item
          name="baseUrl"
          label={interfaceCopy('服务地址')}
          rules={[
            { required: true },
            {
              validator: async (_, value) => {
                if (value && !isProviderEndpoint(value))
                  throw new Error(interfaceCopy('请填写有效服务地址，不含密钥、查询参数或片段'));
              }
            }
          ]}
        >
          <Input spellCheck={false} />
        </Form.Item>
        <ProviderKeyField saved={service} required={false} label={interfaceCopy('访问密钥')} />
        <Form.Item name="status" label={interfaceCopy('状态')}>
          <Select
            options={[
              { value: 'active', label: interfaceCopy('启用') },
              { value: 'disabled', label: interfaceCopy('停用') }
            ]}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}

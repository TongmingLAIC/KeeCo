import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { providerCatalogModel } from '@keeco/contracts/provider-catalog-model';
import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import {
  languageProviderChoices,
  modelConnectionOptions,
  LANGUAGE_PROTOCOL_OPTIONS
} from '@keeco/shared/modelConfiguration';
import { selfMaasCatalogApi } from '@keeco/shared/api';
import {
  ModelSetupHeading,
  ProviderAdministration,
  ProviderDirectory,
  ProviderFieldHelp,
  ProviderKeyField,
  ProviderPageLink,
  changedConnectionEndpoint
} from '@keeco/components/advanced/ProviderConnectionFields';
import { MobileActionBar } from '@keeco/components/mobile/MobileActionBar';
import { useEffect, useId, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Radio,
  AutoComplete,
  Form,
  Input,
  InputNumber,
  LoadFailure,
  LoadingLogo,
  Modal,
  Select,
  Switch,
  PrimaryActionButton
} from '@keeco/components/basic';
import { ChevronDown, Plus, RefreshCw } from 'lucide-react';
import expand from '@keeco/shared/assets/modelSetup/expand.svg';
import info from '@keeco/shared/assets/modelSetup/info.svg';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { reportedModelCapabilityLabels } from '@keeco/shared/composerModelCapabilities';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { useModelServiceCatalog } from '@keeco/shared/hooks/modelServices';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import {
  disabledModelServiceEndpoint,
  knownModelIds,
  requiresManualModelRegistration
} from '@keeco/contracts/omniroute/model-service-setup';
import {
  selfMaasProvidersApi,
  type SelfMaasCatalogView,
  type SelfMaasProviderView
} from '@keeco/shared/api';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { ApiError } from '@keeco/shared/api/errors';
import type { DiscoveredProviderModel } from '@keeco/shared/api/types';
import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import {
  modelServiceConnectionUi,
  type ModelServiceRouteChoice
} from '../model-services/connectionUi';
import {
  saveModelSetup,
  saveModelSetupConnection,
  SetupConnectionError,
  type ModelSetupValues,
  type SetupProgress
} from './modelSetup';
import './modelSetup.css';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { hasModelAction, ModelActions } from '../model-services/modelAction';
import { connectionReady } from '../model-services/serviceDirectory';

const protocolPaths: Record<LanguageProtocol, string> = {
  'openai.chat': '/chat/completions',
  'openai.responses': '/responses',
  'anthropic.messages': '/messages',
  'gemini.generate_content': '/models'
};

function connectionProtocol(
  models: readonly Pick<SelfMaasCatalogView, 'nativeProtocols'>[] | undefined,
  fallback: LanguageProtocol
): LanguageProtocol {
  for (const model of models ?? []) {
    const protocol = model.nativeProtocols?.find(
      (item): item is LanguageProtocol => item in protocolPaths
    );
    if (protocol) return protocol;
  }
  return fallback;
}

export function ModelSetupWizard({
  onClose,
  storageKey,
  embedded = false,
  welcome = false,
  mobilePage = false,
  canConfigure = true,
  onConnected,
  onBusyChange,
  fixedChoice,
  chatSetup = false,
  manage = false,
  existingProvider,
  existingModels,
  leadingAction,
  fixedRoute,
  onAddModel
}: {
  onClose(): void;
  storageKey: string;
  embedded?: boolean;
  welcome?: boolean;
  mobilePage?: boolean;
  canConfigure?: boolean;
  onConnected?: (defaultSaved: boolean, provider?: SelfMaasProviderView) => void;
  onBusyChange?: (busy: boolean) => void;
  fixedChoice?: string;
  chatSetup?: boolean;
  manage?: boolean;
  /** Saved connection opened from 模型服务. Switches edit that connection instead of creating one. */
  existingProvider?: SelfMaasProviderView;
  existingModels?: readonly SelfMaasCatalogView[];
  leadingAction?: ReactNode;
  /** A registered route without a language setup: the connection serves this one operation. */
  fixedRoute?: ModelServiceRouteChoice;
  /** Opens the host's full model dialog for the saved connection instead of the inline text-model input. */
  onAddModel?: (provider: SelfMaasProviderView) => void;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [form] = Form.useForm<ModelSetupValues>();
  const formId = useId();
  const canChangeStatus = useHostFeature('modelStatus');
  const mobile = useMobileForm();
  const showPresetAddress = mobile && embedded && !manage && !fixedChoice;
  const aliasEdited = useRef(Boolean(existingProvider?.alias));
  const protocol = Form.useWatch('protocol', form);
  const [selectedProvider, setSelectedProvider] = useState<string>();
  const [providerChoice, setProviderChoice] = useState<string | undefined>(fixedChoice);
  const [savedConnection, setSavedConnection] = useState<SelfMaasProviderView | undefined>(
    existingProvider
  );
  const registry = useModelServiceCatalog();
  const presets = languageProviderChoices(registry);
  const preset = presets.find((item) => item.id === providerChoice);
  const providerChosen = Boolean(selectedProvider || providerChoice || fixedRoute);
  const panel = manage && Boolean(fixedChoice) && !fixedRoute;
  const watchedBase = Form.useWatch('baseUrl', form);
  const baseUrl =
    watchedBase ?? existingProvider?.baseUrl ?? preset?.baseUrl ?? fixedRoute?.baseUrl ?? '';
  const choices = modelConnectionOptions({ baseUrl });
  const matchedPreset = matchSetupProvider(baseUrl);
  const catalogPreset = matchedPreset ?? preset;
  const route = choices.routes?.[0];
  const endpoint = route && registry.matchEndpoint(baseUrl)?.endpoint;
  const setupUi = modelServiceConnectionUi(
    catalogPreset ??
      fixedRoute ??
      (route &&
        endpoint && {
          modelService: route.modelService,
          credentials: endpoint.credentials,
          connection: endpoint.connection
        })
  );
  const documentationLink = setupUi?.documentationUrl && (
    <ProviderPageLink href={setupUi.documentationUrl}>{interfaceCopy('模型文档')}</ProviderPageLink>
  );
  const ServiceAuthorization = modelServiceConnectionUi(matchedPreset)?.Authorization;
  const ServiceDirectory = modelServiceConnectionUi(
    matchSetupProvider(savedConnection?.baseUrl)
  )?.Directory;
  const languageModels = existingModels?.filter(
    ({ nativeProtocols }) =>
      !nativeProtocols?.length ||
      LANGUAGE_PROTOCOL_OPTIONS.some(({ value }) => nativeProtocols.includes(value))
  );
  const actionModels = hostCapability('modelOperations')
    ? (existingModels ?? []).filter((model) => hasModelAction(model.nativeProtocols))
    : [];
  const manualRegistration =
    !choices.languages.length ||
    requiresManualModelRegistration(
      watchedBase ?? existingProvider?.baseUrl ?? preset?.baseUrl,
      protocol ?? preset?.protocol
    );
  const [extraModels, setExtraModels] = useState<string[]>(() => {
    if (!existingProvider) return [];
    const known = new Set(
      knownModelIds((matchSetupProvider(existingProvider.baseUrl) ?? preset)?.id ?? '')
    );
    return (languageModels ?? [])
      .map((model) => model.upstreamModelId)
      .filter((id, index, all) => Boolean(id) && !known.has(id) && all.indexOf(id) === index);
  });
  const [enabledModels, setEnabledModels] = useState<ReadonlySet<string>>(() =>
    existingProvider
      ? new Set(
          (languageModels ?? [])
            .filter((model) => model.status === 'enabled')
            .map((model) => model.upstreamModelId)
        )
      : new Set(preset?.suggestedModel ? [preset.suggestedModel] : [])
  );
  const [addingModel, setAddingModel] = useState(false);
  const [draftModel, setDraftModel] = useState('');
  const registeredModels = useRef(
    new Set((languageModels ?? []).map((model) => model.upstreamModelId))
  );
  const declaredModels = catalogPreset ? knownModelIds(catalogPreset.id) : [];
  const modelRows = [
    ...declaredModels,
    ...extraModels.filter((id) => !declaredModels.includes(id))
  ];
  const [operation, setOperation] = useState<string>(
    fixedRoute?.protocol ?? (manage && !chatSetup ? 'connection' : 'chat')
  );
  const catalogOnly = manage && operation !== 'chat';
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredProviderModel[]>([]);
  const discoveredOnly = useRef(new Set<string>());
  const [discoveryNotice, setDiscoveryNotice] = useState('');
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [refreshedCount, setRefreshedCount] = useState(0);
  const discoveryMessage = interfaceCopy(discoveryNotice, { count: refreshedCount });
  const [modelOptionsOpen, setModelOptionsOpen] = useState(false);
  const modelInput = useRef<ComponentRef<typeof AutoComplete>>(null);
  const working = busy || discovering;
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');
  const [complete, setComplete] = useState(false);
  const [progress] = useState<SetupProgress>(() => ({
    providerKey:
      existingProvider?.providerKey ||
      `setup-${createClientCorrelationToken().slice('client:'.length)}`,
    providerId: existingProvider?.id,
    savedProvider: existingProvider
  }));
  const mounted = useRef(true);
  const saving = useRef(false);
  const qc = useQueryClient();
  const providers = useQuery({
    queryKey: ['modelSetup', storageKey, 'providers'],
    queryFn: selfMaasProvidersApi.list,
    enabled: canConfigure && !fixedChoice,
    retry: false
  });
  const activeProviders =
    !providers.error || (providers.error instanceof ApiError && canRetainQueryData(providers.error))
      ? (providers.data?.data.filter(
          (provider) =>
            provider.status === 'active' &&
            (manage || modelConnectionOptions(provider).languages.length > 0)
        ) ?? [])
      : [];
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    onBusyChange?.(working);
  }, [working, onBusyChange]);
  useEffect(() => {
    if (!working && modelOptionsOpen) modelInput.current?.focus();
  }, [working, modelOptionsOpen]);
  const clearDiscovery = () => {
    // The panel also contains saved models and manual entries that belong to the draft.
    if (discoveredOnly.current.size) {
      const expired = new Set(
        [...discoveredOnly.current].filter((id) => !registeredModels.current.has(id))
      );
      discoveredOnly.current.clear();
      setExtraModels((models) => models.filter((id) => !expired.has(id)));
      setEnabledModels((models) => new Set([...models].filter((id) => !expired.has(id))));
    }
    setDiscoveredModels([]);
    setDiscoveryNotice('');
    setDiscoveryFailed(false);
    setModelOptionsOpen(false);
    setError('');
  };
  const loadModels = async () => {
    if (manualRegistration || saving.current || !canConfigure || !providerChosen) return;
    saving.current = true;
    try {
      try {
        await form.validateFields(['baseUrl', 'apiKey']);
      } catch {
        return;
      }
      setDiscovering(true);
      setError('');
      setDiscoveryNotice('');
      setDiscoveryFailed(false);
      setModelOptionsOpen(false);
      const values = form.getFieldsValue(true);
      const providerId = await saveModelSetupConnection(values, progress);
      if (!mounted.current) return;
      setSavedConnection(progress.savedProvider);
      form.setFieldValue('apiKey', '');
      const result = await selfMaasProvidersApi.discoverModels(providerId, values.protocol);
      if (!mounted.current) return;
      void qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      void qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      const models = [
        ...new Map(
          result.data.filter((model) => model.id.trim()).map((model) => [model.id, model])
        ).values()
      ];
      setDiscoveredModels(models);
      setDiscoveryNotice(
        !models.length
          ? '服务未返回模型列表，可手动输入模型名称。'
          : result.pagination?.hasMore || result.pagination?.truncated
            ? '已加载部分模型，可搜索或手动输入完整名称。'
            : ''
      );
      if (models.length) {
        setModelOptionsOpen(true);
      }
    } catch (cause) {
      if (mounted.current) {
        if (!(cause instanceof ApiError) || !canRetainQueryData(cause)) clearDiscovery();
        setDiscoveryFailed(true);
        setDiscoveryNotice(
          cause instanceof ApiError && cause.message.trim()
            ? cause.message
            : '模型列表加载失败，请检查地址、密钥与接口格式后重试；不支持模型列表的服务可手动输入模型名称。'
        );
      }
    } finally {
      saving.current = false;
      if (mounted.current) setDiscovering(false);
    }
  };
  const refreshModels = async () => {
    if (manualRegistration || saving.current || !canConfigure || !providerChosen) return;
    saving.current = true;
    setDiscovering(true);
    setError('');
    setDiscoveryNotice('');
    setDiscoveryFailed(false);
    try {
      const values = form.getFieldsValue(true) as ModelSetupValues;
      const savedBase = progress.savedProvider?.baseUrl.replace(/\/+$/, '');
      const nextBase = values.baseUrl.trim().replace(/\/+$/, '');
      const needsSave =
        !progress.providerId || savedBase !== nextBase || Boolean(values.apiKey?.trim());
      if (needsSave) {
        try {
          await form.validateFields(['baseUrl', 'apiKey']);
        } catch {
          return;
        }
        await saveModelSetupConnection(values, progress);
        if (!mounted.current) return;
        setSavedConnection(progress.savedProvider);
        form.setFieldValue('apiKey', '');
      }
      const providerId = progress.providerId;
      if (!providerId) return;
      const result = await selfMaasProvidersApi.discoverModels(providerId, values.protocol);
      if (!mounted.current) return;
      void qc.invalidateQueries({ queryKey: queryKeys.selfMaas.models });
      void qc.invalidateQueries({ queryKey: queryKeys.selfModels });
      const models = [
        ...new Map(
          result.data.filter((model) => model.id.trim()).map((model) => [model.id, model])
        ).values()
      ];
      setDiscoveredModels(models);
      const known = new Set(modelRows);
      const added = models.map((model) => model.id).filter((id) => !known.has(id));
      if (added.length) {
        for (const id of added) discoveredOnly.current.add(id);
        setExtraModels((current) => [...current, ...added.filter((id) => !current.includes(id))]);
      }
      setRefreshedCount(added.length);
      setDiscoveryNotice(
        !models.length
          ? '服务未返回模型，可手动添加。'
          : added.length
            ? '已加入 {{count}} 个模型'
            : '模型列表已刷新'
      );
    } catch (cause) {
      if (mounted.current) {
        if (!(cause instanceof ApiError) || !canRetainQueryData(cause)) clearDiscovery();
        setDiscoveryFailed(true);
        setDiscoveryNotice(
          cause instanceof ApiError && cause.message.trim()
            ? cause.message
            : '模型列表刷新失败，请检查地址、密钥与接口格式后重试。'
        );
      }
    } finally {
      saving.current = false;
      if (mounted.current) setDiscovering(false);
    }
  };
  const directoryRequested = useRef(false);
  useEffect(() => {
    if (!panel || !progress.providerId || directoryRequested.current) return;
    directoryRequested.current = true;
    void refreshModels();
  }, [panel, progress.providerId, refreshModels]);
  // The full model dialog works on a saved connection. A connection the person is still
  // filling in is persisted here first, through the same contract discovery already uses,
  // so a brand-new service can add a single model with a chosen protocol.
  const openModelDialog = async () => {
    if (!onAddModel || saving.current || working || !canConfigure) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      if (
        progress.savedProvider &&
        (changedConnectionEndpoint(progress.savedProvider.baseUrl, baseUrl) ||
          !connectionReady(progress.savedProvider))
      )
        throw new SetupConnectionError(interfaceCopy('请先保存可用的连接，再添加模型。'));
      if (!progress.savedProvider) {
        try {
          await form.validateFields(['baseUrl', 'apiKey']);
        } catch {
          return;
        }
        await saveModelSetupConnection(form.getFieldsValue(), progress);
        if (!mounted.current) return;
        setSavedConnection(progress.savedProvider);
        form.setFieldValue('apiKey', '');
        void qc.invalidateQueries({ queryKey: ['modelSetup', storageKey, 'providers'] });
      }
      const provider = progress.savedProvider;
      if (provider && mounted.current) onAddModel(provider);
    } catch (cause) {
      if (!mounted.current) return;
      setError(
        cause instanceof SetupConnectionError
          ? cause.message
          : cause instanceof ApiError
            ? cause.message
            : interfaceCopy('配置未完成，请检查连接信息后重试。已保存的连接会在重试时复用。')
      );
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const submit = async (values: ModelSetupValues) => {
    if (saving.current || !canConfigure || !providerChosen) return;
    saving.current = true;
    const beforeSave = progress.savedProvider;
    let currentStage = '';
    const reportStage = (nextStage: string) => {
      currentStage = nextStage;
      setStage(nextStage);
    };
    setBusy(true);
    setError('');
    try {
      if (!catalogOnly && !choices.languages.some(({ value }) => value === values.protocol))
        throw new SetupConnectionError(interfaceCopy('此连接不支持所选的对话协议，请重新选择。'));
      if (catalogOnly) {
        const selected = choices.operations.find((item) => item.protocol === operation);
        if (!selected && operation !== 'connection')
          throw new SetupConnectionError(interfaceCopy('此连接不支持所选的模型操作，请重新选择。'));
        reportStage('保存连接…');
        const providerId = await saveModelSetupConnection(values, progress);
        if (selected) {
          reportStage('添加模型');
          const name = values.upstreamModelId.trim();
          await selfMaasCatalogApi.create(
            providerCatalogModel({
              providerId,
              providerKey: progress.providerKey,
              upstreamModelId: name,
              protocol: selected.protocol,
              type: selected.type
            })
          );
        } else if (panel && choices.languages.length) {
          reportStage('添加模型');
          const savedByUpstream = new Map(
            (languageModels ?? []).map((model) => [model.upstreamModelId, model])
          );
          for (const upstreamModelId of enabledModels) {
            if (!mounted.current) return;
            const saved = savedByUpstream.get(upstreamModelId);
            if (saved) {
              if (canChangeStatus && saved.status !== 'enabled')
                await selfMaasCatalogApi.update(saved.id, { status: 'enabled' });
              continue;
            }
            if (registeredModels.current.has(upstreamModelId)) continue;
            const metadata = discoveredModels.find((model) => model.id === upstreamModelId);
            await selfMaasCatalogApi.create(
              providerCatalogModel({
                providerId,
                providerKey: progress.providerKey,
                upstreamModelId,
                displayName: metadata?.displayName,
                protocol: values.protocol,
                contextLength: metadata?.contextLength,
                maxOutputTokens: metadata?.maxOutputTokens
              })
            );
            registeredModels.current.add(upstreamModelId);
          }
          for (const saved of languageModels ?? []) {
            if (!mounted.current) return;
            if (
              !canChangeStatus ||
              enabledModels.has(saved.upstreamModelId) ||
              saved.status === 'disabled'
            )
              continue;
            await selfMaasCatalogApi.update(saved.id, { status: 'disabled' });
          }
        }
      } else
        await saveModelSetup(
          panel
            ? {
                ...values,
                upstreamModelId: values.upstreamModelId?.trim() || [...enabledModels][0] || ''
              }
            : values,
          progress,
          reportStage,
          () => mounted.current,
          preset,
          discoveredModels
        );
      if (!mounted.current) return;
      form.setFieldValue('apiKey', '');
      setComplete(true);
      onBusyChange?.(false);
      void qc.invalidateQueries({ queryKey: ['self'] });
      void qc.invalidateQueries({ queryKey: ['account'] });
      onConnected?.(!catalogOnly, progress.savedProvider);
    } catch (cause) {
      if (mounted.current && progress.savedProvider && progress.savedProvider !== beforeSave) {
        setSavedConnection(progress.savedProvider);
        form.setFieldValue('apiKey', '');
      }
      if (mounted.current) {
        if (cause instanceof SetupConnectionError) setError(cause.message);
        else if (cause instanceof ApiError) {
          const detail = cause.status
            ? interfaceCopy('{{message}}（HTTP {{status}}）', {
                message: cause.message,
                status: cause.status
              })
            : cause.message;
          setError(`${interfaceCopy(currentStage)} ${detail}`.trim());
        } else {
          setError(interfaceCopy('配置未完成，请检查连接信息后重试。已保存的连接会在重试时复用。'));
        }
      }
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const saveButton = (
    <PrimaryActionButton
      presentation={welcome ? 'onboarding' : undefined}
      mobileAction={mobile && embedded ? 'primary' : undefined}
      size="large"
      form={mobilePage ? formId : undefined}
      block={mobilePage}
      htmlType="submit"
      loading={busy}
      disabled={discovering || !canConfigure}
    >
      {interfaceCopy(
        busy
          ? stage
          : catalogOnly
            ? operation === 'connection'
              ? '保存连接'
              : '添加模型'
            : '验证并开始使用'
      )}
    </PrimaryActionButton>
  );
  const content = complete ? (
    <div className="model-setup-done">
      <StatusNotice
        as="p"
        tone={catalogOnly ? (operation === 'connection' ? 'success' : 'info') : 'info'}
        role="status"
      >
        {interfaceCopy(
          catalogOnly
            ? operation === 'connection'
              ? '连接已保存'
              : '模型已添加'
            : '模型已验证，并设为你的默认模型。'
        )}
      </StatusNotice>
      <Button type="text" onClick={onClose}>
        {interfaceCopy('开始使用')}
      </Button>
    </div>
  ) : (
    <Form
      form={form}
      data-welcome={welcome || undefined}
      id={mobilePage ? formId : undefined}
      layout="vertical"
      requiredMark={false}
      onFinish={submit}
      disabled={working || !canConfigure}
      onValuesChange={(changed, values) => {
        if ('alias' in changed) aliasEdited.current = true;
        if (manage && !aliasEdited.current && ('name' in changed || 'baseUrl' in changed)) {
          const baseUrl = values.baseUrl?.trim();
          const host = baseUrl && URL.canParse(baseUrl) ? new URL(baseUrl).hostname : '';
          form.setFieldValue('alias', values.name?.trim() || host);
        }
        if ('baseUrl' in changed || 'apiKey' in changed) {
          if (
            'baseUrl' in changed &&
            changedConnectionEndpoint(savedConnection?.baseUrl, changed.baseUrl)
          )
            form.setFieldValue('apiKey', '');
          clearDiscovery();
          if ('baseUrl' in changed) {
            form.setFieldValue('upstreamModelId', '');
            const next = modelConnectionOptions({ baseUrl: changed.baseUrl ?? '' });
            if (
              next.languages.length &&
              !next.languages.some(({ value }) => value === values.protocol)
            )
              form.setFieldValue('protocol', next.languages[0]!.value);
            if (
              !fixedRoute &&
              manage &&
              operation !== 'connection' &&
              (operation === 'chat'
                ? !next.languages.length
                : !next.operations.some(({ protocol }) => operation === protocol))
            )
              setOperation('connection');
          }
        } else if ('protocol' in changed) clearDiscovery();
        else if ('upstreamModelId' in changed) setError('');
      }}
      initialValues={{
        name: existingProvider?.name ?? preset?.label ?? fixedRoute?.label ?? '',
        alias:
          existingProvider?.alias ??
          existingProvider?.name ??
          preset?.label ??
          fixedRoute?.label ??
          '',
        baseUrl: existingProvider?.baseUrl ?? preset?.baseUrl ?? fixedRoute?.baseUrl ?? '',
        apiKey: '',
        protocol: existingProvider
          ? connectionProtocol(
              existingModels,
              matchSetupProvider(existingProvider.baseUrl)?.protocol ??
                preset?.protocol ??
                'openai.chat'
            )
          : (preset?.protocol ?? 'openai.chat'),
        upstreamModelId: ''
      }}
      className={
        fixedChoice
          ? `model-setup-form model-settings-provider-form${panel ? ' model-settings-provider-panel' : ''}`
          : 'model-setup-form'
      }
    >
      {!fixedChoice && canConfigure && providers.isPending && (
        <div
          className="model-setup-providers-loading"
          role="status"
          aria-label={interfaceCopy('正在读取连接…')}
        >
          <LoadingLogo size={20} />
        </div>
      )}
      {!fixedChoice && canConfigure && providers.isError && (
        <LoadFailure
          title={interfaceCopy('连接服务读取失败')}
          onRetry={providers.refetch}
          retryLabel={interfaceCopy('重试加载供应商')}
          isFetching={providers.isFetching}
        />
      )}
      {!fixedChoice && activeProviders.length > 0 && (
        <Form.Item label={interfaceCopy('连接方式')}>
          <Select
            value={selectedProvider ?? 'new'}
            aria-label={interfaceCopy('连接方式')}
            disabled={working || !canConfigure || Boolean(progress.providerId)}
            options={[
              { value: 'new', label: interfaceCopy('添加新连接') },
              ...activeProviders.map((p) => ({ value: p.id, label: p.alias || p.name }))
            ]}
            onChange={(id) => {
              const provider = activeProviders.find((p) => p.id === id);
              setProviderChoice(undefined);
              setSelectedProvider(provider?.id);
              setSavedConnection(provider);
              progress.savedProvider = provider;
              progress.providerId = provider?.id;
              clearDiscovery();
              aliasEdited.current = Boolean(provider?.alias);
              form.setFieldsValue({
                name: provider?.name ?? '',
                alias: provider?.alias ?? provider?.name ?? '',
                baseUrl: provider?.baseUrl ?? '',
                protocol:
                  matchSetupProvider(provider?.baseUrl)?.protocol ??
                  (provider && modelConnectionOptions(provider).languages[0]?.value) ??
                  'openai.chat',
                apiKey: '',
                upstreamModelId: '',
                maxOutputTokens: undefined
              });
            }}
          />
        </Form.Item>
      )}
      {!selectedProvider && !fixedChoice && (
        <ProviderDirectory
          welcome={welcome}
          disabled={working || !canConfigure}
          onOpenSettings={
            manage
              ? undefined
              : (destination) => {
                  // The workspace can keep the source page mounted while settings is active.
                  if (pathname !== '/welcome') onClose();
                  navigate(`/settings/models?tab=services&connect=${destination}`, {
                    state: { fromModelSetup: true }
                  });
                }
          }
          value={providerChoice}
          onChange={(id) => {
            const next = presets.find((item) => item.id === id);
            setProviderChoice(id);
            setOperation(manage ? 'connection' : 'chat');
            setSavedConnection(undefined);
            progress.savedProvider = undefined;
            // Each destination owns its credential and its retry identifiers.
            progress.providerId = undefined;
            progress.modelId = undefined;
            progress.providerKey = `setup-${createClientCorrelationToken().slice('client:'.length)}`;
            clearDiscovery();
            aliasEdited.current = false;
            form.setFieldsValue({
              name: next?.label ?? '',
              alias: next?.label ?? '',
              baseUrl: next?.baseUrl ?? '',
              protocol: next?.protocol ?? 'openai.chat',
              apiKey: '',
              upstreamModelId: '',
              maxOutputTokens: undefined
            });
          }}
        />
      )}
      {providerChosen && (
        <>
          {manage && !panel && !fixedRoute && (
            <Form.Item className="model-setup-purpose" label={interfaceCopy('配置用途')}>
              <Select
                showSearch={{ optionFilterProp: 'label' }}
                aria-label={interfaceCopy('配置用途')}
                value={operation}
                onChange={(next) => {
                  setOperation(next);
                  progress.modelId = undefined;
                  form.setFieldValue('upstreamModelId', '');
                  clearDiscovery();
                }}
                options={[
                  { value: 'connection', label: interfaceCopy('仅保存供应商连接') },
                  ...(choices.languages.length
                    ? [{ value: 'chat', label: interfaceCopy('会话默认模型') }]
                    : []),
                  ...choices.operations
                    .filter(
                      (item) =>
                        hostCapability('modelOperations') ||
                        item.protocol === 'dashscope.asr.realtime'
                    )
                    .map((item) => ({
                      value: item.protocol,
                      label: interfaceCopy(item.label)
                    }))
                ]}
              />
            </Form.Item>
          )}
          {manage && !selectedProvider && !panel && (
            <Form.Item className="model-setup-name" name="name" label={interfaceCopy('连接名称')}>
              <Input maxLength={128} />
            </Form.Item>
          )}
          {panel && (
            <Form.Item name="name" hidden>
              <Input />
            </Form.Item>
          )}
          {manage && (
            <Form.Item name="alias" label={interfaceCopy('供应商别称')}>
              <Input maxLength={256} />
            </Form.Item>
          )}
          <Form.Item
            name="baseUrl"
            hidden={Boolean(preset || fixedRoute) && !panel && !showPresetAddress}
            label={interfaceCopy(panel && !mobile ? 'Base URL' : 'API 地址')}
            rules={[
              { required: true, message: interfaceCopy('请填写 API 地址') },
              {
                validator: (_, value: string) => {
                  if (!value?.trim()) return Promise.resolve();
                  const trimmed = value.trim();
                  if (!/^https?:\/\//i.test(trimmed) || !isProviderEndpoint(trimmed))
                    return Promise.reject(
                      new Error(interfaceCopy('请填写 HTTP(S) 地址，不含密钥、查询参数或片段'))
                    );
                  // Saving strips trailing slashes, so judge the same normalized
                  // path here; otherwise `…/chat/completions/` would slip past and
                  // only surface later as an opaque discovery failure.
                  if (disabledModelServiceEndpoint(trimmed))
                    return Promise.reject(new Error(interfaceCopy('组织已停用此地址的模型服务')));
                  const path = new URL(trimmed).pathname.replace(/\/+$/, '');
                  if (
                    !registry.matchEndpoint(trimmed) &&
                    /\/(chat\/completions|messages|responses|models)$/i.test(path)
                  )
                    return Promise.reject(
                      new Error(
                        interfaceCopy(
                          '请填写基础地址（如 https://api.example.com/v1），不要包含 /chat/completions 等具体接口路径'
                        )
                      )
                    );
                  return Promise.resolve();
                }
              }
            ]}
          >
            <Input
              size={panel ? 'middle' : 'large'}
              aria-label={interfaceCopy(panel && !mobile ? 'Base URL' : 'API 地址')}
              type="url"
              readOnly={showPresetAddress && !!preset}
              autoComplete="url"
              placeholder="https://api.example.com/v1"
            />
          </Form.Item>
          <Form.Item
            name="protocol"
            label={interfaceCopy(panel ? 'API 格式' : '接口格式')}
            hidden={!choices.languages.length || (!panel && (Boolean(preset) || catalogOnly))}
          >
            {panel ? (
              <Select
                aria-label={interfaceCopy('API 格式')}
                options={choices.languages.map((option) => ({
                  value: option.value,
                  label: `${option.label} (${protocolPaths[option.value]})`
                }))}
              />
            ) : (
              <Radio.Group aria-label={interfaceCopy('接口格式')} options={choices.languages} />
            )}
          </Form.Item>
          {ServiceAuthorization && matchedPreset && !savedConnection && (
            <ServiceAuthorization
              key={`authorize:${matchedPreset.id}`}
              presetId={matchedPreset.id}
              providerKey={progress.providerKey}
              disabled={working || !canConfigure}
              onImported={(provider) => {
                progress.providerId = provider.id;
                progress.savedProvider = provider;
                setSavedConnection(provider);
                form.setFieldsValue({
                  name: provider.name,
                  alias: provider.alias ?? provider.name,
                  apiKey: '',
                  baseUrl: provider.baseUrl
                });
                void qc.invalidateQueries({ queryKey: queryKeys.selfMaas.providers });
              }}
            />
          )}
          <ProviderKeyField
            key={selectedProvider ?? providerChoice}
            welcome={welcome}
            saved={savedConnection}
            required={savedConnection?.credentialStatus !== 'ok'}
            placeholder={panel ? '输入 API Key' : undefined}
            {...(setupUi?.credentialLabel && { label: setupUi.credentialLabel })}
            help={
              <ProviderFieldHelp
                text={[
                  setupUi?.credentialChoices &&
                    interfaceCopy('可使用：{{credentials}}', {
                      credentials: setupUi.credentialChoices.join(' / ')
                    }),
                  setupUi?.credentialHelp
                ]
                  .filter(Boolean)
                  .join(' ')}
                link={
                  setupUi?.credentialUrl && (
                    <ProviderPageLink href={setupUi.credentialUrl}>
                      {interfaceCopy('获取 API Key')}
                    </ProviderPageLink>
                  )
                }
              />
            }
          />
          {panel && (
            <section className="provider-model-list-section" aria-label={interfaceCopy('模型列表')}>
              <div className="provider-model-list-heading">
                <span>{interfaceCopy('模型列表')}</span>
                <div className="provider-model-list-actions">
                  {documentationLink}
                  {savedConnection && <ProviderAdministration provider={savedConnection} />}
                  {!manualRegistration && (
                    <Button
                      htmlType="button"
                      size="small"
                      variant="outlined"
                      icon={<RefreshCw size={14} />}
                      aria-label={interfaceCopy('刷新模型列表')}
                      loading={discovering}
                      disabled={busy || !canConfigure}
                      onClick={() => void refreshModels()}
                    >
                      {interfaceCopy('刷新')}
                    </Button>
                  )}
                  <Button
                    htmlType="button"
                    size="small"
                    variant="outlined"
                    icon={<Plus size={14} />}
                    disabled={working || !canConfigure}
                    onClick={() => (onAddModel ? void openModelDialog() : setAddingModel(true))}
                  >
                    {interfaceCopy('添加模型')}
                  </Button>
                </div>
              </div>
              {discoveryMessage && (
                <StatusNotice
                  as="p"
                  tone={discoveryFailed ? 'error' : 'info'}
                  className="provider-model-list-notice"
                  role={discoveryFailed ? 'alert' : 'status'}
                >
                  {discoveryMessage}
                </StatusNotice>
              )}
              <ul className="provider-model-list">
                {addingModel && (
                  <li>
                    <Input
                      autoFocus
                      aria-label={interfaceCopy('模型 ID')}
                      placeholder={setupUi?.modelIdPlaceholder ?? interfaceCopy('输入模型 ID')}
                      value={draftModel}
                      onChange={(event) => setDraftModel(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          setDraftModel('');
                          setAddingModel(false);
                          return;
                        }
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        const id = draftModel.trim();
                        if (id && !modelRows.includes(id)) {
                          setExtraModels((current) =>
                            current.includes(id) ? current : [...current, id]
                          );
                          setEnabledModels((current) => new Set(current).add(id));
                        }
                        setDraftModel('');
                        setAddingModel(false);
                      }}
                      onBlur={() => {
                        const id = draftModel.trim();
                        if (id && !modelRows.includes(id)) {
                          setExtraModels((current) =>
                            current.includes(id) ? current : [...current, id]
                          );
                          setEnabledModels((current) => new Set(current).add(id));
                        }
                        setDraftModel('');
                        setAddingModel(false);
                      }}
                    />
                  </li>
                )}
                {modelRows.map((id) => {
                  const discovered = discoveredModels.find((model) => model.id === id);
                  const tags = discovered ? reportedModelCapabilityLabels(discovered) : [];
                  return (
                    <li key={id}>
                      <span className="provider-model-name">{id}</span>
                      {tags.map((tag) => (
                        <span key={tag} className="provider-model-badge">
                          {tag}
                        </span>
                      ))}
                      <span className="provider-model-switch">
                        <Switch
                          aria-label={interfaceCopy('启用 {{model}}', { model: id })}
                          checked={enabledModels.has(id)}
                          disabled={
                            working ||
                            !canConfigure ||
                            (!canChangeStatus && registeredModels.current.has(id))
                          }
                          onChange={(checked) =>
                            setEnabledModels((current) => {
                              const next = new Set(current);
                              if (checked) next.add(id);
                              else next.delete(id);
                              return next;
                            })
                          }
                        />
                      </span>
                    </li>
                  );
                })}
                {actionModels.map((model) => (
                  <li key={model.id}>
                    <span className="provider-model-name">
                      {model.displayName || model.upstreamModelId}
                    </span>
                    <ModelActions
                      protocols={model.nativeProtocols}
                      model={model.id}
                      disabled={
                        working ||
                        model.status !== 'enabled' ||
                        !savedConnection ||
                        !connectionReady(savedConnection)
                      }
                    />
                  </li>
                ))}
                {!modelRows.length && !actionModels.length && !addingModel && (
                  <li className="provider-model-empty">{interfaceCopy('尚未添加模型')}</li>
                )}
              </ul>
            </section>
          )}
          {panel && ServiceDirectory && savedConnection?.credentialStatus === 'ok' && (
            <ServiceDirectory
              key={savedConnection.id}
              provider={savedConnection}
              disabled={working || !canConfigure}
            />
          )}
          {catalogOnly && operation !== 'connection' && !panel && (
            <Form.Item
              name="upstreamModelId"
              label={interfaceCopy('上游模型 ID')}
              rules={[{ required: true, whitespace: true, max: 256 }]}
            >
              <Input autoComplete="off" placeholder={setupUi?.modelIdPlaceholder} />
            </Form.Item>
          )}
          {!catalogOnly && !panel && manualRegistration && (
            <Form.Item
              name="upstreamModelId"
              label={interfaceCopy('上游模型 ID')}
              extra={
                <ProviderFieldHelp
                  text={setupUi?.modelIdHelp ?? interfaceCopy('填写模型 ID 或推理接入点 ID。')}
                  link={documentationLink}
                />
              }
              rules={[{ required: true, whitespace: true, max: 256 }]}
            >
              <Input
                size="large"
                autoComplete="off"
                aria-label={interfaceCopy('上游模型 ID')}
                placeholder={setupUi?.modelIdPlaceholder}
              />
            </Form.Item>
          )}
          {!catalogOnly && !panel && !manualRegistration && (
            <Form.Item
              label={
                <span>
                  {welcome ? (
                    interfaceCopy('默认模型（选填）')
                  ) : (
                    <>
                      {interfaceCopy('默认模型')}{' '}
                      <span className="model-setup-optional">{interfaceCopy('选填')}</span>
                    </>
                  )}
                </span>
              }
              extra={
                <>
                  <ProviderFieldHelp
                    text={
                      setupUi?.modelIdHelp ??
                      interfaceCopy('可直接输入模型名称。加载列表时会保存连接。')
                    }
                    link={documentationLink}
                  />
                  {discoveryNotice && (
                    <StatusNotice
                      as="p"
                      tone={discoveryFailed ? 'error' : 'info'}
                      className="model-setup-discovery-notice"
                      role={discoveryFailed ? 'alert' : 'status'}
                    >
                      {discoveryMessage}
                    </StatusNotice>
                  )}
                </>
              }
            >
              <div className="model-setup-model-row">
                <Form.Item name="upstreamModelId" noStyle rules={[{ max: 256 }]}>
                  <AutoComplete
                    ref={modelInput}
                    className="model-setup-model-select"
                    open={modelOptionsOpen}
                    onOpenChange={setModelOptionsOpen}
                    options={[
                      { value: '', label: interfaceCopy('自动选择可用模型') },
                      ...discoveredModels.map((model) => ({
                        value: model.id,
                        label:
                          model.displayName && model.displayName !== model.id
                            ? `${model.displayName} · ${model.id}`
                            : model.id
                      }))
                    ]}
                    filterOption={(input, option) =>
                      String(option?.label ?? '')
                        .toLowerCase()
                        .includes(input.toLowerCase())
                    }
                  >
                    <Input
                      aria-label={interfaceCopy('默认模型（选填）')}
                      size="large"
                      placeholder={interfaceCopy('留空，自动选择可用模型')}
                      autoComplete="off"
                      suffix={
                        welcome ? (
                          <img src={expand} alt="" />
                        ) : (
                          <ChevronDown size={16} aria-hidden />
                        )
                      }
                    />
                  </AutoComplete>
                </Form.Item>
                <Button
                  htmlType="button"
                  presentation={welcome ? 'onboarding-soft' : undefined}
                  color="default"
                  variant="outlined"
                  size="large"
                  icon={!welcome && <RefreshCw size={16} />}
                  loading={discovering}
                  disabled={busy || !canConfigure}
                  onClick={() => void loadModels()}
                >
                  {interfaceCopy('加载模型')}
                </Button>
              </div>
            </Form.Item>
          )}
          {!catalogOnly && !panel && protocol === 'anthropic.messages' && (
            <Form.Item
              name="maxOutputTokens"
              label={
                <span>
                  {interfaceCopy('最大输出 Token 数')}{' '}
                  <span className="model-setup-optional">{interfaceCopy('选填')}</span>
                </span>
              }
              extra={interfaceCopy('供应商不支持容量查询时填写，例如 131072。')}
              rules={[
                { type: 'integer', min: 1, max: 2147483647, message: interfaceCopy('请输入正整数') }
              ]}
            >
              <InputNumber
                aria-label={interfaceCopy('最大输出 Token 数')}
                size="large"
                min={1}
                max={2147483647}
                precision={0}
                placeholder={interfaceCopy('例如 131072')}
                className="model-setup-capacity"
              />
            </Form.Item>
          )}
          {(!manage || selectedProvider) && (
            <Form.Item name="name" hidden>
              <Input />
            </Form.Item>
          )}
          {error && (
            <div className="model-setup-error">
              <Alert type="error" showIcon role="alert" title={error} />
            </div>
          )}
          <div className="model-setup-actions">
            {leadingAction}
            {!catalogOnly && (
              <p className="model-setup-note">
                {welcome && <img src={info} alt="" />}
                {interfaceCopy('验证会产生少量用量，成功后设为默认模型。')}
              </p>
            )}
            {mobilePage ? (
              <>
                <Button type="text" htmlType="button" disabled={working} onClick={onClose}>
                  {interfaceCopy('切换服务商')}
                </Button>
                <MobileActionBar className="mobile-model-actions" primary={saveButton} />
              </>
            ) : (
              saveButton
            )}
          </div>
        </>
      )}
    </Form>
  );
  return embedded ? (
    content
  ) : (
    <Modal
      open
      className="model-setup-modal"
      title={<ModelSetupHeading label={interfaceCopy('连接模型服务')} />}
      footer={null}
      overlaySize="standard"
      closable={!working}
      keyboard={!working}
      onCancel={working ? undefined : onClose}
      mask={{ closable: false }}
    >
      {content}
    </Modal>
  );
}

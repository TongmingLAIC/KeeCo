import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import { hasMobileNativeCarrier } from '@keeco/shared/api/mobileNativeTransport';
import { catalogOperations } from '@keeco/shared/modelConfiguration';
import { selfMaasCatalogApi } from '@keeco/shared/api';
import {
  ModelSetupHeading,
  ProviderDirectory,
  ProviderKeyField,
  changedConnectionOrigin
} from '@keeco/components/advanced/ProviderConnectionFields';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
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
  Modal,
  Select,
  PrimaryActionButton
} from '@keeco/components/basic';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { LANGUAGE_PROTOCOL_OPTIONS } from '@keeco/shared/modelConfiguration';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';
import { selfMaasProvidersApi, type SelfMaasProviderView } from '@keeco/shared/api';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import type { DiscoveredProviderModel } from '@keeco/shared/api/types';
import {
  saveModelSetup,
  saveModelSetupConnection,
  SetupConnectionError,
  type ModelSetupValues,
  type SetupProgress
} from './modelSetup';
import './modelSetup.css';

export function ModelSetupWizard({
  onClose,
  storageKey,
  embedded = false,
  canConfigure = true,
  onConnected,
  onBusyChange,
  fixedChoice,
  chatSetup = false,
  manage = false
}: {
  onClose(): void;
  storageKey: string;
  embedded?: boolean;
  canConfigure?: boolean;
  onConnected?: (defaultSaved: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  fixedChoice?: string;
  chatSetup?: boolean;
  manage?: boolean;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [form] = Form.useForm<ModelSetupValues>();
  const protocol = Form.useWatch('protocol', form);
  const [selectedProvider, setSelectedProvider] = useState<string>();
  const [providerChoice, setProviderChoice] = useState<string | undefined>(fixedChoice);
  const [savedConnection, setSavedConnection] = useState<SelfMaasProviderView>();
  const preset = setupProviders.find((item) => item.id === providerChoice);
  const providerChosen = Boolean(selectedProvider || providerChoice);
  const [operation, setOperation] = useState(manage && !chatSetup ? 'connection' : 'chat');
  const catalogOnly = manage && operation !== 'chat';
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredProviderModel[]>([]);
  const [discoveryNotice, setDiscoveryNotice] = useState('');
  const [discoveryFailed, setDiscoveryFailed] = useState(false);
  const [modelOptionsOpen, setModelOptionsOpen] = useState(false);
  const modelInput = useRef<ComponentRef<typeof AutoComplete>>(null);
  const working = busy || discovering;
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');
  const [complete, setComplete] = useState(false);
  const [progress] = useState<SetupProgress>(() => ({
    providerKey: `setup-${createClientCorrelationToken().slice('client:'.length)}`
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
    setDiscoveredModels([]);
    setDiscoveryNotice('');
    setDiscoveryFailed(false);
    setModelOptionsOpen(false);
    setError('');
  };
  const loadModels = async () => {
    if (saving.current || !canConfigure || !providerChosen) return;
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
      setDiscoveredModels([]);
      const values = form.getFieldsValue(true);
      const providerId = await saveModelSetupConnection(values, progress);
      if (!mounted.current) return;
      setSavedConnection(progress.savedProvider);
      form.setFieldValue('apiKey', '');
      const result = await selfMaasProvidersApi.discoverModels(providerId, values.protocol);
      if (!mounted.current) return;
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
    } catch {
      if (mounted.current) {
        setDiscoveryFailed(true);
        setDiscoveryNotice(
          '模型列表加载失败，请检查地址、密钥与接口格式后重试；不支持模型列表的服务可手动输入模型名称。'
        );
      }
    } finally {
      saving.current = false;
      if (mounted.current) setDiscovering(false);
    }
  };
  const submit = async (values: ModelSetupValues) => {
    if (saving.current || !canConfigure || !providerChosen) return;
    saving.current = true;
    const beforeSave = progress.savedProvider;
    setBusy(true);
    setError('');
    try {
      if (catalogOnly) {
        setStage('保存连接…');
        const providerId = await saveModelSetupConnection(values, progress);
        const selected = catalogOperations.find((item) => item.protocol === operation);
        if (selected) {
          const name = values.upstreamModelId.trim();
          await selfMaasCatalogApi.create({
            providerId,
            modelId: progress.providerKey,
            upstreamModelId: name,
            name,
            protocol: selected.protocol,
            modelTypes: [selected.type],
            modelFeatures:
              selected.protocol === 'dashscope.asr.realtime' ? ['realtime-transcription'] : []
          });
        }
      } else
        await saveModelSetup(
          values,
          progress,
          setStage,
          () => mounted.current,
          preset,
          discoveredModels
        );
      if (!mounted.current) return;
      form.setFieldValue('apiKey', '');
      setComplete(true);
      onBusyChange?.(false);
      onConnected?.(!catalogOnly);
      void qc.invalidateQueries({ queryKey: ['self'] });
      void qc.invalidateQueries({ queryKey: ['account'] });
    } catch (cause) {
      if (mounted.current && progress.savedProvider && progress.savedProvider !== beforeSave) {
        setSavedConnection(progress.savedProvider);
        form.setFieldValue('apiKey', '');
      }
      if (mounted.current)
        setError(
          cause instanceof SetupConnectionError
            ? cause.message
            : interfaceCopy('配置未完成，请检查连接信息后重试。已保存的连接会在重试时复用。')
        );
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  };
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
      layout="vertical"
      requiredMark={false}
      onFinish={submit}
      disabled={working || !canConfigure}
      onValuesChange={(changed) => {
        if ('baseUrl' in changed || 'apiKey' in changed) {
          if (
            'baseUrl' in changed &&
            changedConnectionOrigin(savedConnection?.baseUrl, changed.baseUrl)
          )
            form.setFieldValue('apiKey', '');
          clearDiscovery();
          if ('baseUrl' in changed) form.setFieldValue('upstreamModelId', '');
        } else if ('protocol' in changed) clearDiscovery();
        else if ('upstreamModelId' in changed) setError('');
      }}
      initialValues={{
        name: preset?.label ?? '',
        baseUrl: preset?.baseUrl ?? '',
        apiKey: '',
        protocol: preset?.protocol ?? 'openai.chat',
        upstreamModelId: ''
      }}
      className={fixedChoice ? 'model-setup-form model-settings-provider-form' : 'model-setup-form'}
    >
      {!fixedChoice && !!providers.data?.data.filter((p) => p.status === 'active').length && (
        <Form.Item label={interfaceCopy('连接方式')}>
          <Select
            value={selectedProvider ?? 'new'}
            aria-label={interfaceCopy('连接方式')}
            disabled={working || !canConfigure || Boolean(progress.providerId)}
            options={[
              { value: 'new', label: interfaceCopy('添加新连接') },
              ...providers
                .data!.data.filter((p) => p.status === 'active')
                .map((p) => ({ value: p.id, label: p.name }))
            ]}
            onChange={(id) => {
              const provider = providers.data?.data.find((p) => p.id === id);
              setProviderChoice(undefined);
              setSelectedProvider(provider?.id);
              setSavedConnection(provider);
              progress.savedProvider = provider;
              progress.providerId = provider?.id;
              clearDiscovery();
              form.setFieldsValue({
                name: provider?.name ?? '',
                baseUrl: provider?.baseUrl ?? '',
                protocol: matchSetupProvider(provider?.baseUrl)?.protocol ?? 'openai.chat',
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
            const next = setupProviders.find((item) => item.id === id);
            setProviderChoice(id);
            setOperation(manage ? 'connection' : 'chat');
            setSavedConnection(undefined);
            progress.savedProvider = undefined;
            // Each destination owns its credential and its retry identifiers.
            progress.providerId = undefined;
            progress.modelId = undefined;
            progress.providerKey = `setup-${createClientCorrelationToken().slice('client:'.length)}`;
            clearDiscovery();
            form.setFieldsValue({
              name: next?.label ?? '',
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
          {manage && (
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
                  { value: 'chat', label: interfaceCopy('会话默认模型') },
                  ...catalogOperations
                    .filter(
                      (item) =>
                        !hasMobileNativeCarrier() || item.protocol === 'dashscope.asr.realtime'
                    )
                    .map((item) => ({
                      value: item.protocol,
                      label: interfaceCopy(item.label)
                    }))
                ]}
              />
            </Form.Item>
          )}
          {manage && !selectedProvider && (
            <Form.Item className="model-setup-name" name="name" label={interfaceCopy('连接名称')}>
              <Input maxLength={128} />
            </Form.Item>
          )}
          <Form.Item
            name="baseUrl"
            hidden={Boolean(preset)}
            label={interfaceCopy('API 地址')}
            rules={[
              { required: true, message: '请填写 API 地址' },
              {
                validator: (_, value: string) => {
                  if (!value?.trim()) return Promise.resolve();
                  if (/^https?:\/\//i.test(value.trim()) && isProviderEndpoint(value))
                    return Promise.resolve();
                  return Promise.reject(new Error('请填写 HTTP(S) 地址，不含密钥、查询参数或片段'));
                }
              }
            ]}
          >
            <Input
              size="large"
              aria-label={interfaceCopy('API 地址')}
              type="url"
              autoComplete="url"
              placeholder="https://api.example.com/v1"
            />
          </Form.Item>
          <Form.Item
            name="protocol"
            label={interfaceCopy('接口格式')}
            hidden={Boolean(preset) || catalogOnly}
          >
            <Radio.Group
              aria-label={interfaceCopy('接口格式')}
              options={LANGUAGE_PROTOCOL_OPTIONS}
            />
          </Form.Item>
          <ProviderKeyField
            key={selectedProvider ?? providerChoice}
            saved={savedConnection}
            required={savedConnection?.credentialStatus !== 'ok'}
          />
          {catalogOnly && operation !== 'connection' && (
            <Form.Item
              name="upstreamModelId"
              label={interfaceCopy('上游模型 ID')}
              rules={[{ required: true, whitespace: true, max: 256 }]}
            >
              <Input autoComplete="off" />
            </Form.Item>
          )}
          {!catalogOnly && (
            <Form.Item
              label={
                <span>
                  {interfaceCopy('默认模型')}{' '}
                  <span className="model-setup-optional">{interfaceCopy('选填')}</span>
                </span>
              }
              extra={
                <>
                  <span>{interfaceCopy('可直接输入模型名称。加载列表时会保存连接。')}</span>
                  {discoveryNotice && (
                    <StatusNotice
                      as="p"
                      tone={discoveryFailed ? 'error' : 'info'}
                      className="model-setup-discovery-notice"
                      role={discoveryFailed ? 'alert' : 'status'}
                    >
                      {interfaceCopy(discoveryNotice)}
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
                      suffix={<ChevronDown size={16} aria-hidden />}
                    />
                  </AutoComplete>
                </Form.Item>
                <Button
                  htmlType="button"
                  color="default"
                  variant="outlined"
                  size="large"
                  icon={<RefreshCw size={16} />}
                  loading={discovering}
                  disabled={busy || !canConfigure}
                  onClick={() => void loadModels()}
                >
                  {interfaceCopy('加载模型')}
                </Button>
              </div>
            </Form.Item>
          )}
          {!catalogOnly && protocol === 'anthropic.messages' && (
            <Form.Item
              name="maxOutputTokens"
              label={
                <span>
                  {interfaceCopy('最大输出 Token 数')}{' '}
                  <span className="model-setup-optional">{interfaceCopy('选填')}</span>
                </span>
              }
              extra={interfaceCopy('供应商不支持容量查询时填写，例如 131072。')}
              rules={[{ type: 'integer', min: 1, max: 2147483647, message: '请输入正整数' }]}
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
          {error && <Alert type="error" showIcon role="alert" title={error} />}
          <div className="model-setup-actions">
            {!catalogOnly && (
              <p className="model-setup-note">
                {interfaceCopy('验证会产生少量用量，成功后设为默认模型。')}
              </p>
            )}
            <PrimaryActionButton
              size="large"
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

import { ProviderModelDialog } from '@keeco/components/advanced/ProviderModelDialog';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ProviderDirectory,
  ProviderMark
} from '@keeco/components/advanced/ProviderConnectionFields';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import {
  ManagementScopeContext,
  ManagementToolbarContext
} from '@keeco/shared/auth/ManagementScopeContext';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCan } from '@keeco/shared/auth';
import {
  isChatModelCandidate,
  LANGUAGE_PROTOCOLS,
  type LanguageProtocol
} from '@keeco/contracts/language-protocol';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { requiresManualModelRegistration } from '@keeco/contracts/omniroute/model-service-setup';
import {
  ApiError,
  type CatalogView,
  DiscoveredProviderModel,
  ModelProtocol,
  ProviderProtocolCheckEvidence,
  ProviderProtocolCheckFailureKind,
  ProviderView,
  UpdateProviderRequest,
  apiProblemCode,
  providersApi
} from '@keeco/shared/api';
import {
  MEDIA_INFERENCE_INTERFACES,
  latestProviderProtocolCheckEvidence,
  providerProtocolVerificationState,
  type ProviderProtocolVerificationState
} from '@keeco/shared/domain';
import {
  queryKeys,
  useTeams,
  useCreateCatalog,
  useUpdateCatalog,
  useCatalog,
  useCheckProviderProtocol,
  useCreateProvider,
  useDeleteProvider,
  useProviderProtocolChecks,
  useProviders,
  useUpdateProvider
} from '@keeco/shared/hooks';
import {
  Alert,
  App,
  Button,
  Checkbox,
  ContentState,
  Disclosure,
  Drawer,
  Form,
  QueryState,
  Select,
  Grid,
  Pagination,
  InlineTabs,
  Tag,
  Tooltip,
  Typography,
  useHighImpactConfirm
} from '@keeco/components/basic';
import {
  MODEL_PROTOCOL_OPTIONS,
  ProPageContainer,
  ProviderConfigFields,
  buildProviderMutation,
  isHttpOrHttpsUrl,
  type ProviderFormValues
} from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Boxes, KeyRound, Plus, Server } from 'lucide-react';
import { useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '../../routing';
import { openModelDetailInNewTab } from './modelDetailNavigation';
import {
  filterDiscoveredModels,
  sortDiscoveredModels,
  toggleAllVisibleModels
} from './modelDiscoverySelection';

export { buildProviderMutation, isHttpOrHttpsUrl };
export type { ProviderFormValues };

const { Text } = Typography;

const PROTOCOL_DETAILS: Record<ModelProtocol, { label: string; endpoint: string; note: string }> = {
  'multimodal.embeddings': {
    label: '多模态 Embedding',
    endpoint: '/multimodal-embeddings',
    note: ''
  },
  'ark.multimodal.embeddings': {
    label: '方舟多模态向量',
    endpoint: '/embeddings/multimodal',
    note: '每次请求对单组输入生成一个向量。'
  },
  'jina.embeddings': { label: 'Jina Embeddings', endpoint: '/embeddings', note: '' },
  'gemini.embeddings': {
    label: 'Gemini Embeddings',
    endpoint: '/models/{model}:embedContent',
    note: ''
  },
  'llamacpp.embeddings': { label: 'llama.cpp Embeddings', endpoint: '/embeddings', note: '' },
  // Host-only speech protocols: the trusted desktop boundary calls them, so the
  // admin console has no gateway endpoint to show for them.
  'volcengine.tts.http': {
    label: '火山引擎 2.0',
    endpoint: '',
    note: '由本机宿主直接调用，不经网关转发；在「模型」里按语音合成添加即可。'
  },
  'volcengine.tts-3.http': {
    label: '火山引擎 3.0',
    endpoint: '',
    note: '由本机宿主直接调用，不经网关转发；在「模型」里按语音合成添加即可。'
  },

  ...(Object.fromEntries(
    MEDIA_INFERENCE_INTERFACES.map(({ protocol, label, path }) => [
      protocol,
      {
        label,
        endpoint: path,
        note: '相对 BaseURL；仅声明连接接口，实际调用还需配置模型能力、原生路由和计价。'
      }
    ])
  ) as Record<
    (typeof MEDIA_INFERENCE_INTERFACES)[number]['protocol'],
    { label: string; endpoint: string; note: string }
  >),
  'openai.chat': {
    label: 'OpenAI Chat Completions',
    endpoint: '/chat/completions',
    note: '相对 BaseURL；版本号（如 /v1）应写在连接地址中'
  },
  'openai.embeddings': {
    label: 'OpenAI Embeddings',
    endpoint: '/embeddings',
    note: '相对 BaseURL；版本号（如 /v1）应写在连接地址中'
  },
  'openai.responses': {
    label: 'OpenAI Responses',
    endpoint: '/responses',
    note: '相对 BaseURL；版本号（如 /v1）应写在连接地址中'
  },
  'anthropic.messages': {
    label: 'Anthropic Messages',
    endpoint: '/messages',
    note: '相对 BaseURL；版本号（如 /v1）应写在连接地址中'
  },
  'gemini.generate_content': {
    label: 'Gemini GenerateContent',
    endpoint: '/models/{route}:generateContent',
    note: '相对 BaseURL；版本号（如 /v1beta）应写在连接地址中，路由占位符只用于确认接口'
  },
  'ark.chat': {
    label: 'Ark Chat Completions',
    endpoint: '/chat/completions',
    note: '相对 BaseURL；Ark 连接地址需包含版本路径（如 /api/v3）'
  }
};

const FAILURE_CONCLUSIONS: Record<
  ProviderProtocolCheckFailureKind,
  { conclusion: string; tone: 'default' | 'error' } | null
> = {
  '': null,
  invalid_target: { conclusion: '目标地址无效', tone: 'error' },
  transport_error: { conclusion: '网络连接失败', tone: 'error' },
  authentication_failed: { conclusion: '接口存在 · 凭据未通过', tone: 'error' },
  endpoint_not_found: { conclusion: '未发现接口', tone: 'default' },
  rate_limited: { conclusion: '接口存在 · 被限流', tone: 'error' },
  request_rejected: { conclusion: '请求被拒绝', tone: 'error' },
  upstream_error: { conclusion: '接口存在 · 上游异常', tone: 'error' }
};

export interface ProtocolEvidencePresentation {
  conclusion: string;
  tone: 'default' | 'error';
  http?: string;
}

export function formatProtocolEvidenceClock(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatProviderReadAt(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function protocolEvidencePresentation(
  state: ProtocolCheckState,
  evidence?: ProviderProtocolCheckEvidence
): ProtocolEvidencePresentation {
  if (state === 'unverified' || !evidence) return { conclusion: '未检测', tone: 'default' };
  const http = `HTTP ${evidence.statusCode || '—'} · ${evidence.latencyMs} ms · ${formatProtocolEvidenceClock(evidence.createdAt)}`;
  if (state === 'stale') return { conclusion: '配置已变更，需重检', tone: 'default', http };
  const failure =
    evidence.failureKind === 'authentication_failed' && !evidence.endpointExists
      ? { conclusion: '凭据未通过', tone: 'error' as const }
      : FAILURE_CONCLUSIONS[evidence.failureKind];
  if (failure) return { ...failure, http };
  if (evidence.endpointExists || evidence.status === 'passed') {
    return { conclusion: '接口存在', tone: 'default', http };
  }
  return { conclusion: '未确认接口', tone: 'error', http };
}

export function providerDirectoryProtocolLabel(input: {
  loadError: boolean;
  loading: boolean;
  status: ProviderView['status'];
  states: readonly ProtocolCheckState[];
  checkedCount: number;
}): { label: string; tone: 'link' | 'muted' | 'error' } {
  if (input.loadError) return { label: '读取失败', tone: 'error' };
  if (input.loading) return { label: '读取中', tone: 'muted' };
  if (input.states.includes('stale')) return { label: '需重检', tone: 'muted' };
  if (input.checkedCount > 0) return { label: `查看 ${input.checkedCount} 项`, tone: 'link' };
  if (input.status === 'disabled') return { label: '历史记录', tone: 'link' };
  return { label: '待检测', tone: 'link' };
}

export function providerFormFromSaved(provider: ProviderView): ProviderFormValues {
  return {
    providerKey: provider.providerKey ?? '',
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: '',
    rpmLimit: provider.rpmLimit ?? 0,
    tpmLimit: provider.tpmLimit ?? 0,
    spendLimitMicros: provider.spendLimitMicros ?? 0,
    status: provider.status
  };
}

export function providerFormAfterFailedSave(values: ProviderFormValues): ProviderFormValues {
  return {
    providerKey: values.providerKey,
    name: values.name,
    baseUrl: values.baseUrl,
    rpmLimit: values.rpmLimit,
    tpmLimit: values.tpmLimit,
    spendLimitMicros: values.spendLimitMicros,
    status: values.status,
    apiKey: ''
  };
}

export function redactProviderSecret(message: string, secret?: string): string {
  const key = secret?.trim() ?? '';
  if (key.length < 8 || !message.includes(key)) return message;
  const redacted = message
    .split(key)
    .join('')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return redacted || '保存供应商失败';
}

export function providerSaveFailureNotice(submittedSecret: boolean): string {
  return submittedSecret
    ? '保存失败，修改尚未生效。名称、地址和限额已保留，密钥需重新填写。'
    : '保存失败，修改尚未生效。名称、地址和限额已保留。';
}

type ProviderEditorState =
  | { open: false; mode: 'create' }
  | { open: true; mode: 'create' }
  | { open: true; mode: 'edit'; providerId: string };

export type ProtocolCheckState = ProviderProtocolVerificationState;

export function latestProtocolCheck(
  evidence: ProviderProtocolCheckEvidence[],
  protocol: ModelProtocol
): ProviderProtocolCheckEvidence | undefined {
  return latestProviderProtocolCheckEvidence(evidence, protocol);
}

export function protocolCheckState(
  provider: ProviderView,
  evidence?: ProviderProtocolCheckEvidence
): ProtocolCheckState {
  return providerProtocolVerificationState(provider, evidence);
}

export function protocolsNeedingAutomaticCheck(
  provider: Pick<ProviderView, 'status' | 'updatedAt'>,
  evidence: readonly ProviderProtocolCheckEvidence[],
  protocols: readonly ModelProtocol[],
  now = Date.now(),
  freshnessMs = 60_000
): ModelProtocol[] {
  if (provider.status !== 'active') return [];
  return [...new Set(protocols)].filter((protocol) => {
    const latest = latestProviderProtocolCheckEvidence(evidence, protocol);
    if (!latest || providerProtocolVerificationState(provider, latest) === 'stale') return true;
    const checkedAt = Date.parse(latest.createdAt);
    return !Number.isFinite(checkedAt) || now - checkedAt >= freshnessMs;
  });
}

export async function verifyDeclaredProviderProtocols<T>(
  providerId: string,
  protocols: readonly ModelProtocol[],
  verify: (providerId: string, protocol: ModelProtocol) => Promise<T>
): Promise<PromiseSettledResult<T>[]> {
  const uniqueProtocols = [...new Set(protocols)];
  const outcomes: PromiseSettledResult<T>[] = [];
  for (const protocol of uniqueProtocols) {
    try {
      outcomes.push({ status: 'fulfilled', value: await verify(providerId, protocol) });
    } catch (reason) {
      outcomes.push({ status: 'rejected', reason });
    }
  }
  return outcomes;
}

export function providerModelDraftSearchParams(
  providerId: string,
  model: Pick<DiscoveredProviderModel, 'id' | 'displayName' | 'contextLength'>
) {
  const upstreamModelId = model.id.trim();
  const upstreamModelName = model.displayName?.trim() || upstreamModelId;
  const params = new URLSearchParams({
    provider: providerId.trim(),
    create: 'provider-model',
    upstreamModelId,
    upstreamModelName
  });
  if (
    model.contextLength != null &&
    Number.isSafeInteger(model.contextLength) &&
    model.contextLength >= 0
  ) {
    params.set('contextLength', String(model.contextLength));
  }
  return params;
}

type ProviderDrawerTab = 'config' | 'protocols' | 'models';

export default function ProvidersPage() {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { tid: tenantId } = useAdminRouteQuery();
  const highImpact = useHighImpactConfirm();
  const [editor, setEditor] = useState<ProviderEditorState>({ open: false, mode: 'create' });
  const [drawerTab, setDrawerTab] = useState<ProviderDrawerTab>('config');
  const compact = Grid.useBreakpoint().md === false;
  const tenantName = useContext(ManagementToolbarContext)?.name || tenantId;
  const [dirty, setDirty] = useState(false);
  const [current, setCurrent] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const directoryRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const directoryScroll = useRef(0);
  const detailHeading = useRef<HTMLSpanElement>(null);
  const [form] = Form.useForm<ProviderFormValues>();
  const [searchParams, setSearchParams] = useSearchParams();
  const providerSearchQuery = searchParams.get('q') ?? '';
  const providerStatusFilter = ['active', 'disabled'].includes(searchParams.get('status') ?? '')
    ? (searchParams.get('status') as ProviderView['status'])
    : '';
  const setProviderFilters = (patch: { q?: string; status?: string }) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value?.trim()) next.set(key, value);
      else next.delete(key);
    }
    setSearchParams(next, { replace: true });
    setCurrent(1);
  };
  const providerFiltersActive = Boolean(providerSearchQuery.trim() || providerStatusFilter);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveClearedSecret, setSaveClearedSecret] = useState(false);
  const [saveNotice, setSaveNotice] = useState<'saved' | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState<ProviderView | null>(null);
  const [protocolFault, setProtocolFault] = useState<string | null>(null);
  const applyingResult = useRef(false);

  const providersQuery = useProviders();
  const catalogQuery = useCatalog();
  const createProvider = useCreateProvider();
  const updateProvider = useUpdateProvider();
  const deleteProvider = useDeleteProvider();
  const protocolChecks = useProviderProtocolChecks(
    editor.open && editor.mode === 'edit' ? editor.providerId : undefined
  );
  const checkProtocol = useCheckProviderProtocol();

  const providerRows = providersQuery.data ?? [];
  const catalog = catalogQuery.data ?? [];
  const editingId = editor.open && editor.mode === 'edit' ? editor.providerId : undefined;
  const editingProvider = editingId
    ? (providerRows.find((provider) => provider.id === editingId) ??
      (savedSnapshot?.id === editingId ? savedSnapshot : undefined))
    : undefined;
  const modelCountsByProvider = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of catalog) {
      counts.set(model.providerId, (counts.get(model.providerId) ?? 0) + 1);
    }
    return counts;
  }, [catalog]);
  const filteredProviderRows = useMemo(() => {
    let rows = providerRows;
    if (providerStatusFilter) {
      rows = rows.filter((p) => p.status === providerStatusFilter);
    }
    if (providerSearchQuery.trim()) {
      const q = providerSearchQuery.trim().toLowerCase();
      rows = rows.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.providerKey?.toLowerCase().includes(q) ||
          p.baseUrl.toLowerCase().includes(q)
      );
    }
    return rows;
  }, [providerRows, providerSearchQuery, providerStatusFilter]);
  const saving = createProvider.isPending || updateProvider.isPending;
  useManagementDraft(editor.open && dirty, saving);
  const rememberDirectory = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    directoryScroll.current = directoryRef.current?.closest('.console-page-scroll')?.scrollTop ?? 0;
    setDirty(false);
    setSaveError(null);
    setSaveClearedSecret(false);
    setSaveNotice(null);
    setProtocolFault(null);
  };
  useEffect(() => {
    if (!editor.open) return;
    if (compact) directoryRef.current?.closest('.console-page-scroll')?.scrollTo(0, 0);
    detailHeading.current?.focus({ preventScroll: true });
  }, [compact, editor]);

  const closeEditor = () => {
    form.resetFields();
    setEditor({ open: false, mode: 'create' });
    setDrawerTab('config');
    setSaveError(null);
    setSaveClearedSecret(false);
    setSaveNotice(null);
    setSavedSnapshot(null);
    setProtocolFault(null);
    requestAnimationFrame(() => {
      directoryRef.current?.closest('.console-page-scroll')?.scrollTo(0, directoryScroll.current);
      const target = opener.current;
      if (target?.isConnected && directoryRef.current?.contains(target))
        target.focus({ preventScroll: true });
      else
        directoryRef.current
          ?.querySelector<HTMLInputElement>('input')
          ?.focus({ preventScroll: true });
    });
  };

  const [presetId, setPresetId] = useState<string>();
  const openCreate = () => {
    setPresetId(undefined);
    rememberDirectory();
    form.resetFields();
    form.setFieldsValue({
      providerKey: '',
      name: '',
      baseUrl: '',
      apiKey: '',
      rpmLimit: 0,
      tpmLimit: 0,
      spendLimitMicros: 0
    });
    setDrawerTab('config');
    setEditor({ open: true, mode: 'create' });
  };

  const openEdit = (provider: ProviderView, tab: ProviderDrawerTab = 'config') => {
    rememberDirectory();
    form.resetFields();
    form.setFieldsValue({
      providerKey: provider.providerKey,
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiKey: '',
      rpmLimit: provider.rpmLimit ?? 0,
      tpmLimit: provider.tpmLimit ?? 0,
      spendLimitMicros: provider.spendLimitMicros ?? 0,
      status: provider.status
    });
    setDrawerTab(tab);
    setEditor({ open: true, mode: 'edit', providerId: provider.id });
  };

  const applySavedProvider = (saved: ProviderView) => {
    applyingResult.current = true;
    form.setFieldsValue(providerFormFromSaved(saved));
    applyingResult.current = false;
    setSavedSnapshot(saved);
    setEditor({ open: true, mode: 'edit', providerId: saved.id });
    setDrawerTab('config');
    setDirty(false);
    setSaveError(null);
    setSaveClearedSecret(false);
    setSaveNotice('saved');
    setProtocolFault(null);
  };

  const saveProvider = async (values: ProviderFormValues) => {
    const submittedSecret = Boolean(values.apiKey?.trim());
    try {
      const payload = buildProviderMutation(values);
      if (editor.mode === 'create') {
        const saved = await createProvider.mutateAsync({
          providerKey: payload.providerKey,
          name: payload.name,
          baseUrl: payload.baseUrl,
          apiKey: payload.apiKey,
          rpmLimit: payload.rpmLimit,
          tpmLimit: payload.tpmLimit,
          spendLimitMicros: payload.spendLimitMicros
        });
        applySavedProvider(saved);
      } else if (editor.open && editor.mode === 'edit') {
        const body: UpdateProviderRequest = {
          name: payload.name,
          baseUrl: payload.baseUrl,
          rpmLimit: payload.rpmLimit,
          tpmLimit: payload.tpmLimit,
          spendLimitMicros: payload.spendLimitMicros,
          status: payload.status
        };
        if (payload.apiKey) body.apiKey = payload.apiKey;
        applySavedProvider(await updateProvider.mutateAsync({ id: editor.providerId, body }));
      }
      return true;
    } catch (error) {
      if (isFormValidationError(error)) return false;
      applyingResult.current = true;
      form.setFieldsValue(providerFormAfterFailedSave(values));
      applyingResult.current = false;
      setDrawerTab('config');
      setSaveNotice(null);
      setSaveClearedSecret(submittedSecret);
      setSaveError(redactProviderSecret(errorMessage(error, '保存供应商失败'), values.apiKey));
      return false;
    } finally {
      createProvider.reset();
      updateProvider.reset();
    }
  };

  const confirmRemoveProvider = (provider: ProviderView) => {
    const linkedModels = modelCountsByProvider.get(provider.id) ?? 0;
    const deleteUnavailable = catalogQuery.isLoading || Boolean(catalogQuery.error);
    if (deleteUnavailable) {
      message.warning('正在确认关联模型，请稍后');
      return;
    }
    if (linkedModels > 0) {
      message.warning(`仍关联 ${linkedModels} 个模型，请先解除模型绑定`);
      return;
    }
    highImpact.confirm(
      {
        title: `删除供应商 ${provider.name}?`,
        okText: '确认删除',
        subject: provider.name,
        impact: '供应商连接配置和协议检测历史将被删除。',
        recoverability: '该操作不可恢复；已有关联模型时后端会拒绝删除。',
        auditNote: '本次操作将写入租户审计记录。',
        tone: 'danger'
      },
      async () => {
        try {
          await deleteProvider.mutateAsync(provider.id);
          message.success('已删除');
          if (editor.open && editor.mode === 'edit' && editor.providerId === provider.id) {
            closeEditor();
          }
        } catch (error) {
          message.error(errorMessage(error, '删除供应商失败'));
        }
      }
    );
  };

  const runProtocolCheck = async (protocol: ModelProtocol) => {
    if (!editingProvider || checkProtocol.isPending) return;
    setProtocolFault(null);
    try {
      await checkProtocol.mutateAsync({ providerId: editingProvider.id, protocol });
    } catch (error) {
      setProtocolFault(errorMessage(error, '协议接口检测失败'));
    }
  };

  const manageModels = (provider: ProviderView, query?: string) => {
    navigate(
      rebaseAdminHref(
        tenantRoute(tenantId, 'models', { provider: provider.id, q: query }),
        pathname
      )
    );
  };

  const addDiscoveredModel = (provider: ProviderView, model: DiscoveredProviderModel) => {
    const params = providerModelDraftSearchParams(provider.id, model);
    navigate(
      rebaseAdminHref(tenantRoute(tenantId, 'models/new', Object.fromEntries(params)), pathname)
    );
  };

  const viewConfiguredModel = (provider: ProviderView, model: DiscoveredProviderModel) => {
    const matches = catalog.filter(
      (record) => record.providerId === provider.id && record.upstreamModelId === model.id
    );
    if (matches.length === 1) {
      openModelDetailInNewTab(tenantId, matches[0].id);
    } else {
      manageModels(provider, model.id);
    }
  };

  const isEditMode = editor.open && editor.mode === 'edit';

  const configForm = (
    <Form
      form={form}
      layout="vertical"
      disabled={saving}
      onValuesChange={() => {
        if (applyingResult.current) return;
        setDirty(true);
        setSaveNotice(null);
        setSaveError(null);
        setSaveClearedSecret(false);
      }}
      onFinish={saveProvider}
      scrollToFirstError={{ focus: true }}
    >
      {!isEditMode && (
        <ProviderDirectory
          value={presetId}
          onChange={(id) => {
            const preset = setupProviders().find((item) => item.id === id);
            setPresetId(id);
            form.setFieldsValue({
              providerKey: preset?.id ?? '',
              name: preset?.label ?? '',
              baseUrl: preset?.baseUrl ?? '',
              apiKey: ''
            });
            setDirty(true);
          }}
        />
      )}
      {(isEditMode || presetId) && (
        <ProviderConfigFields
          editing={isEditMode}
          showStatus={isEditMode}
          requireApiKey={editor.mode === 'create'}
          limitsOptional
          saved={editingProvider}
          apiKeyExtra={isEditMode ? '仅填写新密钥时替换，不回显已保存密钥。' : '保存后不回显原文。'}
          suffixFields={
            editor.mode === 'create' ? (
              <p className="provider-note">创建后为启用状态；保存配置不代表协议或模型已验证。</p>
            ) : undefined
          }
        />
      )}
    </Form>
  );

  const catalogReady = Boolean(catalogQuery.data) && !catalogQuery.error;
  const detailTitle = isEditMode ? (editingProvider?.name ?? '供应商详情') : '新增供应商';
  const scope = editingProvider?.modelOrigin?.endsWith('personal') ? '个人资源' : '企业资源';
  const dismiss = () => {
    if (!saving) closeEditor();
  };
  const editingModelCount = editingProvider
    ? (modelCountsByProvider.get(editingProvider.id) ?? 0)
    : 0;
  const detailBody = editor.open && (
    <>
      <DetailSummary
        icon={
          editingProvider ? (
            <ProviderMark name={editingProvider.name} address={editingProvider.baseUrl} />
          ) : (
            <Server size={20} aria-hidden />
          )
        }
        title={
          <span ref={detailHeading} tabIndex={-1} className="provider-detail-title">
            {detailTitle}
          </span>
        }
        meta={
          editingProvider ? (
            <>
              <Tag
                bordered={false}
                color={editingProvider.status === 'active' ? 'success' : 'default'}
              >
                {editingProvider.status === 'active' ? '启用' : '停用'}
              </Tag>
              <Tag
                bordered={false}
                color={credentialStatusColor(editingProvider.credentialStatus)}
                title={editingProvider.credentialMessage}
              >
                凭据{credentialStatusLabel(editingProvider.credentialStatus)}
              </Tag>
            </>
          ) : undefined
        }
        subtitle={
          isEditMode
            ? [tenantName, scope].filter(Boolean).join(' · ')
            : '选择服务商预设，填写连接地址与密钥后保存。'
        }
        actions={
          <Button onClick={dismiss} disabled={saving}>
            {compact ? '返回' : '关闭'}
          </Button>
        }
      />
      {isEditMode && editingProvider ? (
        <InlineTabs
          activeKey={drawerTab}
          onChange={(key) => setDrawerTab(key as ProviderDrawerTab)}
          items={[
            {
              key: 'config',
              label: '配置',
              forceRender: true,
              children: (
                <>
                  <DetailSection title="概览">
                    <FieldGrid
                      items={[
                        {
                          label: '已配置模型',
                          value: catalogReady ? (
                            <Button
                              type="link"
                              inline
                              onClick={() => manageModels(editingProvider)}
                            >
                              {editingModelCount.toLocaleString(interfaceLocale())} 个
                            </Button>
                          ) : (
                            ''
                          )
                        },
                        { label: '供应商 ID', value: editingProvider.id, copy: true }
                      ]}
                    />
                  </DetailSection>
                  <DetailSection title="连接与限额">{configForm}</DetailSection>
                </>
              )
            },
            {
              key: 'protocols',
              label: '协议检测',
              children: (
                <ProtocolCheckPanel
                  provider={editingProvider}
                  evidence={protocolChecks.data ?? []}
                  loading={protocolChecks.isLoading}
                  error={protocolChecks.error}
                  checkingProtocol={
                    checkProtocol.isPending ? checkProtocol.variables?.protocol : undefined
                  }
                  requestError={protocolFault}
                  onRetry={() => void protocolChecks.refetch()}
                  onCheck={runProtocolCheck}
                />
              )
            },
            {
              key: 'models',
              label: '模型',
              children: (
                <ProviderModelsTab
                  key={editingProvider.id}
                  provider={editingProvider}
                  active={drawerTab === 'models'}
                  configuredModels={catalog.filter(
                    (model) => model.providerId === editingProvider.id
                  )}
                  catalogReady={Boolean(catalogQuery.data) && !catalogQuery.error}
                  onManage={() => manageModels(editingProvider)}
                  onAddModel={(model) => addDiscoveredModel(editingProvider, model)}
                  onViewModel={(model) => viewConfiguredModel(editingProvider, model)}
                  onOpenCatalogModel={(id) => openModelDetailInNewTab(tenantId, id)}
                />
              )
            }
          ]}
        />
      ) : editor.mode === 'create' ? (
        configForm
      ) : (
        <Alert type="warning" title="供应商已不可用" />
      )}
    </>
  );
  const footer = drawerTab === 'config' &&
    (editingProvider || (editor.mode === 'create' && presetId)) && (
      <div className="provider-footer">
        <ProviderSaveErrorAlert error={saveError} secretCleared={saveClearedSecret} />
        <div className="provider-footer-actions">
          {saveNotice === 'saved' ? (
            <StatusNotice as="span" tone="success" role="status" className="provider-save-result">
              已保存
            </StatusNotice>
          ) : dirty ? (
            <span className="provider-dirty">有未保存修改</span>
          ) : null}
          <Button type="link" disabled={saving} onClick={dismiss}>
            取消
          </Button>
          <Button type="primary" loading={saving} onClick={() => form.submit()}>
            {saveError ? '重试保存' : '保存'}
          </Button>
        </div>
      </div>
    );
  const page = Math.min(current, Math.max(1, Math.ceil(filteredProviderRows.length / pageSize)));
  const visibleRows = filteredProviderRows.slice((page - 1) * pageSize, page * pageSize);
  const activeProviders = providerRows.filter((provider) => provider.status === 'active');
  const missingCredentials = activeProviders.filter(
    (provider) => provider.credentialStatus === 'missing'
  ).length;
  const unavailableCredentials = activeProviders.filter(
    (provider) => provider.credentialStatus === 'unavailable'
  ).length;
  const enabledModels = catalog.filter((model) => model.status === 'enabled').length;
  const clearFilters = () => setProviderFilters({ q: undefined, status: undefined });
  const createButton = (
    <Button type="primary" icon={<Plus size={16} aria-hidden />} onClick={openCreate}>
      新增供应商
    </Button>
  );
  const openFromRow = (event: MouseEvent<HTMLTableRowElement>, provider: ProviderView) => {
    if ((event.target as HTMLElement).closest('button, a, [role="menuitem"]')) return;
    openEdit(provider);
  };
  return (
    <ProPageContainer surface="admin" className="tenant-endpoints-page">
      {highImpact.node}
      <div ref={directoryRef} className="provider-page" hidden={compact && editor.open}>
        <PageHeader
          title="供应商"
          description="管理上游模型服务的连接地址、凭据、限额与协议检测。"
          actions={
            <Button
              variant="outlined"
              loading={providersQuery.isFetching}
              onClick={() => void providersQuery.refetch()}
            >
              刷新
            </Button>
          }
          primaryAction={createButton}
        />
        <MetricGrid label="供应商概况">
          <MetricCard
            label="供应商"
            icon={Server}
            loading={providersQuery.isLoading}
            unavailable={!providersQuery.data}
            value={providerRows.length.toLocaleString(interfaceLocale())}
            unit="个"
            meta={
              providersQuery.data
                ? `启用 ${activeProviders.length} · 停用 ${providerRows.length - activeProviders.length}`
                : '供应商列表暂不可用'
            }
          />
          <MetricCard
            label="凭据待处理"
            icon={KeyRound}
            tone={missingCredentials + unavailableCredentials > 0 ? 'warning' : 'success'}
            loading={providersQuery.isLoading}
            unavailable={!providersQuery.data}
            value={(missingCredentials + unavailableCredentials).toLocaleString(interfaceLocale())}
            unit="个"
            meta={
              providersQuery.data
                ? `未配置 ${missingCredentials} · 不可用 ${unavailableCredentials}`
                : '供应商列表暂不可用'
            }
          />
          <MetricCard
            label="已配置模型"
            icon={Boxes}
            loading={catalogQuery.isLoading}
            unavailable={!catalogReady}
            value={catalog.length.toLocaleString(interfaceLocale())}
            unit="个"
            meta={
              catalogReady
                ? `启用 ${enabledModels} · 停用 ${catalog.length - enabledModels}`
                : '模型目录暂不可用'
            }
            to={rebaseAdminHref(tenantRoute(tenantId, 'models'), pathname)}
          />
        </MetricGrid>
        <PagePanel title="供应商列表" flush aria-busy={providersQuery.isLoading}>
          <ListToolbar className="provider-filters">
            <UnifiedSearchInput
              className="provider-directory-search"
              value={providerSearchQuery}
              placeholder="搜索名称、标识或地址"
              onChange={(query) => setProviderFilters({ q: query })}
            />
            <Select
              className="provider-status-filter"
              value={providerStatusFilter || 'all'}
              aria-label="供应商状态"
              options={[
                { label: '全部状态', value: 'all' },
                { label: '启用', value: 'active' },
                { label: '停用', value: 'disabled' }
              ]}
              onChange={(value: string) =>
                setProviderFilters({ status: value === 'all' ? undefined : value })
              }
            />
            {providerFiltersActive && (
              <Button type="text" onClick={clearFilters}>
                清除筛选
              </Button>
            )}
          </ListToolbar>
          <QueryState
            isLoading={providersQuery.isLoading}
            error={providersQuery.error}
            data={providersQuery.data ? filteredProviderRows : undefined}
            isEmpty={(rows) => !rows.length}
            onRetry={() => void providersQuery.refetch()}
            errorMessage="供应商列表加载失败"
            empty={
              providerRows.length ? (
                <ContentState
                  icon={<Server size={32} aria-hidden />}
                  title="没有匹配的供应商"
                  description="调整搜索词或状态后再试。"
                  actions={<Button onClick={clearFilters}>清除筛选</Button>}
                />
              ) : (
                <ContentState
                  icon={<Server size={32} aria-hidden />}
                  title="还没有供应商"
                  description="接入第一个供应商后，即可为企业配置可调用的模型。"
                  actions={
                    <Button type="primary" onClick={openCreate}>
                      新增供应商
                    </Button>
                  }
                />
              )
            }
          >
            {() => (
              <>
                <table className="provider-directory" aria-label="供应商">
                  <thead>
                    <tr>
                      {[
                        '供应商',
                        '连接地址',
                        '状态',
                        '每日消费上限（微单位）',
                        '凭据',
                        '协议检测',
                        '已配置模型',
                        '操作'
                      ].map((label) => (
                        <th scope="col" key={label}>
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((provider) => {
                      const count = modelCountsByProvider.get(provider.id) ?? 0;
                      const deleteReason = !catalogReady
                        ? '尚未确认关联模型'
                        : count
                          ? `仍关联 ${count} 个模型，请先解除模型绑定`
                          : undefined;
                      return (
                        <tr key={provider.id} onClick={(event) => openFromRow(event, provider)}>
                          <td>
                            <div className="provider-row-identity">
                              <ProviderMark name={provider.name} address={provider.baseUrl} />
                              <div>
                                <Button type="link" inline onClick={() => openEdit(provider)}>
                                  {provider.name}
                                </Button>
                                <span>{provider.providerKey}</span>
                              </div>
                            </div>
                          </td>
                          <td data-label="连接地址">
                            <span className="provider-address" title={provider.baseUrl}>
                              {provider.baseUrl}
                            </span>
                          </td>
                          <td data-label="状态">
                            <Tag
                              bordered={false}
                              color={provider.status === 'active' ? 'success' : 'default'}
                            >
                              {provider.status === 'active' ? '启用' : '停用'}
                            </Tag>
                          </td>
                          <td data-label="每日消费上限（微单位）">
                            {provider.spendLimitMicros
                              ? provider.spendLimitMicros.toLocaleString(interfaceLocale())
                              : '不限'}
                          </td>
                          <td data-label="凭据">
                            <Tag
                              bordered={false}
                              color={credentialStatusColor(provider.credentialStatus)}
                              title={provider.credentialMessage}
                            >
                              {credentialStatusLabel(provider.credentialStatus)}
                            </Tag>
                          </td>
                          <td data-label="协议检测">
                            <ProviderProtocolLink
                              provider={provider}
                              onOpen={() => openEdit(provider, 'protocols')}
                            />
                          </td>
                          <td data-label="已配置模型">
                            {catalogReady ? count.toLocaleString(interfaceLocale()) : '—'}
                          </td>
                          <td className="provider-row-actions">
                            <Button inline type="link" onClick={() => openEdit(provider, 'models')}>
                              模型
                            </Button>
                            <Tooltip title={deleteReason}>
                              <span>
                                <Button
                                  inline
                                  type="link"
                                  danger
                                  disabled={Boolean(deleteReason)}
                                  aria-label={`删除 ${provider.name}`}
                                  onClick={() => confirmRemoveProvider(provider)}
                                >
                                  删除
                                </Button>
                              </span>
                            </Tooltip>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className="provider-pagination">
                  <Text type="secondary">共 {filteredProviderRows.length} 个供应商</Text>
                  <Pagination
                    size="small"
                    current={page}
                    total={filteredProviderRows.length}
                    pageSize={pageSize}
                    showSizeChanger
                    onChange={(next, size) => {
                      setCurrent(next);
                      setPageSize(size);
                    }}
                  />
                </div>
              </>
            )}
          </QueryState>
        </PagePanel>
      </div>
      {editor.open &&
        (compact ? (
          <section className="provider-inline-detail" aria-label={detailTitle}>
            {detailBody}
            {footer}
          </section>
        ) : (
          <Drawer
            open
            headerHidden
            aria-label={detailTitle}
            overlaySize="form"
            onClose={dismiss}
            footer={footer || undefined}
          >
            <div className="provider-detail-body">{detailBody}</div>
          </Drawer>
        ))}
    </ProPageContainer>
  );
}

export function ProviderSaveErrorAlert({
  error,
  secretCleared = false
}: {
  error: string | null;
  secretCleared?: boolean;
}) {
  return error ? (
    <StatusNotice as="div" tone="error" role="alert" className="provider-save-error">
      <span>{providerSaveFailureNotice(secretCleared)}</span>
      <span>{error}</span>
    </StatusNotice>
  ) : null;
}

function ProviderProtocolLink({
  provider,
  onOpen
}: {
  provider: ProviderView;
  onOpen: () => void;
}) {
  const checks = useProviderProtocolChecks(provider.id);
  const protocols = [...new Set(checks.data?.map((item) => item.protocol))];
  const states = protocols.map((protocol) =>
    protocolCheckState(provider, latestProtocolCheck(checks.data ?? [], protocol))
  );
  const summary = providerDirectoryProtocolLabel({
    loadError: checks.isError,
    loading: checks.isLoading,
    status: provider.status,
    states,
    checkedCount: protocols.length
  });
  return (
    <Button
      inline
      type="link"
      color={summary.tone === 'error' ? 'danger' : summary.tone === 'muted' ? 'default' : undefined}
      onClick={onOpen}
    >
      <span
        className={
          summary.tone === 'error'
            ? 'provider-status-alert'
            : summary.tone === 'muted'
              ? 'provider-status-muted'
              : undefined
        }
      >
        {summary.label}
      </span>
    </Button>
  );
}

function ProtocolCheckPanel({
  provider,
  evidence,
  loading,
  error,
  requestError,
  checkingProtocol,
  onRetry,
  onCheck
}: {
  provider: ProviderView;
  evidence: ProviderProtocolCheckEvidence[];
  loading: boolean;
  error: ReturnType<typeof useProviderProtocolChecks>['error'];
  requestError: string | null;
  checkingProtocol?: ModelProtocol;
  onRetry: () => void;
  onCheck: (protocol: ModelProtocol) => Promise<void>;
}) {
  const mediaProtocolSet = useMemo(
    () => new Set<ModelProtocol>(MEDIA_INFERENCE_INTERFACES.map((i) => i.protocol)),
    []
  );
  const allProtocols = MODEL_PROTOCOL_OPTIONS.map((option) => option.value);
  const conversationProtocols = allProtocols.filter((p) => !mediaProtocolSet.has(p));
  const mediaProtocols = allProtocols.filter((p) => mediaProtocolSet.has(p));

  const renderProtocolRows = (protocols: typeof allProtocols) => (
    <div className="provider-protocol-panel">
      {protocols.map((protocol) => {
        const latest = latestProtocolCheck(evidence, protocol);
        const detail = PROTOCOL_DETAILS[protocol];
        return (
          <div key={protocol} className="provider-protocol-row">
            <div className="provider-protocol-row-copy">
              <strong>{detail.label}</strong>
              <span className="provider-protocol-meta">{detail.endpoint}</span>
              <ProtocolCheckConclusion provider={provider} evidence={latest} />
            </div>
            <Button
              variant="outlined"
              disabled={
                provider.status !== 'active' ||
                Boolean(checkingProtocol && checkingProtocol !== protocol)
              }
              loading={checkingProtocol === protocol}
              onClick={() => void onCheck(protocol)}
            >
              检测
            </Button>
          </div>
        );
      })}
    </div>
  );

  return (
    <DetailSection
      title="协议接口"
      description="检测使用已保存的配置，结果仅确认接口存在，模型调用仍需单独验证。"
    >
      {provider.status !== 'active' ? (
        <Alert showIcon type="warning" title="供应商已停用，无法执行新检测" />
      ) : null}
      {requestError ? <Alert showIcon type="error" title={requestError} /> : null}
      <QueryState
        isLoading={loading}
        error={error}
        data={allProtocols}
        isEmpty={(protocols) => protocols.length === 0}
        onRetry={onRetry}
        emptyDescription="暂无平台协议"
      >
        {() => (
          <InlineTabs
            size="small"
            items={[
              {
                key: 'conversation',
                label: '对话与向量',
                children: renderProtocolRows(conversationProtocols)
              },
              {
                key: 'media',
                label: '重排、图像与语音',
                children: renderProtocolRows(mediaProtocols)
              }
            ]}
          />
        )}
      </QueryState>
    </DetailSection>
  );
}

function ProtocolCheckConclusion({
  provider,
  evidence
}: {
  provider: ProviderView;
  evidence?: ProviderProtocolCheckEvidence;
}) {
  const presentation = protocolEvidencePresentation(
    protocolCheckState(provider, evidence),
    evidence
  );
  return (
    <div className="provider-protocol-evidence">
      <Tag
        bordered={false}
        color={
          presentation.tone === 'error'
            ? 'error'
            : presentation.http && presentation.conclusion === '接口存在'
              ? 'success'
              : 'default'
        }
      >
        {presentation.conclusion}
      </Tag>
      {presentation.http ? (
        <span className="provider-protocol-meta">{presentation.http}</span>
      ) : null}
    </div>
  );
}

function credentialStatusLabel(status?: ProviderView['credentialStatus']) {
  if (status === 'ok') return '已配置';
  if (status === 'missing') return '未配置';
  if (status === 'unavailable') return '不可用';
  return '未知';
}

function credentialStatusColor(status?: ProviderView['credentialStatus']) {
  if (status === 'ok') return 'success';
  if (status === 'missing') return 'warning';
  if (status === 'unavailable') return 'error';
  return 'default';
}

export function ProviderModelsTab({
  provider,
  active,
  configuredModels,
  catalogReady,
  onManage,
  onAddModel,
  onViewModel,
  onOpenCatalogModel
}: {
  provider: ProviderView;
  active: boolean;
  configuredModels: CatalogView[];
  catalogReady: boolean;
  onManage: () => void;
  onOpenCatalogModel: (catalogId: string) => void;
  onAddModel: (model: DiscoveredProviderModel) => void;
  onViewModel: (model: DiscoveredProviderModel) => void;
}) {
  const configuredModelIDs = new Set(configuredModels.map((model) => model.upstreamModelId));
  const disabledModelIDs = new Set(
    configuredModels
      .filter((model) => model.status === 'disabled')
      .map((model) => model.upstreamModelId)
  );
  const [addingModel, setAddingModel] = useState(false);
  const create = useCreateCatalog();
  const update = useUpdateCatalog();
  const [search, setSearch] = useState('');
  const managedTenant = useContext(ManagementScopeContext)?.tenantId;
  const canManage = useCan('model.manage');
  const canGrant = useCan('model.grant');
  const showBatch = Boolean(
    managedTenant && canManage && !provider.modelOrigin?.endsWith('personal')
  );
  const teams = useTeams({ enabled: showBatch && canGrant && active, retry: false });
  const [selected, setSelected] = useState<string[]>([]);
  const [teamId, setTeamId] = useState<string>();
  const [protocol, setProtocol] = useState<LanguageProtocol>(
    () =>
      matchSetupProvider(provider.baseUrl)?.protocol ??
      (provider.providerKey === 'anthropic' ? 'anthropic.messages' : 'openai.chat')
  );
  const manualRegistration = requiresManualModelRegistration(provider.baseUrl, protocol);
  const result = useQuery({
    queryKey: ['provider-model-discovery', provider.id, provider.updatedAt, protocol],
    queryFn: () => providersApi.discoverModels({ providerId: provider.id, protocol }),
    enabled: !manualRegistration && provider.status === 'active' && active,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  const byId = new Map(
    (result.data?.data ?? result.data?.models ?? []).map((model) => [model.id, model])
  );
  const models = [...byId.values()];
  const query = search.trim().toLocaleLowerCase();
  const savedOutsideList = configuredModels.filter(
    (model) =>
      !byId.has(model.upstreamModelId) &&
      [model.displayName, model.modelId, model.upstreamModelId].some((value) =>
        value?.toLocaleLowerCase().includes(query)
      )
  );
  const filtered = filterDiscoveredModels(sortDiscoveredModels(models), search);
  const eligible = (id: string) =>
    id.length > 0 && id.length <= 256 && (configuredModelIDs.has(id) || isChatModelCandidate(id));
  const visibleIds = filtered.map((m) => m.id).filter(eligible);
  const selectedIds = selected.filter((id) => byId.has(id) && eligible(id));
  const selectedSet = new Set(selectedIds);
  const selectedVisible = visibleIds.filter((id) => selectedSet.has(id)).length;
  const activeTeams = (teams.data ?? []).filter((team) => team.status === 'active');
  const team = activeTeams.find((item) => item.id === teamId);
  const cache = useQueryClient();
  const batch = useMutation({
    mutationFn: ({
      enterpriseId,
      teamId,
      upstreamModelIds
    }: {
      enterpriseId: string;
      teamId?: string;
      upstreamModelIds: string[];
    }) =>
      providersApi.enableModels(enterpriseId, {
        providerId: provider.id,
        protocol,
        ...(teamId ? { teamId } : {}),
        upstreamModelIds
      }),
    onSuccess: ({ results }) =>
      setSelected(results.filter((row) => 'error' in row).map((row) => row.upstreamModelId)),
    onSettled: () => {
      for (const queryKey of [queryKeys.catalog, queryKeys.grants, queryKeys.selfModels])
        void cache.invalidateQueries({ queryKey });
    }
  });
  const selectionDisabled =
    !catalogReady ||
    batch.isPending ||
    provider.status !== 'active' ||
    provider.credentialStatus !== 'ok' ||
    (Boolean(teamId) && teams.isError) ||
    result.isError ||
    result.isFetching;
  const failed = batch.data?.results.filter((row) => 'error' in row) ?? [];
  const unpriced =
    batch.data?.results.filter((row) => 'needsPricing' in row && row.needsPricing) ?? [];
  function select(ids: string[], checked: boolean) {
    setSelected((current) => toggleAllVisibleModels(current, ids, checked));
  }
  return (
    <DetailSection
      title="上游模型"
      description="读取供应商当前可调用的模型，选择后启用到企业模型目录。"
    >
      <div className="provider-models">
        {addingModel && showBatch && (
          <ProviderModelDialog
            scope="enterprise"
            initialProtocol={protocol}
            provider={provider}
            models={configuredModels}
            create={create}
            update={update}
            onClose={() => setAddingModel(false)}
          />
        )}
        <div className="provider-model-tools">
          <UnifiedSearchInput
            className="provider-model-search"
            value={search}
            onChange={setSearch}
            placeholder="搜索上游模型"
          />
          {showBatch && (
            <Button
              disabled={!catalogReady || batch.isPending}
              onClick={() => setAddingModel(true)}
            >
              手动新增模型
            </Button>
          )}
          {!manualRegistration && (
            <Button
              variant="outlined"
              loading={result.isFetching}
              disabled={batch.isPending || provider.status !== 'active'}
              onClick={() => void result.refetch()}
            >
              {result.data || result.isError ? '重新读取' : '读取模型'}
            </Button>
          )}
        </div>
        {result.data && (
          <Text type="secondary">
            已读取 {models.length} 个 ·{' '}
            {formatProviderReadAt(new Date(result.dataUpdatedAt).toISOString())}
          </Text>
        )}
        {showBatch && !manualRegistration && (
          <div className="provider-model-batch">
            <label>
              新模型的对话协议
              <Select
                aria-label="新模型的对话协议"
                value={protocol}
                disabled={batch.isPending}
                options={LANGUAGE_PROTOCOLS.map((value) => ({
                  value,
                  label: PROTOCOL_DETAILS[value].label
                }))}
                onChange={(value) => {
                  setProtocol(value);
                  setSelected([]);
                  batch.reset();
                }}
              />
            </label>
            {canGrant && teams.error?.status !== 404 && (
              <label>
                授权团队
                <Select
                  aria-label="授权团队"
                  placeholder="暂不授权"
                  allowClear
                  value={team?.id}
                  showSearch={{ optionFilterProp: 'label' }}
                  loading={teams.isLoading}
                  disabled={batch.isPending}
                  notFoundContent="没有可选的启用团队"
                  options={activeTeams.map((item) => ({ value: item.id, label: item.name }))}
                  onChange={(id) => {
                    setTeamId(id);
                    batch.reset();
                  }}
                />
              </label>
            )}
            <div className="provider-model-batch-actions">
              <Checkbox
                disabled={selectionDisabled || !visibleIds.length}
                checked={visibleIds.length > 0 && selectedVisible === visibleIds.length}
                indeterminate={selectedVisible > 0 && selectedVisible < visibleIds.length}
                onChange={(event) => select(visibleIds, event.target.checked)}
              >
                {search.trim() ? '全选搜索结果' : '全选模型'}
              </Checkbox>
              <Button
                type="primary"
                loading={batch.isPending}
                disabled={selectionDisabled || (Boolean(teamId) && !team) || !selectedIds.length}
                onClick={() => {
                  if (managedTenant)
                    batch.mutate({
                      enterpriseId: managedTenant,
                      ...(team ? { teamId: team.id } : {}),
                      upstreamModelIds: selectedIds
                    });
                }}
              >
                {team ? '启用并授权' : '启用模型'}
                {selectedIds.length ? `（${selectedIds.length}）` : ''}
              </Button>
            </div>
            {team && selectedIds.length > 0 && (
              <Text type="secondary" className="provider-batch-note">
                首次直接授权后，该团队将使用自己的模型池。成员单独获得的模型授权仍然有效。
              </Text>
            )}
            {selectedIds.some((id) => disabledModelIDs.has(id)) && (
              <Text type="secondary" className="provider-batch-note">
                所选模型包含已停用项，启用后原有授权也会恢复生效。
              </Text>
            )}
            {teams.isError && teams.error.status !== 404 && (
              <Alert
                className="provider-batch-note"
                showIcon
                type="error"
                title="团队列表读取失败"
                action={<Button onClick={() => void teams.refetch()}>重试</Button>}
              />
            )}
            {batch.isError && (
              <Alert
                className="provider-batch-note"
                showIcon
                type="error"
                title="批量启用未完成"
                description={errorMessage(batch.error, '请重试已选模型。')}
              />
            )}
            {batch.data && (
              <Alert
                className="provider-batch-note"
                showIcon
                type={failed.length ? 'warning' : 'success'}
                title={`${team ? '已为' + team.name + '启用' : '已启用'} ${batch.data.results.length - failed.length} 个模型${failed.length ? `，${failed.length} 个未完成` : ''}`}
                description={
                  <>
                    {failed.length > 0 && (
                      <ul>
                        {failed.map((row) => (
                          <li key={row.upstreamModelId}>
                            {row.upstreamModelId} · {row.error}
                          </li>
                        ))}
                      </ul>
                    )}
                    {unpriced.length > 0 && (
                      <Disclosure>
                        <Disclosure.Summary>{unpriced.length} 个模型待配置价格</Disclosure.Summary>
                        使用金额预算时，请在模型配置中补充价格。
                        <ul>
                          {unpriced.map((row) => (
                            <li key={row.upstreamModelId}>{row.upstreamModelId}</li>
                          ))}
                        </ul>
                      </Disclosure>
                    )}
                  </>
                }
              />
            )}
          </div>
        )}

        {manualRegistration ? (
          <Text type="secondary">填写模型 ID 或推理接入点 ID。</Text>
        ) : result.isError ? (
          <Alert showIcon type="error" title={errorMessage(result.error, '读取模型失败')} />
        ) : result.isLoading ? (
          <Text type="secondary">正在读取模型</Text>
        ) : !result.data ? (
          <Text type="secondary">尚未读取上游模型</Text>
        ) : (
          <ProviderModelRows
            models={filtered}
            selection={
              showBatch
                ? { selected: selectedSet, disabled: selectionDisabled, eligible, select }
                : undefined
            }
            configuredModelIDs={configuredModelIDs}
            catalogReady={catalogReady}
            search={search}
            onAddModel={onAddModel}
            onViewModel={onViewModel}
          />
        )}
        {catalogReady && !result.isLoading && savedOutsideList.length > 0 && (
          <section className="provider-model-saved">
            <h3>{result.isSuccess ? '供应商列表外的已配置模型' : '已配置模型'}</h3>
            <ul className="provider-model-list">
              {savedOutsideList.map((model) => (
                <li key={model.id}>
                  <div>
                    <strong>{model.displayName || model.upstreamModelId}</strong>
                    {model.displayName && model.displayName !== model.upstreamModelId && (
                      <span>{model.upstreamModelId}</span>
                    )}
                  </div>
                  <Tag bordered={false} color={model.status === 'disabled' ? 'default' : 'success'}>
                    {model.status === 'disabled' ? '已停用' : '已启用'}
                  </Tag>
                  <Button type="link" onClick={() => onOpenCatalogModel(model.id)}>
                    查看配置
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <div className="provider-model-footer">
          <Text type="secondary">
            {catalogReady
              ? `当前供应商已配置 ${configuredModels.length} 个模型`
              : '尚未确认已配置模型'}
          </Text>
          <Button type="link" onClick={onManage}>
            管理全部模型
          </Button>
        </div>
      </div>
    </DetailSection>
  );
}

export function ProviderModelRows({
  models,
  selection,
  configuredModelIDs,
  catalogReady,
  search,
  onAddModel,
  onViewModel
}: {
  models: DiscoveredProviderModel[];
  selection?:
    | {
        selected: ReadonlySet<string>;
        disabled: boolean;
        eligible: (id: string) => boolean;
        select: (ids: string[], checked: boolean) => void;
      }
    | undefined;
  configuredModelIDs: ReadonlySet<string>;
  catalogReady: boolean;
  search: string;
  onAddModel: (model: DiscoveredProviderModel) => void;
  onViewModel: (model: DiscoveredProviderModel) => void;
}) {
  if (!models.length)
    return <Text type="secondary">{search.trim() ? '没有匹配的模型' : '未返回模型'}</Text>;
  return (
    <ul className="provider-model-list">
      {models.map((model) => {
        const configured = configuredModelIDs.has(model.id);
        const title = model.displayName?.trim() || model.id;
        return (
          <li key={model.id}>
            {selection && (
              <Checkbox
                aria-label={`选择 ${title}`}
                checked={selection.selected.has(model.id)}
                disabled={selection.disabled || !selection.eligible(model.id)}
                onChange={(event) => selection.select([model.id], event.target.checked)}
              />
            )}
            <div>
              <strong>{title}</strong>
              {title !== model.id && <span>{model.id}</span>}
            </div>
            <Tag
              bordered={false}
              color={
                !catalogReady
                  ? 'default'
                  : configured
                    ? 'success'
                    : selection && !selection.eligible(model.id)
                      ? 'warning'
                      : 'default'
              }
            >
              {catalogReady
                ? configured
                  ? '已配置'
                  : selection && !selection.eligible(model.id)
                    ? '需单独配置'
                    : '未配置'
                : '配置状态未知'}
            </Tag>
            <Button
              type="link"
              disabled={!catalogReady}
              onClick={() => (configured ? onViewModel(model) : onAddModel(model))}
            >
              {configured ? '查看配置' : '去配置'}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

function isFormValidationError(error: unknown) {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'errorFields' in error &&
    Array.isArray((error as { errorFields?: unknown[] }).errorFields)
  );
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError && apiProblemCode(error) === 'modelhub_invalid_provider_url') {
    return '连接地址无效：请使用 http:// 或 https:// 开头的公网地址';
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

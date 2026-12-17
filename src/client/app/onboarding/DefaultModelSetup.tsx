import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { isOutageError, useServiceUnavailable } from '@keeco/shared/api/serviceAvailability';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { starmapConnectionHref } from '@keeco/plugins/starmap/client';
import { Check, ChevronRight, MessageSquareText, Plus } from 'lucide-react';
import { Button, Modal, ContentState, UnifiedSearchInput } from '@keeco/components/basic';
import type { AuthorizedModel } from '@keeco/shared/api';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { setupProviders } from '@keeco/contracts/omniroute/setup-providers';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveModelProviderLogo } from '@keeco/shared/brandLogos';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { reportedModelCapabilityLabels } from '@keeco/shared/composerModelCapabilities';
import { useSelfExecutionModels } from '@keeco/shared/hooks';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ModelSetupHeading } from '@keeco/components/advanced/ProviderConnectionFields';
import { ModelSetupWizard } from './ModelConnectionForm';
import { checkModelReadiness, modelCheckFailure } from './modelReadiness';
import { PersonalWelcomeFlow } from './PersonalWelcomeFlow';

function modelSource(model: AuthorizedModel) {
  const preset =
    setupProviders().find((entry) => entry.id === model.catalogProviderId) ??
    matchSetupProvider(model.baseUrl);
  const origin = model.modelOrigin ?? (model.enterpriseProvided ? 'cloud-enterprise' : undefined);
  const originLabel =
    origin === 'cloud-enterprise'
      ? interfaceCopy('云端企业模型')
      : origin === 'cloud-personal'
        ? interfaceCopy('云端个人模型')
        : undefined;
  return [model.providerName?.trim() || (preset && interfaceCopy(preset.label)), originLabel]
    .filter(Boolean)
    .join(' · ');
}

/** The same recovery path is used by settings and every shared session composer. */
export function DefaultModelSetup({
  onClose,
  onReady,
  initialModelId,
  firstUse = false,
  draft,
  inline = false,
  onConfigure
}: {
  onClose?: () => void;
  inline?: boolean;
  onConfigure?: () => void;
  onReady?: () => void;
  initialModelId?: string;
  firstUse?: boolean;
  draft?: string;
}) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const compact = useMobileForm();
  const scopeKey = authSubjectId(user);
  const defaults = useUserDefaultModel({ refetchOnMount: false, retryOnMount: false });
  // Only registered, authorized chat models can be saved as a default.
  const models = useSelfExecutionModels({ scopeKey });
  const [step, setStep] = useState<'welcome' | 'connect' | 'choose'>();
  const [formBusy, setFormBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [checking, setChecking] = useState<string>();
  const [actionError, setActionError] = useState('');
  const pending = useRef(false);
  const usageNoteId = useId();
  const usageNote = interfaceCopy('设为默认前会验证模型，并产生少量用量。');
  const finish = onReady ?? onClose;
  const available = canRetainQueryData(models.error) ? models.data : undefined;
  const rows = (available ?? []).map((model) => ({
    id: model.modelCatalogId || model.modelId,
    name: model.displayName || model.modelId,
    capabilities: reportedModelCapabilityLabels(model),
    source: modelSource(model),
    model
  }));
  const effective =
    !defaults.isError && defaults.data?.available ? defaults.data.effectiveModelId : undefined;
  const currentId = defaults.data?.defaultModelId === 'auto' ? undefined : effective;
  const preferred = initialModelId ?? effective;
  const query = search.trim().toLowerCase();
  const visible = rows
    .filter(({ name, model, source, capabilities }) =>
      [name, model.upstreamModelId, source, ...capabilities].some((value) =>
        value?.toLowerCase().includes(query)
      )
    )
    .sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred));
  const readError = defaults.isError || models.isError;
  const unavailable =
    useServiceUnavailable() && (isOutageError(models.error) || isOutageError(defaults.error));
  const loading =
    (!readError && (models.isPending || defaults.isPending)) || (unavailable && !rows.length);
  const empty = !readError && !loading && rows.length === 0;
  const prior = defaults.data?.defaultModelId;
  const brokenDefault = !defaults.data?.available && prior && prior !== 'auto';
  // Retain the active flow when verification or periodic refetches update the catalog.
  if (!inline && empty && (!step || step === 'choose'))
    setStep(!step && firstUse && !brokenDefault ? 'welcome' : 'connect');
  const connecting = step === 'connect';
  const refresh = () => {
    void models.refetch();
    void defaults.refetch();
  };
  const storageKey = `model-recovery:${scopeKey}`;
  if (step === 'welcome')
    return (
      <PersonalWelcomeFlow
        dialog
        signedIn
        storageKey={storageKey}
        modelState="empty"
        draft={draft}
        onDismiss={() => onClose?.()}
        onStart={() => {
          refresh();
          finish?.();
        }}
      />
    );

  async function verifyAndSave(id: string) {
    if (pending.current) return;
    pending.current = true;
    setChecking(id);
    setActionError('');
    let verified = false;
    try {
      const result = await checkModelReadiness(id);
      if (result.status !== 'available') {
        setActionError(modelCheckFailure(result));
        return;
      }
      verified = true;
      await defaults.save.mutateAsync(id);
      finish?.();
    } catch {
      setActionError(
        interfaceCopy(
          verified ? '默认模型保存失败，请重试。' : '模型验证失败，请检查连接或选择其他模型。'
        )
      );
    } finally {
      pending.current = false;
      setChecking(undefined);
    }
  }
  const blocked = Boolean(checking) || formBusy;
  const content = (
    <div className={inline ? 'default-model-picker default-model-inline' : 'default-model-picker'}>
      {((inline && rows.length > 0) || rows.length > 6 || search) && (
        <div className="default-model-toolbar">
          <UnifiedSearchInput
            type="search"
            presentation={compact ? 'mobile' : 'default'}
            className="default-model-search"
            value={search}
            onChange={setSearch}
            placeholder={interfaceCopy('搜索模型或供应商')}
          />
          {inline && rows.length > 0 && (
            <Button
              mobileAction={compact ? 'secondary' : undefined}
              className="default-model-connect"
              disabled={blocked}
              onClick={onConfigure}
            >
              {interfaceCopy('连接模型服务')}
            </Button>
          )}
        </div>
      )}
      {readError && !unavailable && (
        <StatusNotice as="div" tone="error" className="default-model-read-error" role="alert">
          <span>
            {models.isError
              ? interfaceCopy('模型目录读取失败，请刷新后重试。')
              : defaults.errorMessage}
          </span>
          <Button
            type="text"
            loading={models.isFetching || defaults.isFetching}
            disabled={blocked}
            onClick={() => {
              if (models.isError) void models.refetch();
              if (defaults.isError) void defaults.refetch();
            }}
          >
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      )}
      {brokenDefault && !defaults.isError && (
        <StatusNotice as="p" tone="warning" role="status">
          {interfaceCopy('默认模型暂不可用')}
          {' · '}
          {prior.startsWith('connected/') ? (
            <Link to="/profile" onClick={onClose}>
              {interfaceCopy('查看企业资源')}
            </Link>
          ) : (
            <Link to="/settings/models?tab=services" onClick={onClose}>
              {interfaceCopy('管理模型服务')}
            </Link>
          )}
        </StatusNotice>
      )}
      {(connecting || step === 'choose') && (
        <div className="default-model-connection" hidden={!connecting}>
          <ModelSetupWizard
            embedded
            canConfigure={connecting}
            storageKey={storageKey}
            onBusyChange={setFormBusy}
            onClose={() => onClose?.()}
            onConnected={() => {
              refresh();
              finish?.();
            }}
          />
          {empty && !brokenDefault && !onReady && !formBusy && (
            <Link
              className="default-model-alternative"
              to={starmapConnectionHref('enterprise')}
              onClick={onClose}
            >
              {interfaceCopy('连接企业资源')}
            </Link>
          )}
        </div>
      )}
      {!connecting &&
        (loading ? (
          <ContentLoadingIsolation>
            <ContentState
              busy
              className="default-model-loading"
              title={interfaceCopy('正在加载模型…')}
            />
          </ContentLoadingIsolation>
        ) : (
          <>
            {initialModelId &&
              models.isSuccess &&
              !rows.some((row) => row.id === initialModelId) && (
                <StatusNotice as="p" tone="warning" role="status">
                  {interfaceCopy('所选模型当前不可用，请重新选择。')}
                </StatusNotice>
              )}
            {rows.length > 0 && (
              <>
                <p className="default-model-note" id={usageNoteId}>
                  {usageNote}
                </p>
                <ul className="default-model-list">
                  {visible.map(({ id, name, model, capabilities, source }) => {
                    const current = id === currentId;
                    return (
                      <li
                        key={id}
                        className="default-model-row"
                        data-current={current || undefined}
                        data-checking={checking === id || undefined}
                      >
                        <BrandLogoAvatar
                          label={name}
                          logo={resolveModelProviderLogo(
                            model.upstreamModelId,
                            name,
                            model.providerName
                          )}
                          className="default-model-logo"
                        />
                        <div className="default-model-row-copy">
                          <strong>{name}</strong>
                          {(source || capabilities.length > 0) && (
                            <div className="default-model-metadata">
                              {source && <span className="default-model-source">{source}</span>}
                              {capabilities.length > 0 && (
                                <span className="default-model-capabilities">
                                  {capabilities.map((capability) => (
                                    <small key={capability}>{capability}</small>
                                  ))}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="default-model-row-action">
                          {current && (
                            <span className="default-model-current">
                              {!inline && <Check size={14} aria-hidden />}
                              {interfaceCopy('当前默认')}
                            </span>
                          )}
                          {(!current || onReady || inline) && (
                            <Button
                              className="default-model-apply"
                              mobileAction={
                                compact ? (current ? 'secondary' : 'primary') : undefined
                              }
                              type={inline ? 'default' : 'text'}
                              aria-label={
                                current
                                  ? interfaceCopy('重新验证')
                                  : interfaceCopy('将 {{name}} 设为默认', { name })
                              }
                              aria-describedby={usageNoteId}
                              loading={checking === id}
                              disabled={blocked}
                              onClick={() => void verifyAndSave(id)}
                            >
                              {interfaceCopy(current ? '重新验证' : '设为默认')}
                              {!inline && <ChevronRight size={14} aria-hidden />}
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {!visible.length && (
                  <StatusNotice as="p" tone="info" role="status">
                    {interfaceCopy('没有匹配的模型')}
                  </StatusNotice>
                )}
              </>
            )}
            {actionError && (
              <StatusNotice as="p" tone="error" role="alert">
                {actionError}
              </StatusNotice>
            )}
            {inline && empty && (
              <div className="default-model-empty">
                <MessageSquareText size={24} aria-hidden />
                <strong>{interfaceCopy('尚无可选的会话模型')}</strong>
                <Button type="primary" icon={<Plus size={15} />} onClick={onConfigure}>
                  {interfaceCopy('连接模型服务')}
                </Button>
              </div>
            )}
          </>
        ))}
      {!inline && !connecting && (
        <Button
          type="text"
          className="default-model-back"
          icon={<Plus size={16} />}
          disabled={blocked}
          onClick={() => {
            setActionError('');
            setStep('connect');
          }}
        >
          {interfaceCopy('连接模型服务')}
        </Button>
      )}
    </div>
  );
  if (inline) return content;
  return (
    <Modal
      open
      className="model-setup-modal"
      title={
        <ModelSetupHeading
          label={interfaceCopy(connecting ? '连接模型服务' : '选择默认模型')}
          onBack={connecting && rows.length > 0 ? () => setStep('choose') : undefined}
          busy={blocked}
        />
      }
      overlaySize="standard"
      footer={null}
      onCancel={blocked ? undefined : onClose}
      closable={!blocked}
      keyboard={!blocked}
      mask={{ closable: !blocked }}
    >
      {content}
    </Modal>
  );
}

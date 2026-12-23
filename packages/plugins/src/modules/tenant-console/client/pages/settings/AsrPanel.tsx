import { speechAdmin } from '@keeco/shared/pluginUI/speechAdmin';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { Mic } from 'lucide-react';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Alert, App, Button, Form, Input, Modal, Select, Switch } from '@keeco/components/basic';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from '../tenant/EnterpriseDetailHeader';
import { modelResourceConfirmation } from '../tenant/modelResourceConfirmation';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  type AsrProviderKey,
  type AsrSettings,
  type UpdateAsrSettingsRequest
} from '@keeco/shared/api/types/asrSettings';
import { formatActivityDateTime } from '@keeco/shared/domain';

const OPTIONAL_MARK = /(?:（可[选選]）|\(optional\)|（任意）|\(선택\))$/i;

function websocketAddressError(value: string): string | undefined {
  let target: URL | null;
  try {
    target = new URL(value);
  } catch {
    target = null;
  }
  if (!target || !['ws:', 'wss:'].includes(target.protocol) || target.username || target.password) {
    return '服务地址须使用 ws:// 或 wss:// 且不能包含用户名或密码。';
  }
  return undefined;
}

function fieldLabelParts(label: string) {
  const match = OPTIONAL_MARK.exec(label);
  return {
    text: match ? label.slice(0, match.index).trimEnd() : label,
    embeddedUnit: match?.[0]
  };
}

export function AsrPanel({
  tenantId,
  canManage,
  tenantName = '',
  onSaved,
  onBack,
  onDisableDismissed,
  toggleOnOpen = false
}: {
  tenantId: string;
  canManage: boolean;
  tenantName?: string;
  onSaved?: () => void;
  onBack?: () => void;
  onDisableDismissed?: (reason: 'cancel' | 'invalid') => void;
  toggleOnOpen?: boolean;
}) {
  if (!speechAdmin) return <UnavailableSurface />;
  const { useAsrSettings, useUpdateAsrSettings } = speechAdmin;

  const { t } = useTranslation();
  const { message } = App.useApp();
  const compact = useMobileForm();
  const query = useAsrSettings(tenantId);
  const update = useUpdateAsrSettings(tenantId);
  const [awaitingRead, setAwaitingRead] = useState(false);
  const denied = query.error?.status === 401 || query.error?.status === 403;

  useEffect(() => {
    if (!awaitingRead || query.isFetching) return;
    if (!query.error) setAwaitingRead(false);
  }, [awaitingRead, query.error, query.isFetching]);

  if (query.isLoading && !query.data) {
    return (
      <PagePanel title="企业流式识别">
        <ContentState busy title="正在读取配置" />
      </PagePanel>
    );
  }
  if (denied || !query.data) {
    return (
      <PagePanel title="企业流式识别">
        <ContentState
          tone="warning"
          title={denied ? '无权读取企业语音配置' : '无法读取语音识别配置'}
          description={
            denied
              ? '当前账号不能查看此企业的语音识别配置。'
              : '尚未取得当前企业的配置，暂不能编辑。'
          }
          actions={<Button onClick={() => void query.refetch()}>重试</Button>}
        />
      </PagePanel>
    );
  }

  return (
    <div className="asr-stack">
      {query.error && (
        <Alert
          type="error"
          showIcon
          title={awaitingRead ? '配置已保存，重新读取失败' : '重新读取配置失败'}
          description={awaitingRead ? '保存已经成功，无需再次提交。' : undefined}
          action={
            <Button color="primary" onClick={() => void query.refetch()}>
              重新读取
            </Button>
          }
        />
      )}
      {!canManage && <Alert type="warning" showIcon title={t('settings.readOnlyWarning')} />}
      <AsrSettingsForm
        compact={compact}
        onBack={onBack}
        onDisableDismissed={onDisableDismissed}
        toggleOnOpen={canManage && toggleOnOpen}
        onReload={async () => !(await query.refetch()).error}
        settings={query.data}
        canManage={canManage}
        tenantName={tenantName}
        pending={update.isPending}
        onSave={async (body) => {
          await update.mutateAsync(body);
          setAwaitingRead(true);
          message.success(t('settings.asr.saved'));
          onSaved?.();
        }}
      />
    </div>
  );
}

function AsrSettingsForm({
  settings,
  onBack,
  onDisableDismissed,
  toggleOnOpen,
  onReload,
  compact,
  canManage,
  tenantName,
  pending,
  onSave
}: {
  onBack?: () => void;
  onDisableDismissed?: (reason: 'cancel' | 'invalid') => void;
  toggleOnOpen: boolean;
  onReload: () => Promise<boolean>;
  compact: boolean;
  settings: AsrSettings;
  canManage: boolean;
  tenantName: string;
  pending: boolean;
  onSave: (body: UpdateAsrSettingsRequest) => Promise<void>;
}) {
  if (!speechAdmin) return <UnavailableSurface />;
  const { asrProviderFields, asrProviderKeys } = speechAdmin;

  const { t } = useTranslation();
  const [draft, setDraft] = useState<{
    provider: AsrSettings['provider'];
    enabled: boolean;
    configs: Partial<Record<AsrProviderKey, Record<string, string>>>;
    baseline: AsrSettings;
  } | null>(() =>
    toggleOnOpen && !settings.enabled
      ? { provider: settings.provider, enabled: true, configs: {}, baseline: settings }
      : null
  );
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [verifyResult, setVerifyResult] = useState(false);
  const [disableOpen, setDisableOpen] = useState(toggleOnOpen && settings.enabled);
  const [acknowledgedSettings, setAcknowledgedSettings] = useState('');
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  const enableRegion = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const { provider, enabled } = draft ?? settings;
  const config = (provider && draft?.configs[provider]) || {};
  const baseline = draft?.baseline ?? settings;
  const providerName = (key: string) => (key ? t(`settings.asr.providers.${key}.name`) : '');
  const changeDraft = (
    nextProvider: AsrSettings['provider'],
    nextEnabled: boolean,
    values?: Record<string, string>
  ) => {
    setDraft({
      provider: nextProvider,
      enabled: nextEnabled,
      baseline,
      configs:
        values && nextProvider
          ? { ...draft?.configs, [nextProvider]: values }
          : (draft?.configs ?? {})
    });
  };
  const fields = provider ? asrProviderFields[provider] : [];
  const providerChanged = provider !== settings.provider && Boolean(settings.provider);
  const secretConfigured = (name: string) => {
    if (provider !== settings.provider) return false;
    const value = settings.providerConfig[name];
    if (typeof value === 'string') return value.length > 0;
    return Boolean(value && typeof value === 'object' && value.configured);
  };
  const savedText = (name: string) => {
    if (provider !== settings.provider) return '';
    const value = settings.providerConfig[name];
    return typeof value === 'string' ? value : '';
  };
  const providerValue = (name: string) => config[name] ?? '';
  const displayedText = (name: string) =>
    config[name] !== undefined ? config[name]!.trim() : savedText(name).trim();
  const changes = fields.filter((field) => {
    if (config[field.name] === undefined) return false;
    const next = config[field.name]!.trim();
    return field.secret ? next !== '' : next !== savedText(field.name);
  });
  const isDirty =
    enabled !== settings.enabled || provider !== settings.provider || changes.length > 0;
  useManagementDraft(isDirty, pending || disableOpen);
  const incomingSettings = JSON.stringify(settings);
  const conflict =
    isDirty &&
    incomingSettings !== JSON.stringify(baseline) &&
    incomingSettings !== acknowledgedSettings;

  useEffect(() => {
    if (!focusTarget) return;
    document.getElementById(focusTarget)?.focus();
    setFocusTarget(null);
  }, [focusTarget]);
  useEffect(() => {
    if (disableOpen || !returnFocus.current) return;
    returnFocus.current = false;
    enableRegion.current?.querySelector<HTMLElement>('[role="switch"]')?.focus();
  }, [disableOpen]);

  const closeDisable = () => {
    if (pending) return;
    returnFocus.current = true;
    setDisableOpen(false);
    onDisableDismissed?.('cancel');
  };
  const handleReset = () => {
    setVerifyResult(false);
    setDraft(null);
    setError('');
    setFieldErrors({});
    setAcknowledgedSettings(incomingSettings);
  };
  function collectErrors(nextProvider: AsrProviderKey) {
    const errors: Record<string, string> = {};
    for (const field of asrProviderFields[nextProvider]) {
      const label = fieldLabelParts(
        t(`settings.asr.providers.${nextProvider}.fields.${field.name}`)
      ).text;
      const typed = providerValue(field.name).trim();
      const value = field.secret
        ? typed || (secretConfigured(field.name) ? 'saved' : '')
        : displayedText(field.name);
      if (field.required && !value) errors[field.name] = `请填写${label}`;
      if (field.name === 'baseUrl' && value && !errors.baseUrl) {
        const problem = websocketAddressError(value);
        if (problem) errors.baseUrl = problem;
      }
    }
    return errors;
  }
  async function handleSave(nextEnabled = enabled): Promise<'saved' | 'invalid' | 'failed'> {
    if (!provider || pending || !canManage || verifyResult) return 'failed';
    const errors = collectErrors(provider);
    setFieldErrors(errors);
    const firstInvalid = fields.find((field) => errors[field.name]);
    if (firstInvalid) {
      setFocusTarget(`asr-${provider}-${firstInvalid.name}`);
      setError('');
      return 'invalid';
    }
    setError('');
    try {
      await onSave({
        enabled: nextEnabled,
        provider,
        providerConfig: Object.fromEntries(
          changes.map((field) => [field.name, config[field.name]!.trim()])
        )
      });
      handleReset();
      return 'saved';
    } catch (failure) {
      const messageText = failure instanceof Error ? failure.message : t('settings.asr.saveFailed');
      if (failure instanceof Error && 'status' in failure && failure.status === 0) {
        setVerifyResult(true);
        setError('连接中断，暂不能确定是否已保存。请重新读取配置后核对。');
      } else {
        if (messageText.includes('ws://') || messageText.includes('wss://')) {
          setFieldErrors((current) => ({ ...current, baseUrl: messageText }));
          setFocusTarget(`asr-${provider}-baseUrl`);
        }
        setError(messageText);
      }
      return 'failed';
    }
  }

  const hasSavedConfig =
    Boolean(settings.provider) &&
    provider === settings.provider &&
    fields.some((field) =>
      field.secret ? secretConfigured(field.name) : savedText(field.name).length > 0
    );
  const enableLabel = () => {
    if (isDirty) return enabled ? '启用 · 待保存' : '停用 · 待保存';
    if (!settings.provider && !enabled) return '未启用';
    return enabled ? '已启用' : '已停用';
  };
  const changedNames = new Set(changes.map((field) => field.name));
  const statusText = () => {
    if (!provider) return '未配置';
    if (!isDirty) return settings.provider ? '没有未保存的修改' : '未配置';
    if (provider !== settings.provider) return '供应商与凭据待保存';
    const address = changedNames.has('baseUrl');
    const secret = fields.some((field) => field.secret && changedNames.has(field.name));
    const optional = fields.some(
      (field) => !field.required && !field.secret && changedNames.has(field.name)
    );
    const appId = changedNames.has('appId');
    if (!address && !secret && !optional && !appId && enabled !== settings.enabled) {
      return '启用状态有未保存修改';
    }
    if (address && optional && !secret && !appId) return '地址与可选参数有未保存修改';
    if (address && secret && !optional && !appId) return '地址与密钥修改未保存';
    const parts = [
      address ? '地址' : '',
      appId ? 'AppID' : '',
      secret ? '密钥' : '',
      optional ? '可选参数' : '',
      enabled !== settings.enabled ? '启用状态' : ''
    ].filter(Boolean);
    if (parts.length === 0) return '有未保存修改';
    if (parts.length === 1) return `${parts[0]}有未保存修改`;
    return `${parts.slice(0, -1).join('、')}与${parts[parts.length - 1]}有未保存修改`;
  };
  const scopeName = tenantName || '当前企业';
  const mainFields = fields.filter((field) => field.required || field.secret);
  const optionalFields = fields.filter((field) => !field.required && !field.secret);

  const renderField = (field: (typeof fields)[number]) => {
    const rawLabel = t(`settings.asr.providers.${provider}.fields.${field.name}`);
    const parts = fieldLabelParts(rawLabel);
    const unit = field.required
      ? undefined
      : (parts.embeddedUnit ?? t('settings.asr.optionalSuffix', { defaultValue: '（可选）' }));
    const inputId = `asr-${provider}-${field.name}`;
    const errorId = fieldErrors[field.name] ? `${inputId}-error` : undefined;
    const hintId = `${inputId}-hint`;
    const hint = field.secret
      ? providerChanged
        ? '更换供应商时需重新填写凭据。'
        : '仅填写新密钥时替换，已保存密钥不回显。'
      : field.name === 'baseUrl'
        ? '填写供应商提供的完整地址，使用 ws:// 或 wss://，不得包含用户名或密码。'
        : undefined;
    const describedBy = [
      unit && !parts.embeddedUnit ? `${inputId}-unit` : '',
      hint && !fieldErrors[field.name] ? hintId : '',
      errorId
    ]
      .filter(Boolean)
      .join(' ');
    const edit = (value: string) => {
      setFieldErrors((current) => {
        if (!current[field.name]) return current;
        const next = { ...current };
        delete next[field.name];
        return next;
      });
      changeDraft(provider, enabled, { ...config, [field.name]: value });
    };
    const invalid = Boolean(fieldErrors[field.name]);
    return (
      <div className="asr-field" key={field.name}>
        <label className="asr-field-label" htmlFor={inputId}>
          <span>{parts.text}</span>
          {field.required && (
            <span className="asr-field-unit" aria-hidden="true">
              {' *'}
            </span>
          )}
          {unit && (
            <span id={`${inputId}-unit`} className="asr-field-unit">
              {unit}
            </span>
          )}
          {field.secret && (
            <span className="asr-credential-status">
              <span aria-hidden="true"> · </span>
              {secretConfigured(field.name)
                ? t('settings.asr.secretConfigured')
                : t('settings.asr.secretMissing')}
            </span>
          )}
        </label>
        {field.secret ? (
          <Input.Password
            id={inputId}
            size="large"
            status={invalid ? 'error' : undefined}
            aria-label={rawLabel}
            aria-invalid={invalid}
            aria-describedby={describedBy || undefined}
            aria-required={field.required}
            autoComplete="new-password"
            value={providerValue(field.name)}
            placeholder={
              secretConfigured(field.name) && !providerChanged
                ? '留空保留当前密钥'
                : field.placeholder || parts.text
            }
            onChange={(event) => edit(event.target.value)}
          />
        ) : (
          <Input
            id={inputId}
            size="large"
            status={invalid ? 'error' : undefined}
            aria-label={rawLabel}
            aria-invalid={invalid}
            aria-describedby={describedBy || undefined}
            aria-required={field.required}
            value={config[field.name] ?? savedText(field.name)}
            placeholder={field.placeholder}
            onChange={(event) => edit(event.target.value)}
          />
        )}
        {invalid ? (
          <StatusNotice as="p" tone="error" id={errorId} className="asr-field-error" role="alert">
            {fieldErrors[field.name]}
          </StatusNotice>
        ) : (
          hint && (
            <p id={hintId} className="asr-field-hint">
              {hint}
            </p>
          )
        )}
      </div>
    );
  };

  return (
    <PagePanel className="asr-panel">
      <EnterpriseDetailHeader
        icon={Mic}
        title="企业流式识别"
        description={
          <>
            <span>{scopeName} · 语音识别</span>
            {settings.updatedAt && (
              <>
                {' · '}
                <time dateTime={settings.updatedAt}>
                  {'最近更新 '}
                  {formatActivityDateTime(settings.updatedAt)}
                </time>
              </>
            )}
          </>
        }
      />
      <Form
        layout="vertical"
        disabled={!canManage || pending}
        className="settings-form asr-fields"
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.altKey || event.metaKey || event.ctrlKey) return;
          if (!(event.target instanceof HTMLElement)) return;
          if (event.target.tagName === 'BUTTON' || event.target.getAttribute('role') === 'combobox')
            return;
          event.preventDefault();
          void handleSave();
        }}
      >
        <div className="asr-field">
          <span className="asr-field-label">流式识别</span>
          <div className="asr-enabled" ref={enableRegion}>
            <Switch
              aria-label="企业流式识别"
              checked={enabled}
              disabled={!canManage || pending || verifyResult}
              onChange={(next) => {
                setError('');
                if (!next && settings.enabled && enabled) {
                  setDisableOpen(true);
                  return;
                }
                changeDraft(provider, next);
              }}
            />
            <span>{enableLabel()}</span>
          </div>
        </div>
        <div className="asr-field">
          <label className="asr-field-label" htmlFor="asr-provider">
            {t('settings.asr.providerLabel')}
            <span className="asr-field-unit" aria-hidden="true">
              {' *'}
            </span>
          </label>
          <Select<AsrProviderKey>
            id="asr-provider"
            size="large"
            aria-label={t('settings.asr.providerLabel')}
            aria-required
            value={provider || undefined}
            placeholder="选择供应商"
            onChange={(value) => {
              setFieldErrors({});
              setError('');
              changeDraft(value, enabled);
            }}
            options={asrProviderKeys.map((key) => ({
              value: key,
              label: providerName(key)
            }))}
          />
        </div>
        {!provider && (
          <StatusNotice as="p" tone="neutral" className="asr-note">
            尚未配置企业流式识别。选择供应商后填写凭据。
          </StatusNotice>
        )}
        {providerChanged && provider && (
          <StatusNotice as="p" tone="info" className="asr-notice">
            保存后，企业流式识别将从{providerName(settings.provider)}切换为{providerName(provider)}
            。
          </StatusNotice>
        )}
        {mainFields.map(renderField)}
        {optionalFields.length > 0 && (
          <div className="settings-field-grid">{optionalFields.map(renderField)}</div>
        )}
        {optionalFields.length > 0 && (
          <p className="asr-note">留空时不发送对应参数，由上游服务决定。</p>
        )}
        <p className="asr-note">此设置属于{scopeName}，不改变成员的个人配置或浏览器识别方式。</p>
        {hasSavedConfig && (
          <StatusNotice as="p" tone="neutral" className="asr-verification">
            {isDirty ? '实际识别尚未验证。' : '配置已保存；尚未验证实际识别。'}
          </StatusNotice>
        )}
        {conflict && (
          <Alert
            type="info"
            title="配置已更新，当前草稿已保留"
            action={
              <>
                <Button onClick={() => setAcknowledgedSettings(incomingSettings)}>保留草稿</Button>
                <Button type="primary" onClick={handleReset}>
                  载入当前配置
                </Button>
              </>
            }
          />
        )}
        {error && !disableOpen && (
          <Alert
            type="error"
            showIcon
            title={error}
            description={
              verifyResult
                ? '保留草稿，先核对当前配置，再决定是否重试。'
                : '当前修改尚未生效，填写内容已保留。'
            }
            action={
              verifyResult && (
                <Button
                  type="primary"
                  onClick={async () => {
                    if (await onReload()) {
                      setVerifyResult(false);
                      setError('已重新读取，请核对当前配置后再决定是否保存。');
                    }
                  }}
                >
                  重新读取配置
                </Button>
              )
            }
          />
        )}
      </Form>
      <footer className="asr-footer">
        {onBack && <EnterpriseDetailBack label="返回语音识别" onBack={onBack} disabled={pending} />}
        <StatusNotice as="p" tone="info" role="status">
          {statusText()}
        </StatusNotice>
        <div className="asr-footer-actions">
          <Button
            color="primary"
            htmlType="button"
            disabled={!isDirty || pending}
            onClick={handleReset}
          >
            {compact ? '取消' : '撤销修改'}
          </Button>
          <Button
            type="primary"
            htmlType="button"
            loading={pending}
            disabled={!isDirty || !provider || !canManage || verifyResult}
            onClick={() => void handleSave()}
          >
            {t('settings.asr.save')}
          </Button>
        </div>
      </footer>
      <Modal
        {...modelResourceConfirmation}
        open={disableOpen}
        overlaySize="compact"
        title="停用企业流式识别？"
        okText="停用并保存"
        cancelText="取消"
        okButtonProps={{ danger: true, disabled: pending }}
        confirmLoading={pending}
        onCancel={closeDisable}
        onOk={async () => {
          const result = await handleSave(false);
          if (result === 'failed') return;
          if (result === 'invalid') onDisableDismissed?.('invalid');
          returnFocus.current = result === 'saved';
          setDisableOpen(false);
        }}
      >
        <p className="model-resource-warning">
          停用后，成员不能用企业配置发起新的流式识别。已保存的服务商配置将保留，现有连接、个人配置及浏览器识别不受影响。
        </p>
        <FieldGrid
          columns={1}
          items={[
            { label: '企业', value: scopeName },
            { label: '服务商', value: provider ? providerName(provider) : null }
          ]}
        />
        {error && (
          <StatusNotice as="p" tone="error" className="asr-field-error">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </PagePanel>
  );
}

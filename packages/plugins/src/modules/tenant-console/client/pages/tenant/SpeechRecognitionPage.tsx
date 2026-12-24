import { speechAdmin } from '@keeco/shared/pluginUI/speechAdmin';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { Mic } from 'lucide-react';
import { Button, Switch, ContentState } from '@keeco/components/basic';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useCan } from '@keeco/shared/auth';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ManagementDraftContext, ManagementTabContext } from '@keeco/shared/auth/managementDrafts';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ModelInfoPanel } from './ModelInfoPanel';
import { formatActivityDateTime } from '@keeco/shared/domain';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { localizedAssetField } from '@keeco/contracts';
import { useActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';

import {
  EnterpriseSpeechModel,
  useEnterpriseSpeechModelBinding
} from '../settings/EnterpriseSpeechModel';
import { AsrPanel } from '../settings/AsrPanel';
import { ModelSettingsTable } from './ModelSettingsTable';
import '../settings/SettingsPage.css';
import './ModelEditorActions.css';

function languageName(value: string, locale: string) {
  if (!value) return '由上游服务决定';
  try {
    return new Intl.DisplayNames(locale, { type: 'language' }).of(value) || value;
  } catch {
    return value;
  }
}

export default function SpeechRecognitionPage() {
  const { t } = useTranslation();
  const tenantId = useActiveTenantScope();
  return (
    <ProPageContainer surface="admin" className="speech-recognition-page">
      {tenantId ? (
        <SpeechSettings tenantId={tenantId} key={tenantId} />
      ) : (
        <ContentState title={t('settings.tenantScopeRequired')} />
      )}
    </ProPageContainer>
  );
}

function SpeechSettings({ tenantId }: { tenantId: string }) {
  if (!speechAdmin) return <UnavailableSurface />;
  const { useAsrSettings } = speechAdmin;

  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const compact = useMobileForm();
  const canManage = useCan('model.manage');
  const toolbar = useContext(ManagementToolbarContext);
  const drafts = useContext(ManagementDraftContext);
  const tab = useContext(ManagementTabContext);
  const [field, setField] = useState<string>();
  const bindingDraft = useRef(false);
  const trackBinding = useCallback((pending: boolean) => {
    bindingDraft.current = pending;
    if (pending) setField((current) => current || '#enterprise-speech-model');
  }, []);
  const editor = useRef<HTMLDivElement>(null);
  const asr = useAsrSettings(tenantId);
  const model = useEnterpriseSpeechModelBinding(tenantId);
  const settings = asr.error ? undefined : asr.data;
  const binding = model.isError ? undefined : model.data;
  const selected = binding?.options.find((option) => option.modelId === binding.modelId);
  const selectedName = selected && localizedAssetField(selected, 'name', i18n.language);
  const bindingStatus = model.isPending
    ? '读取中'
    : model.isError
      ? '读取失败'
      : selected
        ? '已绑定'
        : binding?.modelId
          ? '不可用'
          : '未绑定';
  const configured = (enabled: boolean) => ({ enabled, status: enabled ? '已配置' : '未配置' });
  const edit = (id: string) => () => setField(id);
  const back = async () => {
    if (drafts && tab && !(await drafts.confirm('close', new Set([tab.key])))) return;
    bindingDraft.current = false;
    setField(undefined);
  };
  useEffect(() => {
    if (field?.startsWith('#') || field?.startsWith('['))
      editor.current?.querySelector<HTMLElement>(field)?.focus();
  }, [field]);
  const provider = settings?.provider;
  const config = settings?.providerConfig;
  const key = config?.apiKey;
  const hasKey = typeof key === 'string' ? Boolean(key) : Boolean(key?.configured);
  const language = typeof config?.language === 'string' ? config.language : '';
  const action = (name: string) => (canManage ? name : '查看');
  const disabling = field === 'disable' && settings?.enabled === true && canManage;
  const showList = !field || disabling;
  return (
    <div className="speech-recognition-body">
      {(showList || compact || !settings) && (
        <PageHeader
          title={showList ? '语音识别' : '识别服务配置'}
          description="配置企业流式语音识别服务，并指定成员录音使用的模型。"
          back={
            !showList
              ? { label: '返回语音识别', onBack: () => void back() }
              : compact
                ? { label: '返回', onBack: () => navigate(-1) }
                : undefined
          }
        />
      )}
      {showList && asr.isPending && <ContentState busy title="正在读取配置" />}
      {showList && settings && (
        <ModelSettingsTable
          title="企业流式识别"
          icon={Mic}
          extra={
            <Button type="primary" onClick={edit('#asr-provider')}>
              {action('编辑配置')}
            </Button>
          }
          rows={[
            {
              name: '流式识别',
              description: '实时转写会议语音',
              enabled: settings.enabled,
              status: settings.enabled ? '启用' : '停用',
              action: action('设置'),
              control: canManage ? (
                <Switch
                  aria-label="企业流式识别"
                  checked={settings.enabled}
                  onChange={edit(settings.enabled ? 'disable' : 'enable')}
                />
              ) : undefined,
              onClick: edit('[role="switch"]')
            },
            {
              name: '识别服务商',
              featured: true,
              description: provider ? t(`settings.asr.providers.${provider}.name`) : '请选择服务商',
              ...configured(!!provider),
              action: action('选择'),
              onClick: edit('#asr-provider')
            },
            ...(provider === 'openai_compatible'
              ? [
                  {
                    name: '服务地址',
                    description: '企业语音接入地址',
                    ...configured(!!config?.baseUrl),
                    action: action('编辑'),
                    onClick: edit('#asr-openai_compatible-baseUrl')
                  }
                ]
              : []),
            {
              name: '服务密钥',
              description: '仅显示配置状态',
              enabled: hasKey,
              status: hasKey ? '已保存' : '未配置',
              action: action('更新'),
              onClick: edit(provider ? `#asr-${provider}-apiKey` : '#asr-provider')
            },
            ...(provider === 'openai_compatible'
              ? [
                  {
                    name: '识别语言',
                    description: languageName(language, i18n.language),
                    enabled: !!language,
                    status: language ? '已设置' : '默认',
                    action: action('编辑'),
                    onClick: edit('#asr-openai_compatible-language')
                  }
                ]
              : []),
            {
              name: '成员录音模型',
              description: selectedName || '成员录音使用的企业实时转写模型',
              enabled: !!selected,
              status: bindingStatus,
              action: action('选择'),
              onClick: edit('#enterprise-speech-model')
            }
          ]}
        />
      )}
      {(field || (!asr.isPending && !settings)) && (
        <div hidden={disabling}>
          <div className="enterprise-detail-grid" ref={editor}>
            <AsrPanel
              tenantId={tenantId}
              canManage={canManage}
              tenantName={toolbar?.name}
              toggleOnOpen={disabling || (field === 'enable' && settings?.enabled === false)}
              onBack={!compact && field && settings ? () => void back() : undefined}
              onDisableDismissed={
                disabling
                  ? (reason) => setField(reason === 'invalid' ? 'invalid' : undefined)
                  : undefined
              }
              onSaved={() => {
                if (!bindingDraft.current) setField(undefined);
              }}
            />
            <aside className="asr-stack">
              {settings && (
                <ModelInfoPanel
                  items={[
                    { label: '服务状态', value: settings.enabled ? '已启用' : '已停用' },
                    { label: '成员录音', value: selectedName || bindingStatus },
                    { label: '最近更新', value: formatActivityDateTime(settings.updatedAt) }
                  ]}
                />
              )}
              <EnterpriseSpeechModel
                tenantId={tenantId}
                canManage={canManage}
                onDraftChange={trackBinding}
              />
            </aside>
          </div>
        </div>
      )}
    </div>
  );
}

import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { personalCompanionApi } from '../session/personalCompanionApi';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ModelLabel } from '@keeco/components/basic/ModelLabel';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Alert, App, Button, Select, Switch } from '@keeco/components/basic';
import { DocumentNavigationGuard } from '@keeco/plugins/documents/client/DocumentNavigationGuard';
import { TextInput } from '@keeco/components/basic/TextFields';
import {
  AppearanceRow,
  appearanceSelectProps
} from '@keeco/components/advanced/AppearanceSettings';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { useAuth } from '@keeco/shared/auth';
import { useSelfExecutionModels } from '@keeco/shared/hooks';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  COMPANION_DELEGABLE_CAPABILITIES,
  type CompanionSettingsRecord,
  type CompanionSettingsView
} from '@keeco/contracts';
import './CompanionSettings.css';
import { CompanionGoals } from './CompanionGoals';
import { CompanionBrowserPush } from './CompanionBrowserPush';

const endpoint = '/api/v1/personal-companion/settings';
export default function CompanionSettingsPage() {
  const { user } = useAuth();
  return (
    <CompanionSettingsForm
      key={authSubjectId(user) ?? 'signed-out'}
      subjectId={authSubjectId(user)}
      cloudAccountId={user?.kind === 'local-owner' ? undefined : user?.accountId}
    />
  );
}
export function CompanionSettingsForm({
  subjectId,
  cloudAccountId
}: {
  subjectId?: string;
  cloudAccountId?: string;
}) {
  useInterfaceLanguage();
  const settingsLayout = useSettingsLayout();
  const host = useDesktopWindow();
  const { modal } = App.useApp();
  const query = useQuery({
    queryKey: ['companion-settings', subjectId],
    queryFn: () => apiRequest<CompanionSettingsView>(endpoint),
    enabled: !!subjectId,
    retry: false
  });
  const session = useQuery({
    queryKey: ['companion-goal-session', subjectId],
    queryFn: () => personalCompanionApi.read(),
    enabled: !!subjectId,
    retry: false
  });
  const tools = useQuery({
    queryKey: ['companion-delegable-tools', subjectId],
    queryFn: () =>
      apiRequest<{
        capabilities: {
          id: string;
          title: string;
          registered?: boolean;
          unavailableReason?: string;
        }[];
      }>('/api/v1/account/capability-authorizations'),
    enabled: !!subjectId,
    retry: false
  });
  const toolOptions = (tools.data?.capabilities ?? [])
    .filter((tool) => (COMPANION_DELEGABLE_CAPABILITIES as readonly string[]).includes(tool.id))
    .map((tool) => ({
      value: tool.id,
      label: `${interfaceCopy(tool.title)}${
        tool.registered === false || tool.unavailableReason ? '（当前不可用）' : ''
      }`,
      disabled: tool.registered === false || !!tool.unavailableReason
    }));
  const [record, setRecord] = useState<CompanionSettingsRecord | null>(null);
  const [baseline, setBaseline] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const saving = useRef(false);
  const models = useSelfExecutionModels({
    enabled: !!subjectId,
    includePersonalProviders: true,
    scopeKey: subjectId,
    selectedModelId:
      record?.settings.model.mode === 'fixed' ? record.settings.model.modelId : undefined
  });
  useEffect(() => {
    if (query.data && !record) {
      setRecord(query.data.record);
      setBaseline(JSON.stringify(query.data.record.settings));
    }
  }, [query.data, record]);
  for (const id of record?.settings.delegatedTools ?? [])
    if (!toolOptions.some((option) => option.value === id))
      toolOptions.push({ value: id, label: `${id}（当前不可用）`, disabled: true });
  const dirty = !!record && JSON.stringify(record.settings) !== baseline;
  useEffect(() => {
    host?.setCloseWarning(dirty ? 'Kee 设置尚未保存。' : undefined);
    return () => host?.setCloseWarning(undefined);
  }, [dirty, host]);
  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [dirty]);
  const update = (settings: CompanionSettingsRecord['settings']) => {
    if (record) setRecord({ ...record, settings });
    setSaved(false);
  };
  async function save() {
    if (!record || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await apiRequest<CompanionSettingsView>(endpoint, {
        method: 'POST',
        body: { expectedRevision: record.revision, settings: record.settings }
      });
      setRecord(result.record);
      setBaseline(JSON.stringify(result.record.settings));
      setSaved(true);
      await query.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，修改已保留。');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  async function reload() {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await apiRequest<CompanionSettingsView>(endpoint);
      setRecord(result.record);
      setBaseline(JSON.stringify(result.record.settings));
      await query.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取失败，修改已保留。');
    } finally {
      setBusy(false);
    }
  }
  const options = [
    { value: '', label: interfaceCopy('跟随账号默认模型') },
    ...(models.data ?? []).map((model) => ({
      value: model.modelCatalogId || model.modelId,
      label: <ModelLabel model={model}>{model.displayName || model.modelId}</ModelLabel>,
      searchLabel: model.displayName || model.modelId,
      disabled: Boolean(model.unavailableReason)
    }))
  ];
  const selected = record?.settings.model.mode === 'fixed' ? record.settings.model.modelId : '';
  if (selected && !options.some((option) => option.value === selected))
    options.push({ value: selected, label: `${selected}（当前不可用）` });
  return (
    <section className="companion-settings keeco-appearance">
      <DocumentNavigationGuard
        active={dirty}
        canLeave={async () =>
          !busy &&
          Boolean(
            await modal.confirm({
              title: interfaceCopy('有未保存的修改'),
              content: interfaceCopy('关闭后将丢弃未保存的修改。'),
              okText: interfaceCopy('放弃修改'),
              cancelText: interfaceCopy('继续编辑')
            })
          )
        }
      />
      {!settingsLayout && <h1>{interfaceCopy('Kee')}</h1>}
      {session.data?.companion &&
        (host?.titlebarElement ? (
          createPortal(
            <Link
              className="companion-settings-link"
              to={`/session/${session.data.companion.sessionId}`}
            >
              {interfaceCopy('打开会话')}
            </Link>,
            host.titlebarElement
          )
        ) : (
          <div className="companion-settings-entry">
            <Link to={`/session/${session.data.companion.sessionId}`}>
              {interfaceCopy('打开会话')}
            </Link>
          </div>
        ))}
      {session.isError && (
        <LoadFailure title={interfaceCopy('会话读取失败')} onRetry={session.refetch} />
      )}
      {!subjectId ? (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('请先验证账号身份。')}
        </StatusNotice>
      ) : !record ? (
        <>
          <StatusNotice
            as="p"
            tone={query.isError ? 'error' : 'info'}
            role={query.isError ? 'alert' : 'status'}
          >
            {interfaceCopy(query.isError ? '设置读取失败' : '正在读取…')}
          </StatusNotice>
          {query.isError && (
            <Button variant="outlined" onClick={() => void query.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          )}
        </>
      ) : (
        <>
          {query.data?.runtime.state === 'unavailable' && (
            <Alert type="warning" title={interfaceCopy('当前设备无法执行此会话任务')} />
          )}
          <AppearanceRow
            title={interfaceCopy('任务执行')}
            description={interfaceCopy(
              '仅控制 Kee 的私人会话。暂停后保留聊天和历史，停止后续任务工具，不影响其他会话。'
            )}
          >
            <Switch
              aria-label={interfaceCopy('任务执行')}
              checked={record.settings.enabled}
              disabled={
                busy || (!record.settings.enabled && query.data?.runtime.state === 'unavailable')
              }
              onChange={(enabled) => update({ ...record.settings, enabled })}
            />
          </AppearanceRow>
          <AppearanceRow
            title={interfaceCopy('持续推进')}
            description={interfaceCopy(
              '宿主在线时按目标间隔运行，可能产生模型费用。修改设置后，旧目标需重新确认授权。'
            )}
          >
            <Switch
              aria-label={interfaceCopy('持续推进')}
              checked={record.settings.continuous ?? false}
              disabled={busy || !record.settings.enabled}
              onChange={(continuous) => update({ ...record.settings, continuous })}
            />
          </AppearanceRow>
          {query.data?.cloudGoalHosting && (
            <AppearanceRow
              title={interfaceCopy('接收其他设备的持续目标')}
              description={interfaceCopy(
                '同一账号的已授权设备可将目标和相关聊天迁入此云端，沿用剩余预算，使用此处的模型与工具授权。'
              )}
            >
              <Switch
                aria-label={interfaceCopy('接收其他设备的持续目标')}
                checked={record.settings.acceptMigratedGoals ?? false}
                disabled={busy || !record.settings.continuous}
                onChange={(acceptMigratedGoals) =>
                  update({ ...record.settings, acceptMigratedGoals })
                }
              />
            </AppearanceRow>
          )}
          <CompanionGoals
            subjectId={subjectId}
            revision={record.revision}
            enabled={!dirty && record.settings.enabled && !!record.settings.continuous}
          />
          <AppearanceRow
            title={interfaceCopy('委托工具')}
            description={interfaceCopy('选择此任务可使用的工具。')}
          >
            <Select
              {...appearanceSelectProps}
              mode="multiple"
              aria-label={interfaceCopy('委托工具')}
              placeholder={interfaceCopy('选择委托工具')}
              value={record.settings.delegatedTools ?? []}
              options={toolOptions}
              loading={tools.isLoading}
              disabled={busy || tools.isError}
              optionFilterProp="searchLabel"
              onChange={(delegatedTools: string[]) =>
                update({
                  ...record.settings,
                  delegatedTools: delegatedTools as typeof record.settings.delegatedTools
                })
              }
            />
          </AppearanceRow>
          <AppearanceRow
            title={interfaceCopy('应用内通知')}
            description={interfaceCopy('完成、失败、达到预算或需要答复时提醒。')}
          >
            <Switch
              aria-label={interfaceCopy('应用内通知')}
              disabled={busy}
              checked={record.settings.notifications.channels.includes('in-app')}
              onChange={(enabled) =>
                update({
                  ...record.settings,
                  notifications: {
                    ...record.settings.notifications,
                    channels: enabled
                      ? [...new Set([...record.settings.notifications.channels, 'in-app' as const])]
                      : []
                  }
                })
              }
            />
          </AppearanceRow>
          <AppearanceRow
            title={interfaceCopy('系统通知')}
            description={
              query.data?.systemNotificationFailed
                ? interfaceCopy('系统未确认显示通知，请检查系统通知权限。')
                : !query.data?.notificationChannels?.includes('system')
                  ? interfaceCopy('当前暂不支持系统通知。')
                  : interfaceCopy('系统弹窗不显示任务正文。')
            }
          >
            <Switch
              aria-label={interfaceCopy('系统通知')}
              disabled={
                busy ||
                (!record.settings.notifications.channels.includes('system') &&
                  !query.data?.notificationChannels?.includes('system'))
              }
              checked={record.settings.notifications.channels.includes('system')}
              onChange={(enabled) =>
                update({
                  ...record.settings,
                  notifications: {
                    ...record.settings.notifications,
                    channels: enabled
                      ? ['in-app', 'system']
                      : record.settings.notifications.channels.filter(
                          (channel) => channel !== 'system'
                        )
                  }
                })
              }
            />
          </AppearanceRow>
          {cloudAccountId && (
            <CompanionBrowserPush
              key={cloudAccountId}
              accountId={cloudAccountId}
              enabled={!dirty && record.settings.notifications.channels.includes('system')}
            />
          )}
          <AppearanceRow
            title={interfaceCopy('暂停提醒')}
            description={interfaceCopy('此会话提醒暂停，任务继续运行。')}
          >
            <Switch
              aria-label={interfaceCopy('暂停提醒')}
              disabled={busy}
              checked={record.settings.notifications.paused ?? false}
              onChange={(paused) =>
                update({
                  ...record.settings,
                  notifications: { ...record.settings.notifications, paused }
                })
              }
            />
          </AppearanceRow>
          <AppearanceRow title={interfaceCopy('免打扰')}>
            <Switch
              aria-label={interfaceCopy('免打扰')}
              disabled={busy || !record.settings.notifications.channels.includes('in-app')}
              checked={!!record.settings.notifications.quietHours}
              onChange={(enabled) =>
                update({
                  ...record.settings,
                  notifications: {
                    ...record.settings.notifications,
                    quietHours: enabled
                      ? {
                          start: '22:00',
                          end: '07:00',
                          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
                        }
                      : null
                  }
                })
              }
            />
          </AppearanceRow>
          {record.settings.notifications.quietHours && (
            <AppearanceRow title={interfaceCopy('免打扰时段')}>
              <div className="companion-quiet-hours">
                <TextInput
                  type="time"
                  aria-label={interfaceCopy('免打扰开始')}
                  disabled={busy}
                  value={record.settings.notifications.quietHours.start}
                  onChange={(event) =>
                    update({
                      ...record.settings,
                      notifications: {
                        ...record.settings.notifications,
                        quietHours: {
                          ...record.settings.notifications.quietHours!,
                          start: event.target.value
                        }
                      }
                    })
                  }
                />
                <span>—</span>
                <TextInput
                  type="time"
                  aria-label={interfaceCopy('免打扰结束')}
                  disabled={busy}
                  value={record.settings.notifications.quietHours.end}
                  onChange={(event) =>
                    update({
                      ...record.settings,
                      notifications: {
                        ...record.settings.notifications,
                        quietHours: {
                          ...record.settings.notifications.quietHours!,
                          end: event.target.value
                        }
                      }
                    })
                  }
                />
                <span>{record.settings.notifications.quietHours.timeZone}</span>
              </div>
            </AppearanceRow>
          )}
          {tools.isError && (
            <LoadFailure title={interfaceCopy('工具列表读取失败，原委托已保留。')} onRetry={tools.refetch} />
          )}
          <AppearanceRow title={interfaceCopy('模型')}>
            <Select
              {...appearanceSelectProps}
              aria-label={interfaceCopy('此会话模型')}
              value={selected}
              options={options}
              loading={models.isLoading}
              disabled={busy}
              onChange={(value: string) =>
                update({
                  ...record.settings,
                  model: value ? { mode: 'fixed', modelId: value } : { mode: 'account-default' }
                })
              }
            />
          </AppearanceRow>
          {models.isError && (
            <StatusNotice as="p" tone="error" role="alert">
              {interfaceCopy('模型列表读取失败，原选择已保留。')}
            </StatusNotice>
          )}
          {error && <Alert type="error" title={error} />}
          {(dirty || busy || saved || error) && (
            <div className="companion-settings-actions">
              <StatusNotice
                as="span"
                tone={busy ? 'loading' : dirty ? 'info' : saved ? 'success' : 'info'}
                role="status"
              >
                {interfaceCopy(
                  busy
                    ? saving.current
                      ? '正在保存…'
                      : '正在读取…'
                    : dirty
                      ? '有未保存的修改'
                      : saved
                        ? '已保存'
                        : ''
                )}
              </StatusNotice>
              {dirty && (
                <>
                  <Button
                    type="primary"
                    loading={busy}
                    disabled={!dirty || busy}
                    onClick={() => void save()}
                  >
                    {interfaceCopy('保存')}
                  </Button>
                  <Button
                    type="text"
                    disabled={busy}
                    onClick={() => {
                      if (query.data) {
                        setRecord(query.data.record);
                        setBaseline(JSON.stringify(query.data.record.settings));
                        setError('');
                      }
                    }}
                  >
                    {interfaceCopy('取消')}
                  </Button>
                </>
              )}
              {error && (
                <Button variant="outlined" disabled={busy} onClick={() => void reload()}>
                  {interfaceCopy(dirty ? '放弃修改并重新读取' : '重新读取')}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

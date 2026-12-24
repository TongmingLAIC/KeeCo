import { requirementPresentation } from './requirementPresentation';
import type {
  AgentDirectory,
  ProjectDirectory,
  ListMemoryScopes
} from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  canScheduleOnce,
  type AutomationResourceChoice,
  type AutomationResourceRef
} from '@keeco/automation/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Alert,
  Button,
  ConfigProvider,
  DatePicker,
  Form,
  Input,
  Radio,
  Select,
  Switch,
  TimePicker
} from '@keeco/components/basic';
import { FormActions, FormHelpText } from '@keeco/components/basic/FormLayout';
import { PrimaryActionButton } from '@keeco/components/basic/Controls';
import { Globe2 } from 'lucide-react';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSurfaceSignal } from '@keeco/shared/pluginUI/index';
import { useSelfModels } from '@keeco/shared/hooks';
import {
  changeSourceLabel,
  defaultAutomationFrequency,
  normalizeClockTime,
  type AutomationFrequency,
  type AutomationSource,
  type AutomationTask,
  type AutomationTaskDraft,
  type FrequencyKind,
  type PermissionMode
} from './automationTaskModel';
import { defaultScheduleTimezone, timezoneOptions } from './automationTimezones';
import './AutomationPage.css';

const listProjects = optionalWorkspaceService<ProjectDirectory>('project.directory')?.listProjects;
const useAgentCatalog =
  optionalWorkspaceService<AgentDirectory>('agent.catalog')?.useAgentCatalog ?? (() => undefined);
const listMemoryScopes = optionalWorkspaceService<ListMemoryScopes>('memory.scopes');

dayjs.extend(utc);
dayjs.extend(timezone);

interface AutomationEditorPageProps {
  mode: 'create' | 'edit';
  task?: AutomationTask;
  initialValues?: Partial<AutomationTask>;
  resourceChoices?: AutomationResourceChoice[];
  resourceError?: boolean;
  reloadResources?: () => void;
  pending?: boolean;
  locked?: boolean;
  submitError?: string;
  onRetry?: () => void | Promise<void>;
  onCancel: () => void;
  onSave: (task: AutomationTaskDraft) => void | Promise<void>;
}

function modelLabel(model: { displayName?: string; modelId?: string; providerName?: string }) {
  return model.displayName || model.modelId || model.providerName || '未命名模型';
}

const weekdayLabels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
/** Monday-first display order for the weekday chips. */
const weekdayOrder = [1, 2, 3, 4, 5, 6, 0] as const;

export function AutomationEditorPage({
  mode,
  task: initialTask,
  initialValues = {},
  resourceChoices = [],
  resourceError,
  reloadResources,
  pending: externalPending = false,
  locked = false,
  submitError,
  onRetry,
  onCancel,
  onSave
}: AutomationEditorPageProps) {
  // Keep the reviewed definition paired with the form until it is reopened.
  const [task] = useState(initialTask);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const pending = externalPending || saving;
  const interfaceLanguage = useInterfaceLanguage();
  const { TextArea } = Input;
  const { user } = useAuth();
  const projects = useQuery({
    queryKey: ['automation-projects', authSubjectId(user), user?.tenantId],
    queryFn: listProjects,
    enabled: !!listProjects && !!user,
    retry: false
  });
  const [projectId, setProjectId] = useState(task?.projectId ?? initialValues.projectId);
  const agentsQuery = useAgentCatalog();
  const modelsQuery = useSelfModels();
  const source: AutomationSource = task?.source ?? initialValues.source ?? 'manual';
  const [name, setName] = useState(task?.name ?? initialValues.name ?? '');
  const [requirement] = useState(() =>
    requirementPresentation.draft(task?.prompt ?? initialValues.prompt ?? '')
  );
  const [prompt, setPrompt] = useState(requirement.text);
  const [agentId, setAgentId] = useState(task?.agentId ?? initialValues.agentId);
  const [resources, setResources] = useState<AutomationResourceRef[]>(
    task?.resources ?? initialValues.resources ?? []
  );
  const supportsResources = resourceChoices.length > 0 || resources.length > 0;
  const targetLabel = interfaceCopy(supportsResources ? '执行对象' : '执行智能体');
  const resourceOptions = [
    ...resourceChoices,
    ...resources
      .filter(
        (ref) =>
          !resourceChoices.some((row) => row.ref.id === ref.id && row.ref.provider === ref.provider)
      )
      .map((ref) => ({ ref, name: interfaceCopy('方案名称暂不可用') }))
  ].map(({ ref, name }) => ({
    value: ref.provider + '/' + ref.id,
    label: name,
    ref,
    disabled: resources.some(
      (selected) => selected.provider === ref.provider && selected.id !== ref.id
    )
  }));
  const [modelId, setModelId] = useState(task?.modelId ?? initialValues.modelId ?? 'auto');
  const [permission, setPermission] = useState<PermissionMode>(
    task?.permission ?? initialValues.permission ?? '请求批准'
  );
  const originalFrequency = task?.frequency ?? initialValues.frequency;
  const [frequency, setFrequency] = useState<AutomationFrequency>(() => {
    const initial = originalFrequency ?? defaultAutomationFrequency();
    return { ...initial, timezone: initial.timezone || (task ? 'UTC' : defaultScheduleTimezone()) };
  });
  const zone = frequency.timezone ?? defaultScheduleTimezone();
  const runAt = frequency.kind === 'once' ? frequency.runAt : undefined;
  const zones = useMemo(
    () => timezoneOptions(zone, interfaceLanguage, runAt ? new Date(runAt) : new Date()),
    [zone, interfaceLanguage, runAt]
  );
  const [notifyOnCompletion, setNotifyOnCompletion] = useState(
    task?.notifyOnCompletion ?? initialValues.notifyOnCompletion ?? true
  );
  const [enabled, setEnabled] = useState(task?.enabled ?? initialValues.enabled ?? true);
  const [error, setError] = useState('');
  const lastTimedFrequency = useRef<AutomationFrequency>(
    frequency.kind === 'change' ? defaultAutomationFrequency() : frequency
  );

  const lastChangeFrequency = useRef<AutomationFrequency | undefined>(
    frequency.kind === 'change' ? frequency : undefined
  );

  const agentOptions = (agentsQuery?.data ?? [])
    .filter((agent) => (agent.tenantStatus ?? agent.status) === 'enabled')
    .map((agent) => ({ value: agent.id, label: agent.name }));
  const modelOptions = [
    { value: 'auto', label: interfaceCopy(resources.length ? '默认模型' : '沿用智能体模型') },
    ...(modelsQuery.data ?? [])
      .filter((model) => model.modelId === modelId && modelId !== 'auto')
      .map((model) => ({
        value: model.modelId,
        label: modelLabel(model)
      }))
  ];

  const selectedAgentId =
    agentId ||
    (mode === 'create' && enabled && !supportsResources && agentOptions.length === 1
      ? agentOptions[0]!.value
      : undefined);

  function setFrequencyKind(kind: FrequencyKind) {
    setFrequency((current) => ({
      ...current,
      kind,
      ...(kind === 'weekly' && !current.weekdays ? { weekdays: [1] } : {}),
      runAt: kind === 'once' ? current.runAt : undefined
    }));
    setError('');
  }

  async function save(event?: React.FormEvent) {
    event?.preventDefault();
    if (pending || savingRef.current) return;
    if (locked && onRetry) {
      savingRef.current = true;
      setSaving(true);
      try {
        await onRetry();
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
      return;
    }
    if (!name.trim()) return setError('请输入自动化名称');
    if (!prompt.trim()) return setError('请输入任务内容');
    const savedPrompt = requirement.toPrompt(prompt);
    if (
      frequency.kind === 'once' &&
      !canScheduleOnce(
        frequency.runAt,
        Date.now(),
        task?.enabled && task.frequency.kind === 'once' ? task.nextDueAt : null
      )
    ) {
      return setError('单次执行时间必须晚于当前时间');
    }

    if (frequency.kind === 'change' && !frequency.resource)
      return setError(
        frequency.source === 'memory.document@1' ? '请选择要关注的记忆' : '来源不可用'
      );
    if (
      frequency.kind !== 'once' &&
      frequency.kind !== 'change' &&
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(frequency.time)
    ) {
      return setError('请选择执行时间');
    }
    if (frequency.kind === 'weekly' && !frequency.weekdays?.length)
      return setError('请选择执行星期');
    try {
      new Intl.DateTimeFormat('zh-CN', {
        timeZone: zone
      }).format();
    } catch {
      return setError('请选择有效时区');
    }
    if (enabled && !selectedAgentId?.trim() && !resources.length)
      return setError(supportsResources ? '请选择智能体或插件方案' : '启用前请选择执行智能体');
    savingRef.current = true;
    setSaving(true);
    try {
      await onSave({
        ...(task ? { id: task.id, definitionDigest: task.definitionDigest } : {}),
        patchFields: task
          ? Object.entries({
              projectId: projectId !== task.projectId,
              name: name.trim() !== task.name,
              prompt: savedPrompt !== task.prompt,
              agentId: (selectedAgentId ?? '') !== (task.agentId ?? ''),
              resources: JSON.stringify(resources) !== JSON.stringify(task.resources ?? []),
              modelId: modelId !== task.modelId,
              permission: permission !== task.permission,
              schedule: JSON.stringify(frequency) !== JSON.stringify(task.frequency),
              notifyOnCompletion: notifyOnCompletion !== task.notifyOnCompletion,
              enabled: enabled !== task.enabled
            })
              .filter(([, changed]) => changed)
              .map(([field]) => field)
          : undefined,

        name: name.trim(),
        prompt: savedPrompt,
        projectId,
        agentId: selectedAgentId,
        resources: resources.length ? resources : undefined,
        agentName: (agentsQuery?.data ?? []).find((agent) => agent.id === selectedAgentId)?.name,
        modelId,
        permission,
        frequency,
        notifyOnCompletion,
        enabled,
        source
      });
    } catch {
      setError('保存未完成，请重试。');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <form className="automation-editor-page" onSubmit={(event) => void save(event)} noValidate>
      {error || submitError ? (
        <StatusNotice as="div" tone="error" className="automation-form-error" role="alert">
          {interfaceCopy(error || submitError || '')}
        </StatusNotice>
      ) : null}

      <Form
        component="div"
        layout="vertical"
        className="automation-editor-form"
        disabled={pending || locked}
      >
        <div className="automation-editor-grid">
          <Form.Item label={interfaceCopy('任务名称')} htmlFor="automation-name" required>
            <Input
              id="automation-name"
              aria-label={interfaceCopy('任务名称')}
              value={name}
              maxLength={200}
              placeholder={interfaceCopy('例如：每日工作简报')}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
            />
          </Form.Item>

          <Form.Item label={interfaceCopy('所属项目')} htmlFor="automation-project">
            <Select
              id="automation-project"
              disabled={!listProjects}
              aria-label={interfaceCopy('所属项目')}
              value={projectId ?? ''}
              onChange={(value: string) => setProjectId(value || undefined)}
              loading={projects.isLoading}
              options={[
                { value: '', label: interfaceCopy('定时任务') },
                ...(projectId && !projects.data?.projects.some((p) => p.id === projectId)
                  ? [{ value: projectId, label: interfaceCopy('项目暂不可用'), disabled: true }]
                  : []),
                ...(projects.data?.projects
                  .filter((p) => p.lifecycle === 'active' || p.id === projectId)
                  .map((p) => ({
                    value: p.id,
                    label: p.name,
                    disabled: p.lifecycle !== 'active'
                  })) ?? [])
              ]}
            />
            {projects.isError && (
              <Button variant="outlined" onClick={() => void projects.refetch()}>
                {interfaceCopy('项目列表读取失败，重试')}
              </Button>
            )}
          </Form.Item>
        </div>
        <Form.Item label={interfaceCopy('任务内容')} htmlFor="automation-prompt" required>
          <TextArea
            id="automation-prompt"
            aria-label={interfaceCopy('任务内容')}
            value={prompt}
            onChange={(event) => {
              setPrompt(event.target.value);
              setError('');
            }}
            placeholder={interfaceCopy('描述每次触发后要完成的工作和交付结果')}
            autoSize={{ minRows: 4, maxRows: 12 }}
          />
        </Form.Item>

        <ConfigProvider
          theme={{
            components: {
              Select: {
                optionSelectedBg: 'var(--keeco-color-bg-fill)',
                optionSelectedColor: 'var(--keeco-color-text-heading)',
                controlItemBgActiveHover: 'var(--keeco-color-bg-fill)'
              }
            }
          }}
        >
          <section className="automation-schedule">
            <div className="automation-schedule-heading">
              <span id="automation-trigger-label" className="automation-form-label">
                {interfaceCopy('触发条件')}
              </span>
              <Radio.Group
                role="radiogroup"
                aria-labelledby="automation-trigger-label"
                disabled={pending || locked}
                value={frequency.kind === 'change' ? 'change' : 'time'}
                options={[
                  { value: 'time', label: interfaceCopy('按时间') },
                  {
                    value: 'change',
                    label: interfaceCopy(
                      originalFrequency?.kind === 'change' &&
                        originalFrequency.source !== 'memory.document@1'
                        ? '来源变化时'
                        : '记忆变化时'
                    )
                  }
                ]}
                onChange={(event) => {
                  if (event.target.value === 'time') {
                    lastChangeFrequency.current = frequency;
                    setFrequency({ ...lastTimedFrequency.current, timezone: zone });
                  } else {
                    lastTimedFrequency.current = frequency;
                    setFrequency({
                      ...(lastChangeFrequency.current ?? {
                        kind: 'change',
                        time: frequency.time,
                        source: 'memory.document@1'
                      }),
                      timezone: zone
                    });
                  }
                  setError('');
                }}
              />
            </div>
            <div className="automation-schedule-row" data-frequency={frequency.kind}>
              {frequency.kind !== 'change' && (
                <div className="automation-schedule-field">
                  <label htmlFor="automation-frequency">{interfaceCopy('重复频率')}</label>
                  <Select
                    id="automation-frequency"
                    aria-label={interfaceCopy('重复频率')}
                    value={frequency.kind}
                    onChange={setFrequencyKind}
                    options={(['daily', 'weekly', 'monthly', 'once'] as const).map((value, i) => ({
                      value,
                      label: interfaceCopy(['每天', '每周', '每月', '单次'][i]!)
                    }))}
                  />
                </div>
              )}
              <FrequencyEditor frequency={frequency} onFrequencyChange={setFrequency} />
              {frequency.kind !== 'change' && frequency.kind !== 'once' && (
                <div className="automation-schedule-field">
                  <label htmlFor="automation-time">{interfaceCopy('执行时间')}</label>
                  <TimePicker
                    id="automation-time"
                    aria-label={interfaceCopy('执行时间')}
                    format="HH:mm"
                    minuteStep={5}
                    value={timeValueOf(frequency)}
                    onChange={(value) =>
                      setFrequency({ ...frequency, time: value?.format('HH:mm') ?? '' })
                    }
                  />
                </div>
              )}
            </div>
            {frequency.kind !== 'change' ? (
              <div className="automation-timezone-row">
                <label htmlFor="automation-timezone">
                  <Globe2 size={15} aria-hidden />
                  {interfaceCopy('时区')}
                </label>
                <Select
                  id="automation-timezone"
                  className="automation-timezone"
                  aria-label={interfaceCopy('时区')}
                  variant="borderless"
                  showSearch={{ optionFilterProp: ['label', 'value', 'search'] }}
                  value={zone}
                  options={zones}
                  virtual={false}
                  optionRender={({ data }) => (
                    <span className="automation-zone-option">
                      <span>{data.name}</span>
                      <small>{data.offset}</small>
                    </span>
                  )}
                  onChange={(value) => setFrequency({ ...frequency, timezone: value })}
                />
              </div>
            ) : (
              <FormHelpText>
                {interfaceCopy(
                  '应用运行时检查变化；离线期间的多次修改合并处理。执行仍受所选权限限制。'
                )}
              </FormHelpText>
            )}
          </section>
        </ConfigProvider>
        {resourceError && (
          <Alert
            type="error"
            title={interfaceCopy('插件方案加载失败')}
            action={<Button onClick={reloadResources}>{interfaceCopy('重试')}</Button>}
          />
        )}
        {agentsQuery?.isError && (
          <Alert
            type="error"
            title={interfaceCopy('智能体列表加载失败')}
            action={
              <Button onClick={() => void agentsQuery?.refetch()}>{interfaceCopy('重试')}</Button>
            }
          />
        )}
        <div className="automation-editor-grid">
          <Form.Item
            label={targetLabel}
            required={enabled}
            extra={
              !supportsResources &&
              !agentsQuery?.isLoading &&
              !agentsQuery?.isError &&
              !agentOptions.length
                ? interfaceCopy('可以先保存为暂停任务，添加智能体后再启用。')
                : undefined
            }
          >
            {resources.length ? (
              <Select
                mode="multiple"
                aria-label={targetLabel}
                optionFilterProp="label"
                value={resources.map((ref) => ref.provider + '/' + ref.id)}
                options={resourceOptions}
                onChange={(values: string[]) => {
                  setResources(
                    values.map((value) => resourceOptions.find((row) => row.value === value)!.ref)
                  );
                  setError('');
                }}
              />
            ) : (
              <Select
                aria-label={targetLabel}
                allowClear
                showSearch
                optionFilterProp="label"
                value={selectedAgentId}
                loading={agentsQuery?.isLoading}
                placeholder={interfaceCopy(
                  supportsResources
                    ? '请选择智能体或插件方案'
                    : !agentsQuery?.isLoading && !agentOptions.length
                      ? '暂无可用智能体'
                      : '选择执行智能体'
                )}
                options={[...resourceOptions, ...agentOptions]}
                onChange={(value) => {
                  const resource = resourceOptions.find((row) => row.value === value);
                  setAgentId(resource ? undefined : value);
                  setResources(resource ? [resource.ref] : []);
                  setError('');
                }}
              />
            )}
          </Form.Item>
          <Form.Item label={interfaceCopy('访问权限')}>
            <Select
              aria-label={interfaceCopy('访问权限')}
              value={permission}
              options={[
                ...(task?.permission === '限定来源研究'
                  ? [{ value: '限定来源研究', label: interfaceCopy('仅已确认来源与站内报告') }]
                  : []),
                { value: '请求批准', label: interfaceCopy('执行前请求批准') },
                { value: '帮我批准', label: interfaceCopy('按默认规则批准') },
                { value: '完全访问', label: interfaceCopy('完全访问权限') }
              ]}
              onChange={setPermission}
            />
          </Form.Item>
        </div>
        <div className="automation-switch-setting">
          <label htmlFor="automation-notify">{interfaceCopy('完成后通知')}</label>
          <Switch
            id="automation-notify"
            aria-label={interfaceCopy('完成后通知')}
            checked={notifyOnCompletion}
            onChange={setNotifyOnCompletion}
          />
        </div>
        <Disclosure className="automation-advanced" open={!enabled || undefined}>
          <Disclosure.Summary>{interfaceCopy('更多设置')}</Disclosure.Summary>
          <div className="automation-switch-setting">
            <label htmlFor="automation-enabled">
              {interfaceCopy(mode === 'create' ? '创建后启用' : '启用')}
            </label>
            <Switch
              id="automation-enabled"
              checked={enabled}
              onChange={setEnabled}
              aria-label={interfaceCopy(mode === 'create' ? '创建后启用' : '启用')}
            />
          </div>
          <Form.Item label={interfaceCopy('模型')}>
            <Select
              aria-label={interfaceCopy('模型')}
              value={modelId}
              loading={modelsQuery.isLoading}
              options={modelOptions}
              onChange={setModelId}
            />
          </Form.Item>
        </Disclosure>
        <FormActions>
          <Button htmlType="button" disabled={pending} onClick={onCancel}>
            {interfaceCopy('取消')}
          </Button>
          <PrimaryActionButton htmlType="submit" loading={pending}>
            {interfaceCopy(mode === 'edit' ? '保存修改' : '创建任务')}
          </PrimaryActionButton>
        </FormActions>
      </Form>
    </form>
  );
}

function timeValueOf(frequency: AutomationFrequency) {
  const [hour, minute] = normalizeClockTime(frequency.time).split(':').map(Number);
  return frequency.time ? dayjs().hour(hour).minute(minute).second(0).millisecond(0) : undefined;
}

function FrequencyEditor({
  frequency,
  onFrequencyChange
}: {
  frequency: AutomationFrequency;
  onFrequencyChange: (frequency: AutomationFrequency) => void;
}) {
  const lifetime = useSurfaceSignal();
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const scopes = useQuery({
    queryKey: ['memory-scopes'],
    queryFn: listMemoryScopes
      ? ({ signal }) =>
          listMemoryScopes({ signal: lifetime ? AbortSignal.any([signal, lifetime]) : signal })
      : undefined,
    enabled:
      !!listMemoryScopes && frequency.kind === 'change' && frequency.source === 'memory.document@1'
  });
  if (frequency.kind === 'change' && frequency.source !== 'memory.document@1')
    return (
      <div className="automation-schedule-field">
        <label htmlFor="automation-source">{interfaceCopy('来源')}</label>
        <output id="automation-source">{changeSourceLabel(frequency.source)}</output>
      </div>
    );
  if (frequency.kind === 'change') {
    const options = (scopes.data ?? []).map(({ kind, id, label }) => ({
      value: JSON.stringify({ kind, id }),
      label
    }));
    return (
      <div className="automation-schedule-field">
        <label htmlFor="automation-memory">{interfaceCopy('关注的记忆')}</label>
        <Select
          id="automation-memory"
          aria-label={interfaceCopy('关注的记忆')}
          placeholder={interfaceCopy('选择记忆')}
          value={frequency.resource}
          loading={scopes.isLoading}
          options={options}
          labelRender={({ label }) =>
            label ?? interfaceCopy(scopes.isLoading ? '加载中' : '当前记忆范围不可用')
          }
          onChange={(resource: string) =>
            onFrequencyChange({ ...frequency, source: 'memory.document@1', resource })
          }
        />
        {scopes.isError && (
          <LoadFailure title={interfaceCopy('记忆范围读取失败')} onRetry={scopes.refetch} />
        )}
      </div>
    );
  }
  if (frequency.kind === 'once') {
    let zone = frequency.timezone || 'UTC';
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone }).format();
    } catch {
      zone = 'UTC';
    }
    return (
      <div className="automation-schedule-field">
        <label htmlFor="automation-run-at">{interfaceCopy('执行日期与时间')}</label>
        <DatePicker
          id="automation-run-at"
          aria-label={interfaceCopy('执行日期与时间')}
          showTime
          format="YYYY-MM-DD HH:mm"
          placeholder={interfaceCopy('选择执行日期与时间')}
          value={
            frequency.runAt
              ? dayjs(dayjs.utc(frequency.runAt).tz(zone).format('YYYY-MM-DDTHH:mm:ss'))
              : undefined
          }
          onChange={(value) =>
            onFrequencyChange({
              ...frequency,
              runAt: value
                ? dayjs.tz(value.format('YYYY-MM-DD HH:mm:ss'), zone).toISOString()
                : undefined,
              time: value?.format('HH:mm') ?? ''
            })
          }
        />
      </div>
    );
  }

  if (frequency.kind === 'monthly') {
    return (
      <div className="automation-schedule-field">
        <label htmlFor="automation-month-day">{interfaceCopy('每月执行日')}</label>
        <Select
          id="automation-month-day"
          aria-label={interfaceCopy('每月执行日')}
          value={frequency.dayOfMonth ?? 1}
          options={Array.from({ length: 31 }, (_, index) => ({
            value: index + 1,
            label: interfaceCopy('每月 {{v0}} 日', { v0: index + 1 })
          }))}
          onChange={(value) => onFrequencyChange({ ...frequency, dayOfMonth: value })}
        />
      </div>
    );
  }

  const weekdays = frequency.weekdays ?? (frequency.kind === 'daily' ? weekdayOrder.slice() : []);
  const isWorkweek = weekdays.length === 5 && weekdays.every((day) => day >= 1 && day <= 5);
  return (
    <div className="automation-schedule-field">
      <label htmlFor="automation-weekdays">{interfaceCopy('执行星期')}</label>
      {frequency.kind === 'daily' && (isWorkweek || weekdays.length === 7) ? (
        <Select
          id="automation-weekdays"
          aria-label={interfaceCopy('执行星期')}
          value={isWorkweek ? 'workweek' : 'daily'}
          options={[
            { value: 'workweek', label: interfaceCopy('工作日') },
            { value: 'daily', label: interfaceCopy('每天') },
            { value: 'custom', label: interfaceCopy('自定义') }
          ]}
          onChange={(value) =>
            onFrequencyChange({
              ...frequency,
              kind: value === 'custom' ? 'weekly' : 'daily',
              weekdays: value === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5]
            })
          }
        />
      ) : (
        <Select
          id="automation-weekdays"
          mode="multiple"
          aria-label={interfaceCopy('执行星期')}
          maxTagCount={1}
          value={weekdays}
          options={weekdayOrder.map((day) => ({
            value: day,
            label: interfaceCopy(weekdayLabels[day])
          }))}
          onChange={(days) => onFrequencyChange({ ...frequency, weekdays: days })}
        />
      )}
    </div>
  );
}

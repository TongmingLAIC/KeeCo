import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import {
  useAutomationResourceChoices,
  useAutomationRuns,
  useAutomationTask,
  useAutomationTasks,
  useCreateAutomationTask,
  useDeleteAutomationTask,
  useSetAutomationTaskEnabled,
  useUpdateAutomationTask
} from '@keeco/plugins/automation/client/hooks';
import { QueryState, Select } from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { PrimaryActionButton } from '@keeco/components/basic/Controls';
import { App, Button, Modal, Typography } from '@keeco/components/basic';
import { ArrowLeft, CalendarClock, SlidersHorizontal, TriangleAlert } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { automationApi, type AutomationTask as AutomationTaskWire } from './api';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { useAgentCatalog } from '@keeco/plugins/agents/client/hooks/catalog';

import { automationSections, type AutomationSection } from './sections';
import { AutomationEditorPage } from './AutomationEditorPage';
import { AutomationTaskDetail } from './AutomationTaskDetail';
import { AutomationRunDetail } from './AutomationResult';
import { RunList, TaskTable } from './AutomationDirectory';
import './AutomationPage.css';
import {
  fromAutomationRunWire,
  fromAutomationTaskWire,
  toAutomationTaskRequest,
  type AutomationRunRecord,
  type AutomationTaskDraft,
  type AutomationTask,
  type FrequencyKind
} from './automationTaskModel';
import { automationConversationPath, automationTaskFromTemplate } from './automationTemplates';

const { Text } = Typography;

function problemCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const value = error as { body?: { code?: unknown; error?: { code?: unknown } } };
  const code = value.body?.error?.code ?? value.body?.code;
  return typeof code === 'string' ? code : '';
}

function enablementErrorText(error: unknown): string {
  switch (problemCode(error)) {
    case 'automation_definition_conflict':
      return '任务内容已有更新，请刷新后重试';
    case 'automation_schedule_exhausted':
      return '该单次任务的执行时间已过，请编辑任务设置新的时间';
    case 'automation_enable_guard_required':
      return '页面数据已过期，请刷新后重试';
    default:
      return '操作未完成，请稍后重试';
  }
}

function writeErrorText(error: unknown): string {
  switch (problemCode(error)) {
    case 'automation_schedule_exhausted':
      return '执行时间已过，请设置新的时间';
    case 'automation_agent_unavailable':
      return '执行智能体不可用，请检查安装与授权';
    case 'automation_research_scope_changed':
      return '研究来源或工具范围已变化，请重新确认授权';
    case 'automation_definition_conflict':
    case 'automation_version_conflict':
      return '任务已被其他窗口修改，请重新打开后再保存';
    case 'automation_idempotency_conflict':
      return '同名请求已在处理中，请返回列表查看';
    case 'automation_schedule_invalid':
    case 'automation_task_invalid':
      return '任务设置不完整，请检查后重试';
    default:
      return '保存未完成，请稍后重试';
  }
}
type TaskFilter = 'all' | 'enabled' | 'paused';
type AutomationView = 'tasks' | 'runs';
type TriggerFilter = 'all' | FrequencyKind;

const triggerFilterOptions: { value: TriggerFilter; label: string }[] = [
  { value: 'all', label: '全部触发方式' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'once', label: '单次' },
  { value: 'change', label: '记忆变化时' }
];

export default function AutomationPage() {
  const tabsId = useId();
  const mobile = useMobileForm();
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // /automations/{taskId} 是任务详情页；?id= 仍打开编辑。
  const pathSegment = location.pathname.match(/^\/automations\/([^/]+)$/)?.[1];
  const pathTaskId =
    pathSegment && !['new', 'edit', 'create'].includes(pathSegment)
      ? decodeURIComponent(pathSegment)
      : undefined;
  const editorId = searchParams.get('id') ?? undefined;
  const automationId = pathTaskId ?? editorId;
  const detailView = Boolean(pathTaskId) && !editorId;
  const runId = searchParams.get('runId') ?? undefined;
  const fromNotifications = searchParams.get('returnTo') === '/notifications';
  const { message } = App.useApp();
  const editorMode = location.pathname.endsWith('/new') ? 'create' : editorId ? 'edit' : undefined;
  const tasksQuery = useAutomationTasks();
  const detailQuery = useAutomationTask(automationId);
  const agentsQuery = useAgentCatalog();
  const resourcesQuery = useAutomationResourceChoices(
    Boolean(
      editorMode || detailQuery.data?.resources || tasksQuery.data?.some((task) => task.resources)
    )
  );
  const agentNames = useMemo(
    () => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent.name])),
    [agentsQuery.data]
  );
  const tasks = useMemo(
    () =>
      (tasksQuery.data ?? []).map((wire) =>
        fromAutomationTaskWire(wire, agentNames.get(wire.agentId ?? ''), resourcesQuery.data)
      ),
    [tasksQuery.data, agentNames, resourcesQuery.data]
  );
  const view: AutomationView = searchParams.get('tab') === 'runs' ? 'runs' : 'tasks';
  const runsQuery = useAutomationRuns(
    pathTaskId ?? searchParams.get('taskId') ?? undefined,
    {
      enabled: !editorMode && Boolean(runId || detailView || view === 'runs')
    },
    runId
  );
  const runs = useMemo<AutomationRunRecord[]>(() => {
    const names = new Map(tasks.map((task) => [task.id, task.name]));
    return (runsQuery.data ?? []).map((run) =>
      fromAutomationRunWire(run, names.get(run.taskId) ?? interfaceCopy('自动化任务'))
    );
  }, [runsQuery.data, tasks]);
  const [saveError, setSaveError] = useState('');
  const [editorRevision, setEditorRevision] = useState(0);
  const [retryDraft, setRetryDraft] = useState<AutomationTaskDraft>();
  const [changingIds, setChangingIds] = useState<Set<string>>(() => new Set());
  const changingRef = useRef(new Set<string>());
  const submissionRef = useRef<{ body: string; key: string } | undefined>(undefined);
  const createTask = useCreateAutomationTask();
  const updateTask = useUpdateAutomationTask();
  const setTaskEnabled = useSetAutomationTaskEnabled();
  const deleteTask = useDeleteAutomationTask();
  const filter: TaskFilter =
    searchParams.get('filter') === 'enabled'
      ? 'enabled'
      : searchParams.get('filter') === 'paused'
        ? 'paused'
        : 'all';
  const triggerFilter: TriggerFilter = triggerFilterOptions.some(
    (option) => option.value === searchParams.get('trigger')
  )
    ? (searchParams.get('trigger') as TriggerFilter)
    : 'all';
  const searchValue = searchParams.get('q') ?? '';
  const setSearchValue = (q: string) =>
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (q) next.set('q', q);
        else next.delete('q');
        return next;
      },
      { replace: true }
    );
  const setTriggerFilter = (trigger: TriggerFilter) =>
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (trigger === 'all') next.delete('trigger');
        else next.set('trigger', trigger);
        return next;
      },
      { replace: true }
    );
  const taskPath = (path: string, id?: string) => {
    const next = new URLSearchParams(searchParams);
    next.delete('id');
    next.delete('template');
    next.delete('runId');
    if (id) next.set('id', id);
    return path + (next.size ? '?' + next.toString() : '');
  };
  const detailPath = (id: string) => taskPath('/automations/' + encodeURIComponent(id));
  const runPath = (id: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('runId', id);
    return location.pathname + '?' + next.toString();
  };
  const allRunsPath = (id: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'runs');
    next.set('taskId', id);
    return '/automations?' + next.toString();
  };
  const activeTask = detailQuery.data
    ? fromAutomationTaskWire(
        detailQuery.data,
        agentNames.get(detailQuery.data.agentId ?? ''),
        resourcesQuery.data
      )
    : automationId
      ? tasks.find((task) => task.id === automationId)
      : undefined;
  const normalizedSearch = searchValue.trim().toLocaleLowerCase();
  const visibleTasks = useMemo(
    () =>
      tasks
        .filter((task) => {
          const matchesFilter =
            filter === 'all' || (filter === 'enabled' ? task.enabled : !task.enabled);
          if (!matchesFilter) return false;
          if (triggerFilter !== 'all' && task.frequency.kind !== triggerFilter) return false;
          if (!normalizedSearch) return true;
          return [task.name, task.prompt, task.modelId]
            .filter(Boolean)
            .some((value) => value?.toLocaleLowerCase().includes(normalizedSearch));
        })
        .sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) ||
            left.name.localeCompare(right.name, interfaceLocale())
        ),
    [filter, normalizedSearch, tasks, triggerFilter]
  );

  function openSection(section: AutomationSection) {
    const next = new URLSearchParams(searchParams);
    next.delete('id');
    next.delete('tab');
    next.delete('filter');
    next.delete('taskId');
    next.delete('template');
    if (section === 'runs') next.set('tab', 'runs');
    else if (section !== 'all') next.set('filter', section);
    setSearchParams(next, { replace: true });
  }

  async function removeTaskDirect(task: AutomationTask) {
    try {
      await deleteTask.mutateAsync(
        task.definitionDigest
          ? { id: task.id, expectedDefinitionDigest: task.definitionDigest }
          : task.id
      );
      void message.success(interfaceCopy('自动化任务已删除'));
      navigate(taskPath('/automations'));
    } catch (error) {
      void message.error(interfaceCopy(enablementErrorText(error)));
    }
  }

  function toggleEnabled(task: AutomationTask, enabled: boolean) {
    if (changingRef.current.has(task.id)) return;
    if (enabled && !task.agentId?.trim() && !task.resources?.length) {
      void message.info(interfaceCopy('启用前请选择执行智能体'));
      navigate(taskPath('/automations/edit', task.id));
      return;
    }
    // The toggle echoes the row version and definition digest it
    // was rendered from, so a stale view can never flip an
    // edited definition.
    changingRef.current.add(task.id);
    setChangingIds(new Set(changingRef.current));
    void setTaskEnabled
      .mutateAsync({
        id: task.id,
        enabled,
        expectedVersion: task.version,
        expectedDefinitionDigest: task.definitionDigest
      })
      .catch((error: unknown) => {
        void message.error(interfaceCopy(enablementErrorText(error)));
        void tasksQuery.refetch();
        void detailQuery.refetch();
      })
      .finally(() => {
        changingRef.current.delete(task.id);
        setChangingIds(new Set(changingRef.current));
      });
  }

  async function saveNewTask(task: AutomationTaskDraft) {
    setSaveError('');
    const request = toAutomationTaskRequest(task);
    const body = JSON.stringify(request);
    if (submissionRef.current?.body !== body)
      submissionRef.current = { body, key: createClientIdempotencyKey('automation-create') };
    let created: AutomationTaskWire | undefined;
    try {
      created = await createTask.mutateAsync({
        ...request,
        idempotencyKey: submissionRef.current.key
      });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (!status || status >= 500) {
        try {
          const receipt = await automationApi.findByIdempotencyKey(submissionRef.current.key);
          if (!receipt.task) throw error;
          created = receipt.task;
          await tasksQuery.refetch();
        } catch {
          setRetryDraft(task);
          setSaveError('保存结果尚未确认，请重试查询或返回列表核对。');
          return;
        }
      } else {
        setRetryDraft(undefined);
        setSaveError(writeErrorText(error));
        return;
      }
    }
    submissionRef.current = undefined;
    setRetryDraft(undefined);
    navigate(created ? detailPath(created.id) : taskPath('/automations'));
  }

  const directory = !runId && !detailView && !editorMode;
  const showNotificationBack = fromNotifications && !runId && !editorMode;
  const backLabel = interfaceCopy(
    showNotificationBack ? '返回通知' : detailView && !runId ? '返回列表' : '返回'
  );
  const section = view === 'runs' ? 'runs' : filter;
  // An empty run history carries the create action itself, as the empty task list does.
  const runsEmpty = Boolean(runsQuery.data) && runs.length === 0;
  const title = interfaceCopy(
    runId
      ? '运行详情'
      : editorMode === 'create'
        ? '创建任务'
        : editorMode === 'edit'
          ? '编辑任务'
          : detailView
            ? '任务详情'
            : '自动化任务'
  );
  function openEditor(task: AutomationTask) {
    setSaveError('');
    navigate(taskPath('/automations/edit', task.id));
  }
  function leaveTaskView() {
    if (fromNotifications) navigate('/notifications', { replace: true });
    else navigate(taskPath('/automations'));
  }
  function back() {
    setSaveError('');
    setRetryDraft(undefined);
    if (runId) navigate(taskPath(location.pathname));
    else if (editorMode === 'edit' && activeTask) navigate(detailPath(activeTask.id));
    else leaveTaskView();
  }
  const panelId = tabsId + '-panel';
  const sectionTabs = (
    <ViewTabs
      id={tabsId}
      panelId={panelId}
      value={section}
      onChange={openSection}
      appearance="pills"
      label={interfaceCopy('自动化任务')}
      items={automationSections.map((item) => ({ key: item.value, label: item.label }))}
    />
  );

  function clearFilters() {
    const next = new URLSearchParams(searchParams);
    next.delete('q');
    next.delete('trigger');
    setSearchParams(next, { replace: true });
  }

  return (
    <main className="automation-page">
      <WindowToolbar as="header" className="automation-header">
        {(!directory || showNotificationBack) && (
          <Button
            disabled={createTask.isPending || updateTask.isPending}
            icon={<ArrowLeft size={17} />}
            aria-label={backLabel}
            onClick={back}
          >
            {showNotificationBack ? backLabel : undefined}
          </Button>
        )}
        <h1>{title}</h1>
        <div className="automation-header-actions">
          {directory && (view === 'runs' ? !runsEmpty : tasks.length > 0) && (
            <PrimaryActionButton onClick={() => navigate(taskPath('/automations/new'))}>
              {interfaceCopy('创建任务')}
            </PrimaryActionButton>
          )}
          {editorMode === 'create' && (
            <PrimaryActionButton
              disabled={Boolean(retryDraft) || createTask.isPending}
              onClick={() =>
                navigate(automationConversationPath(), {
                  state: { purpose: 'automation', sessionReturnTo: taskPath('/automations/new') }
                })
              }
            >
              {interfaceCopy('对话创建')}
            </PrimaryActionButton>
          )}
          {detailView && !runId && activeTask && (
            <PrimaryActionButton onClick={() => openEditor(activeTask)}>
              {interfaceCopy('编辑')}
            </PrimaryActionButton>
          )}
        </div>
      </WindowToolbar>
      <div
        className={
          detailView && !runId ? 'automation-shell automation-task-shell' : 'automation-shell'
        }
      >
        {directory && mobile && sectionTabs}
        {directory && (
          <ListToolbar
            className="automation-directory-bar"
            actions={
              view !== 'runs' && (tasksQuery.isLoading || tasks.length > 0) ? (
                <>
                  <UnifiedSearchInput
                    className="automation-search"
                    type="search"
                    aria-label={interfaceCopy('搜索任务')}
                    placeholder={interfaceCopy('搜索任务')}
                    value={searchValue}
                    onChange={(value) => setSearchValue(value)}
                    allowClear
                  />
                  <Select
                    aria-label={interfaceCopy('全部触发方式')}
                    prefix={<SlidersHorizontal size={15} aria-hidden />}
                    variant="borderless"
                    value={triggerFilter}
                    onChange={setTriggerFilter}
                    options={triggerFilterOptions.map((option) => ({
                      value: option.value,
                      label: interfaceCopy(option.label)
                    }))}
                  />
                </>
              ) : undefined
            }
          >
            {!mobile && sectionTabs}
          </ListToolbar>
        )}
        <section
          role={directory ? 'tabpanel' : undefined}
          aria-labelledby={directory ? tabsId + '-' + section + '-tab' : undefined}
          aria-label={directory ? undefined : interfaceCopy('{{v0}}内容', { v0: title })}
          id={directory ? panelId : undefined}
        >
          {runId ? (
            <QueryState
              isLoading={runsQuery.isLoading}
              error={runsQuery.error}
              data={runsQuery.data ? runs.find((run) => run.id === runId) : undefined}
              isEmpty={() => false}
              onRetry={() => runsQuery.refetch()}
              emptyDescription={interfaceCopy('找不到这条运行记录')}
              emptyActions={<Button onClick={back}>{interfaceCopy('返回')}</Button>}
            >
              {(run) => (
                <AutomationRunDetail
                  run={run}
                  agentName={agentNames.get(run.agentId ?? '')}
                  taskPath={detailPath(run.automationId)}
                />
              )}
            </QueryState>
          ) : detailView ? (
            activeTask ? (
              <AutomationTaskDetail
                task={activeTask}
                runs={runs}
                runsLoading={runsQuery.isLoading}
                runsError={runsQuery.error}
                runsRetry={() => runsQuery.refetch()}
                changing={changingIds.has(activeTask.id)}
                onEdit={openEditor}
                runPath={runPath}
                onToggleEnabled={(task, enabled) => toggleEnabled(task, enabled)}
                onRemove={(task) => removeTaskDirect(task)}
                allRunsPath={allRunsPath(activeTask.id)}
                onEnablementNotice={(text) => void message.info(text)}
              />
            ) : detailQuery.isLoading ? (
              <QueryState
                isLoading
                error={null}
                isEmpty={() => false}
                data={undefined}
                onRetry={() => detailQuery.refetch()}
              >
                {() => null}
              </QueryState>
            ) : detailQuery.error &&
              problemCode(detailQuery.error) !== 'automation_task_not_found' ? (
              <QueryState
                isLoading={false}
                error={detailQuery.error}
                isEmpty={() => false}
                data={undefined}
                onRetry={() => detailQuery.refetch()}
              >
                {() => null}
              </QueryState>
            ) : (
              <AppMissingTaskModal fromNotifications={fromNotifications} onClose={leaveTaskView} />
            )
          ) : editorMode === 'create' ? (
            <AutomationEditorPage
              resourceChoices={resourcesQuery.data}
              resourceError={resourcesQuery.isError}
              reloadResources={() => void resourcesQuery.refetch()}
              mode="create"
              submitError={saveError}
              locked={Boolean(retryDraft)}
              pending={createTask.isPending}
              initialValues={automationTaskFromTemplate(searchParams.get('template') ?? undefined)}
              onRetry={retryDraft ? () => saveNewTask(retryDraft) : undefined}
              onCancel={() => {
                setRetryDraft(undefined);
                setSaveError('');
                navigate(taskPath('/automations'));
              }}
              onSave={(task) => saveNewTask(retryDraft ?? task)}
            />
          ) : editorMode === 'edit' ? (
            activeTask ? (
              <AutomationEditorPage
                resourceChoices={resourcesQuery.data}
                resourceError={resourcesQuery.isError}
                reloadResources={() => void resourcesQuery.refetch()}
                key={`${activeTask.id}:${editorRevision}`}
                mode="edit"
                submitError={saveError}
                task={activeTask}
                onCancel={() => navigate(detailPath(activeTask.id))}
                onSave={async (task) => {
                  try {
                    setSaveError('');
                    await updateTask.mutateAsync({
                      id: activeTask.id,
                      body: toAutomationTaskRequest(task)
                    });
                  } catch (error) {
                    if (problemCode(error) === 'automation_definition_conflict') {
                      const refreshed = await detailQuery.refetch();
                      if (refreshed.isSuccess) {
                        setEditorRevision((revision) => revision + 1);
                        setSaveError('任务已被其他窗口修改，已载入最新设置，请核对后重新保存。');
                      } else setSaveError(writeErrorText(error));
                    } else {
                      setSaveError(writeErrorText(error));
                    }
                    return;
                  }
                  void message.success(interfaceCopy('自动化任务已更新'));
                  navigate(detailPath(activeTask.id));
                }}
              />
            ) : detailQuery.isLoading ? (
              <QueryState
                isLoading
                error={null}
                isEmpty={() => false}
                data={undefined}
                onRetry={() => detailQuery.refetch()}
              >
                {() => null}
              </QueryState>
            ) : detailQuery.error &&
              problemCode(detailQuery.error) !== 'automation_task_not_found' ? (
              <QueryState
                isLoading={false}
                error={detailQuery.error}
                isEmpty={() => false}
                data={undefined}
                onRetry={() => detailQuery.refetch()}
              >
                {() => null}
              </QueryState>
            ) : (
              <AppMissingTaskModal fromNotifications={fromNotifications} onClose={leaveTaskView} />
            )
          ) : view === 'runs' ? (
            <QueryState
              isLoading={runsQuery.isLoading}
              error={runsQuery.error}
              data={runsQuery.data ? runs : undefined}
              isEmpty={() => false}
              onRetry={() => runsQuery.refetch()}
            >
              {(data) => (
                <RunList
                  runs={data}
                  runPath={runPath}
                  onCreate={() => navigate(taskPath('/automations/new'))}
                />
              )}
            </QueryState>
          ) : (
            <QueryState
              isLoading={tasksQuery.isLoading}
              error={tasksQuery.error}
              errorMessage={
                <span className="automation-load-failure">
                  <TriangleAlert size={28} aria-hidden />
                  {interfaceCopy('任务列表读取失败')}
                </span>
              }
              data={tasksQuery.data ? visibleTasks : undefined}
              isEmpty={(data) => data.length === 0}
              onRetry={() => tasksQuery.refetch()}
              empty={
                <section
                  className={tasks.length ? 'automation-no-matches' : 'automation-empty-state'}
                  aria-label={interfaceCopy('自动化空状态')}
                >
                  <CalendarClock size={28} aria-hidden />
                  <h2>
                    {tasks.length
                      ? interfaceCopy('没有符合条件的任务')
                      : interfaceCopy('暂无自动化任务')}
                  </h2>
                  {!tasks.length ? (
                    <PrimaryActionButton onClick={() => navigate(taskPath('/automations/new'))}>
                      {interfaceCopy('创建任务')}
                    </PrimaryActionButton>
                  ) : searchValue || triggerFilter !== 'all' ? (
                    <Button variant="outlined" onClick={clearFilters}>
                      {interfaceCopy('清除筛选')}
                    </Button>
                  ) : (
                    <Button variant="outlined" onClick={() => openSection('all')}>
                      {interfaceCopy('全部任务')}
                    </Button>
                  )}
                </section>
              }
            >
              {(data) => <TaskTable tasks={data} detailPath={detailPath} />}
            </QueryState>
          )}
        </section>
      </div>
    </main>
  );
}

function AppMissingTaskModal({
  fromNotifications,
  onClose
}: {
  fromNotifications: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  return (
    <Modal
      open
      title={interfaceCopy('找不到这个自动化任务')}
      okText={interfaceCopy(fromNotifications ? '返回通知' : '返回列表')}
      cancelButtonProps={{ style: { display: 'none' } }}
      onOk={onClose}
      onCancel={onClose}
    >
      <Text type="secondary">
        {interfaceCopy(
          fromNotifications ? '任务可能已被删除。' : '任务可能已被删除，请返回列表后重试。'
        )}
      </Text>
    </Modal>
  );
}

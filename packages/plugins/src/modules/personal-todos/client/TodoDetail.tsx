import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { formatDateTime } from '@keeco/shared/dateTime';
import { Link } from 'react-router-dom';
import { TodoSharingDialog } from './TodoSharing';
import { useTodoApi, type TodoItemFailure } from './TodoApi';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Checkbox, Drawer, Dropdown, Input, Modal, Tabs } from '@keeco/components/basic';
import { type PersonalTodo, type ProjectCatalogView, type TodoDetails } from '@keeco/contracts';
import { apiGet, createClientIdempotencyKey } from '@keeco/shared/api';
import { detailsOf, dueLabel, todoPriorities, todoRepeatLabel, todoStates } from './model';
import { TodoAgendaOverlap } from './TodoAgendaOverlap';
import { TodoLinkList } from './TodoLinks';
export function TodoDetail({
  identity,
  todo,
  onClose,
  onEdit,
  onFailure,
  onSaved,
  onRemoved
}: {
  identity: string;
  todo: PersonalTodo;
  onClose: () => void;
  onEdit: () => void;
  onFailure: TodoItemFailure;
  onSaved: (todo: PersonalTodo) => void;
  onRemoved: () => void;
}) {
  const mobile = useMobileForm();
  const { command: apiCommand, remote } = useTodoApi();
  const [sharingOpen, setSharingOpen] = useState(false);
  const canEdit = todo.sharing?.canEdit !== false,
    canDelete = todo.sharing?.canDelete !== false;
  const d = detailsOf(todo),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [confirm, setConfirm] = useState<'delete' | 'cancel' | null>(null),
    [tab, setTab] = useState('details'),
    [comment, setComment] = useState('');
  const [submission, setSubmission] = useState<{ text: string; commandKey: string }>();
  async function update(details: TodoDetails, commentInput?: { text: string; commandKey: string }) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { todo: saved } = await apiCommand<{ todo: PersonalTodo }>(
        '/api/v1/personal-todos/' + todo.id,
        {
          title: todo.title,
          completed: details.status === 'completed',
          details,
          expectedRevision: todo.revision,
          ...(commentInput ? { comment: commentInput } : {})
        }
      );
      onSaved(saved);
      setConfirm(null);
      if (commentInput) {
        setSubmission(undefined);
        setComment('');
      }
    } catch (e) {
      await onFailure(todo.id, e);
      setError(e instanceof Error ? e.message : '保存失败。');
    } finally {
      setBusy(false);
    }
  }
  const projects = useQuery({
    queryKey: ['todo-projects', identity],
    queryFn: () => apiGet<ProjectCatalogView>('/api/v1/projects'),
    enabled: Boolean(d.projectId) && !remote,
    retry: false
  });
  const projectName =
    projects.data?.projects?.find((project) => project.id === d.projectId)?.name ?? '';
  const participants = [
    ...(todo.sharing?.members
      .filter((member) => member.role === 'participant')
      .map((member) => member.name) ?? []),
    ...d.people.map((person) => person.name)
  ];
  const fields: [string, string, boolean?][] = [
    [
      '开始时间',
      !d.start
        ? '未设置'
        : d.start.kind === 'date'
          ? d.start.value
          : formatDateTime(d.start.value, d.timeZone),
      !!d.start
    ],
    ['截止时间', [dueLabel(todo) || '未设置', d.due ? d.timeZone : ''].filter(Boolean).join(' · ')],
    [
      '负责人',
      todo.sharing?.members.find((m) => m.role === 'assignee')?.name ??
        todo.sharing?.ownerName ??
        '我'
    ],
    ['参与人', [...new Set(participants)].join('、') || '无', participants.length > 0],
    [
      '提醒 / 重复',
      (d.reminders.map((m) => (m ? `提前 ${m} 分钟` : '到期时')).join('、') || '无提醒') +
        ' · ' +
        (todoRepeatLabel(d) || '不重复'),
      !!(d.reminders.length || d.recurrence)
    ],
    // The repeat rule says it recurs; the series index says which occurrence this
    // is, so a person can see how far the recurrence has actually run.
    ...(todo.series && todo.series.index > 0
      ? ([['重复进度', `第 ${todo.series.index + 1} 次`, true]] as [string, string, boolean][])
      : []),
    [
      '项目 / 标签',
      [projectName, d.list, ...d.tags].filter(Boolean).join(' · ') || '无',
      !!(projectName || d.list || d.tags.length)
    ]
  ];
  const manage = (
    <Dropdown
      autoFocus
      trigger={['click']}
      menu={{
        items: [
          { key: 'cancel', label: '取消待办', disabled: !canEdit || d.status === 'cancelled' },
          ...(todo.sharing?.canShare
            ? [{ key: 'share', label: '指派与共享', disabled: busy }]
            : []),
          { key: 'delete', label: '删除待办', danger: true, disabled: !canDelete }
        ],
        onClick: ({ key }) => {
          if (key === 'share') setSharingOpen(true);
          else setConfirm(key as 'cancel' | 'delete');
        }
      }}
      disabled={busy || (!canEdit && !canDelete && !todo.sharing?.canShare)}
    >
      <Button type={mobile ? 'link' : 'default'} inline={mobile}>
        {interfaceCopy(mobile ? '管理待办' : '更多')}
      </Button>
    </Dropdown>
  );
  const edit = (
    <Button
      type={mobile ? 'link' : 'default'}
      inline={mobile}
      disabled={busy || !canEdit}
      onClick={onEdit}
    >
      {interfaceCopy(mobile ? '编辑待办' : '编辑')}
    </Button>
  );
  const actions = (
    <div className="keeco-todo-actions keeco-todo-detail-actions">
      {!mobile && (
        <>
          {manage}
          {edit}
        </>
      )}
      <Button
        type="primary"
        mobileAction={mobile ? 'primary' : undefined}
        block={mobile}
        disabled={!canEdit}
        loading={busy}
        onClick={() => void update({ ...d, status: todo.completed ? 'pending' : 'completed' })}
      >
        {todo.completed ? '重新打开' : '标记完成'}
      </Button>
    </div>
  );
  return (
    <>
      <Drawer
        open
        title={mobile ? undefined : interfaceCopy('待办详情')}
        aria-label={mobile ? interfaceCopy('待办详情') : undefined}
        overlaySize="form"
        closable={!mobile}
        headerHidden={mobile}
        bodyLayout={mobile ? 'canvas' : 'scroll'}
        onClose={() => !busy && onClose()}
      >
        <div
          className="keeco-todo-detail"
          data-mobile={mobile || undefined}
          data-android={(mobile && androidPresentation()) || undefined}
        >
          {mobile && (
            <MobileTopBar
              title={interfaceCopy('待办详情')}
              back={{ onBack: () => !busy && onClose() }}
            />
          )}
          <h2>
            {mobile && <SpectrumIcon name="task" size={44} />}
            {todo.title}
          </h2>
          <div className="keeco-todo-detail-head">
            {(!mobile || d.status !== 'pending' || d.priority !== 'none') && (
              <div className="keeco-todo-status">
                <span className="keeco-todo-badge">{todoStates[d.status]}</span>
                {d.priority !== 'none' && (
                  <span
                    className={
                      d.priority === 'high'
                        ? 'keeco-todo-badge keeco-todo-error'
                        : 'keeco-todo-badge'
                    }
                  >
                    {todoPriorities[d.priority]}优先级
                  </span>
                )}
              </div>
            )}
            {actions}
          </div>
          <div className="keeco-todo-detail-scroll">
            <Tabs
              activeKey={tab}
              onChange={setTab}
              items={[
                { key: 'details', label: '详情' },
                { key: 'activity', label: '活动与评论' }
              ]}
            />
            {tab === 'details' ? (
              <>
                <dl className="keeco-todo-properties">
                  {fields
                    .filter(([, , hasValue]) => !mobile || hasValue !== false)
                    .map(([label, value]) => (
                      <div key={label}>
                        <dt>{interfaceCopy(label)}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  {mobile && (
                    <>
                      <div>
                        <dt>{interfaceCopy('编辑')}</dt>
                        <dd>{edit}</dd>
                      </div>
                      <div>
                        <dt>{interfaceCopy('更多')}</dt>
                        <dd>{manage}</dd>
                      </div>
                    </>
                  )}
                </dl>
                {(!mobile || d.description) && (
                  <section className="keeco-todo-section">
                    <h3>描述</h3>
                    <p className="keeco-todo-description">{d.description || '暂无描述'}</p>
                  </section>
                )}
                {(!mobile || d.subtasks.length > 0) && (
                  <section className="keeco-todo-section">
                    <header>
                      <h3>子待办</h3>
                      <Button variant="outlined" disabled={!canEdit} onClick={onEdit}>
                        ＋ 添加
                      </Button>
                      <span className="keeco-todo-meta">
                        {d.subtasks.filter((s) => s.completed).length} / {d.subtasks.length}
                      </span>
                    </header>
                    {d.subtasks.map((s, i) => (
                      <div className="keeco-todo-subtask" key={s.id ?? i}>
                        <Checkbox
                          disabled={busy || !canEdit}
                          checked={s.completed}
                          onChange={(e) =>
                            void update({
                              ...d,
                              subtasks: d.subtasks.map((sub, n) =>
                                n === i ? { ...sub, completed: e.target.checked } : sub
                              )
                            })
                          }
                        >
                          {s.title}
                        </Checkbox>
                      </div>
                    ))}
                  </section>
                )}
                <section className="keeco-todo-section">
                  <header>
                    <h3>关联内容</h3>
                    <Button variant="outlined" disabled={!canEdit} onClick={onEdit}>
                      ＋ 添加
                    </Button>
                  </header>
                  <TodoLinkList links={d.links} />
                  {!remote &&
                    !todo.completed &&
                    d.status !== 'cancelled' &&
                    d.links.some((link) => link.kind === 'calendar') && (
                      <TodoAgendaOverlap
                        key={todo.id}
                        identity={identity}
                        eventIds={d.links
                          .filter((link) => link.kind === 'calendar')
                          .map((link) => link.target)}
                      />
                    )}
                </section>
              </>
            ) : (
              <section className="keeco-todo-section">
                <ol className="keeco-todo-activity">
                  {(todo.activity ?? []).map((e) => (
                    <li key={e.id}>
                      <div>
                        {
                          {
                            created: '创建了待办',
                            updated: '更新了待办',
                            completed: '完成了待办',
                            reopened: '重新打开了待办',
                            cancelled: '取消了待办',
                            comment: '评论',
                            shared: '更新了共享'
                          }[e.kind]
                        }
                        <span>{e.actorName}</span>
                        <time>{formatDateTime(e.at)}</time>
                      </div>
                      {e.text && <p>{e.text}</p>}
                    </li>
                  ))}
                </ol>
                <label>
                  评论
                  <Input.TextArea
                    aria-label="评论"
                    rows={3}
                    value={comment}
                    disabled={busy || !!submission}
                    maxLength={5000}
                    onChange={(e) => setComment(e.target.value)}
                  />
                </label>
                <Button
                  type="primary"
                  disabled={!comment.trim() || busy}
                  onClick={() => {
                    const body = submission ?? {
                      text: comment.trim(),
                      commandKey: createClientIdempotencyKey('todo-comment')
                    };
                    setSubmission(body);
                    void update(d, body);
                  }}
                >
                  {submission ? '重试评论' : '发表评论'}
                </Button>
              </section>
            )}
            {error && (
              <StatusNotice as="p" tone="error" role="alert" className="keeco-todo-error">
                {error}
              </StatusNotice>
            )}
            <footer className="keeco-todo-meta">
              {todo.sharing?.members.length ? (
                '已共享'
              ) : todo.meetingAction ? (
                // The footer names the meeting source; link to it so the person
                // can open where the action came from instead of hunting for it.
                <Link to={`/session/${encodeURIComponent(todo.meetingAction.sessionId)}`}>
                  来自会议
                </Link>
              ) : (
                '仅自己可见'
              )}
              <span>
                {interfaceCopy('创建于 ')}
                <time dateTime={todo.createdAt}>{formatDateTime(todo.createdAt)}</time>
                {todo.updatedAt !== todo.createdAt && (
                  <>
                    {' · '}
                    <time dateTime={todo.updatedAt}>{formatDateTime(todo.updatedAt)}</time>
                    {interfaceCopy(' 更新')}
                  </>
                )}
              </span>
            </footer>
          </div>
        </div>
      </Drawer>
      {sharingOpen && (
        <TodoSharingDialog
          todo={todo}
          onClose={() => setSharingOpen(false)}
          onSaved={onSaved}
          onFailure={onFailure}
        />
      )}
      <Modal
        open={confirm !== null}
        title={confirm === 'delete' ? '删除待办？' : '取消待办？'}
        okText={confirm === 'delete' ? '删除待办' : '取消待办'}
        okButtonProps={{ danger: confirm === 'delete' }}
        confirmLoading={busy}
        onCancel={() => !busy && setConfirm(null)}
        onOk={async () => {
          if (confirm === 'cancel') {
            await update({ ...d, status: 'cancelled' });
            return;
          }
          if (busy) return;
          setBusy(true);
          try {
            await apiCommand('/api/v1/personal-todos/' + todo.id + '/delete', {
              expectedRevision: todo.revision
            });
            onRemoved();
          } catch (e) {
            await onFailure(todo.id, e);
            setError(e instanceof Error ? e.message : '删除失败。');
          } finally {
            setBusy(false);
          }
        }}
      >
        <p>
          <strong>{todo.title}</strong>
        </p>
        关联日程和资料会保留。
        {confirm === 'delete' ? '删除后无法从待办列表恢复。' : '可以重新编辑状态继续处理。'}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </>
  );
}

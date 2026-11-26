import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Bot, ChevronRight } from 'lucide-react';
import { lazy, Suspense, useId, useMemo, useState } from 'react';
import type { AuthUser } from '@keeco/shared/auth/AuthContext';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { InlineTabs } from '@keeco/components/basic/InlineTabs';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { decodeCallValue, record } from './callPresentation';
import { discussionAuthor } from './discussionAuthor';
import { type SessionAgentMember } from './memberConversation';
import type { SessionViewState } from './sessionReducer';
import type { SessionItemView } from './types';
import { collaborationActivities, taskStatus, type CollaborationTask } from './collaborationTasks';

const labels: Record<string, string> = {
  pending: '等待调度',
  dispatched: '已派发',
  waiting_question: '等待答复',
  awaiting_resolution: '等待处理',
  settled: '已完成',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已停止',
  cancelled: '已停止',
  running: '进行中',
  invalid: '结果校验未通过'
};

export const memberStatusLabel = (status: string) => interfaceCopy(labels[status] ?? '状态未知');

/** States after which a member's assignment receives no further update. */
const ended = new Set(['settled', 'failed', 'canceled', 'cancelled', 'invalid']);

export interface MemberActivityRow {
  key: string;
  name: string;
  source: string;
  task: string;
  status: string;
  /** When the latest assignment was created and, once it is over, last updated. */
  startedAt?: number;
  endedAt?: number;
}

const timeOf = (value: unknown): number | undefined => {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? ms : undefined;
};

export function memberActivityRows(
  members: readonly SessionAgentMember[],
  state: SessionViewState,
  viewer?: AuthUser | null
): MemberActivityRow[] {
  if (!members.length) return [];
  const names = new Map(
    members.map((member, index) => [
      member,
      member.name === interfaceCopy('协作成员')
        ? interfaceCopy('协作成员 {{v0}}', { v0: index + 1 })
        : member.name
    ])
  );
  const actorName = (id: string) => {
    if (viewer && [viewer.id, viewer.ownerId, viewer.accountId].includes(id))
      return interfaceCopy('你');
    for (const item of Object.values(state.items)) {
      const signature = discussionAuthor(item);
      if (signature?.id === id && signature.name) return signature.name;
      const profile = record(record(item.payload)?.agentProfile);
      if (profile?.agentId === id && typeof profile.name === 'string') return profile.name;
    }
    return id;
  };
  const origin = (member: SessionAgentMember) => {
    const p = record(member.item.payload);
    const source = record(p?.participation);
    if (source?.kind === 'self') return interfaceCopy('主动加入');
    if (source?.kind === 'assigned' && typeof source.actorId === 'string')
      return interfaceCopy('由{{v0}}分配', { v0: actorName(source.actorId) });
    // Previous native hosts embedded the actual issuing Run in the idempotency key.
    const oldTool =
      !source &&
      member.parentRunId &&
      typeof p?.delegationId === 'string' &&
      p.delegationId.startsWith('delegation:' + member.parentRunId + ':');
    if ((source?.kind === 'delegated' && source.runId === member.parentRunId) || oldTool) {
      const parent = members.find((m) => m.runId && m.runId === member.parentRunId);
      const depth = source?.depth ?? record(decodeCallValue(p?.detail))?.depth;
      const name = parent ? names.get(parent) : depth === 1 ? 'KeeCo' : undefined;
      if (name) return interfaceCopy('由{{v0}}委派', { v0: name });
    }
    return interfaceCopy('来源未记录');
  };
  const rows = new Map<string, MemberActivityRow>();
  for (const member of members) {
    const key = member.participantKey ?? member.item.itemId;
    const facts = record(member.item.payload);
    rows.set(key, {
      key,
      name: names.get(member)!,
      task: member.task,
      status: member.state,
      source: rows.get(key)?.source ?? origin(member),
      ...(timeOf(facts?.createdAt) ? { startedAt: timeOf(facts?.createdAt) } : {}),
      // The last update is the end only once nothing more will arrive for the assignment.
      ...(ended.has(member.state) && timeOf(facts?.updatedAt)
        ? { endedAt: timeOf(facts?.updatedAt) }
        : {})
    });
  }
  return [...rows.values()];
}

type OpenMember = (key: string, name: string) => void;

export function MemberJoinCard({ row, onOpen }: { row: MemberActivityRow; onOpen: OpenMember }) {
  const description = useId();
  const status = memberStatusLabel(row.status);
  const activity =
    row.source === interfaceCopy('主动加入')
      ? row.source
      : [interfaceCopy('加入协作'), row.source].join(' · ');
  return (
    <ConversationContentButton
      kind="file"
      className="sess-file-card sess-member-join"
      title={status}
      aria-describedby={description}
      aria-label={interfaceCopy('查看{{v0}}的会话', { v0: row.name })}
      onClick={() => onOpen(row.key, row.name)}
    >
      <span className="sess-file-line">
        <span className="sess-artifact-glyph">
          <Bot size={16} aria-hidden />
        </span>
        <span className="sess-file-text">
          <span className="sess-member-join-heading">
            <span className="sess-file-name">{row.name}</span>
            <span className="sess-member-status" data-status={row.status} aria-hidden />
          </span>
          <span className="sess-file-meta" id={description}>
            {activity}
            <span className="sess-sr-only"> · {status}</span>
          </span>
        </span>
        <ChevronRight size={15} className="sess-file-chevron" aria-hidden />
      </span>
    </ConversationContentButton>
  );
}

const copy = interfaceCopy;

const TaskDependencyGraph = lazy(() => import('./TaskDependencyGraph'));

function TaskDetails({
  task,
  byId
}: {
  task: CollaborationTask;
  byId: Map<string, CollaborationTask>;
}) {
  return (
    <div className="sess-task-info">
      {task.failure && (
        <StatusNotice as="p" tone="error" role="status">
          {task.failure}
        </StatusNotice>
      )}
      {task.waits.length > 0 && (
        <p>
          {copy('依赖任务：')}
          {task.waits.map((id) => byId.get(id)?.title ?? copy('未载入的任务')).join('；')}
        </p>
      )}
      {task.runId || task.parentRunId ? (
        <Disclosure>
          <Disclosure.Summary>{copy('执行记录')}</Disclosure.Summary>
          {task.runId && (
            <p className="sess-muted">
              {copy('执行记录：')}
              {task.runId}
            </p>
          )}
          {task.parentRunId && (
            <p className="sess-muted">
              {copy('来源运行：')}
              {task.parentRunId}
            </p>
          )}
        </Disclosure>
      ) : (
        <p className="sess-muted">{copy('尚无执行记录')}</p>
      )}
    </div>
  );
}

/** Only authorized delegation updates supply task states and prerequisite edges. */
export function CollaborationTasks({
  items,
  hasOlder = false
}: {
  items: readonly SessionItemView[];
  hasOlder?: boolean;
}) {
  const language = useInterfaceLanguage();
  const rows = useMemo(() => collaborationActivities(items, language), [items, language]);
  const visible = useMemo(() => rows.slice(-100), [rows]);
  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const [view, setView] = useState('list');
  const [selected, select] = useState<string>();
  if (!rows.length) return null;
  const current = visible.find((row) => row.id === selected);
  const done = rows.filter(
    (r) => ['settled', 'succeeded'].includes(r.state) && r.resultValid !== false
  ).length;
  const attention = rows.filter(
    (r) =>
      ['failed', 'awaiting_resolution', 'waiting_question'].includes(r.state) ||
      r.resultValid === false
  ).length;
  const shownIds = new Set(visible.map((task) => task.id));
  const partial = visible.some((task) => task.waits.some((id) => !shownIds.has(id)));
  return (
    <Disclosure className="sess-activity" aria-label={copy('协作活动')}>
      <Disclosure.Summary>
        {copy('协作活动 · 已载入 ')}
        {rows.length}
        {copy(' 项 · 完成 ')}
        {done}
        {copy(' 项')}
        {attention ? copy(' · 待关注 {{v0}} 项', { v0: attention }) : ''}
      </Disclosure.Summary>
      {hasOlder && (
        <p className="sess-muted">{copy('仅统计已载入的记录，较早活动可通过加载历史查看。')}</p>
      )}
      <InlineTabs
        size="small"
        className="sess-collaboration-tabs"
        activeKey={view}
        onChange={setView}
        items={[
          {
            key: 'list',
            label: copy('任务列表'),
            children: (
              <ol className="sess-collaboration-tasks">
                {visible.map((task) => (
                  <li key={task.id}>
                    <Disclosure>
                      <Disclosure.Summary>
                        {task.title} · {taskStatus(task)}
                      </Disclosure.Summary>
                      <TaskDetails task={task} byId={byId} />
                    </Disclosure>
                  </li>
                ))}
              </ol>
            )
          },
          {
            key: 'graph',
            label: copy('依赖图'),
            children: view === 'graph' && (
              <>
                <Suspense
                  fallback={
                    <StatusNotice as="p" tone="loading" role="status">
                      {copy('正在加载…')}
                    </StatusNotice>
                  }
                >
                  <TaskDependencyGraph tasks={visible} current={current?.id} select={select} />
                </Suspense>
                {partial && <p className="sess-muted">{copy('部分依赖任务不在当前视图中。')}</p>}
                {current && (
                  <section className="sess-graph-details" aria-label={copy('任务详情')}>
                    <strong>
                      {current.title} · {taskStatus(current)}
                    </strong>
                    <TaskDetails task={current} byId={byId} />
                  </section>
                )}
              </>
            )
          }
        ]}
      />
      {rows.length > 100 && (
        <p className="sess-muted">{copy('此处展示最近 100 项，完整记录保留在下方执行过程。')}</p>
      )}
    </Disclosure>
  );
}

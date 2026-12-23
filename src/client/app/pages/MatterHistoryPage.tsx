import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Button, ContentState, Tag } from '@keeco/components/basic';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useAuth } from '@keeco/shared/auth';
import type { MatterMemberView, MatterPriority, MatterState } from '@keeco/shared/api';
import { MatterFactDetails, MatterFactStatus } from './matterFactPresentation';
import {
  useMatter,
  useMatterEvents,
  useMatterFacts,
  useMatterMemory,
  useMatterMembers
} from '@keeco/plugins/work-management/client/hooks';
import '@keeco/plugins/work-management/client/MattersPage.css';
import './MatterHistoryPage.css';

/** Old links retain authorized history without reviving the retired workflow. */
export default function MatterHistoryPage() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [search] = useSearchParams();
  const id = search.get('matterId')?.trim();
  const location = useLocation();
  const from = (location.state as { from?: unknown } | null)?.from;
  const back =
    typeof from === 'string' && (from === '/matters' || from.startsWith('/matters?'))
      ? from
      : '/matters';
  return <MatterHistory key={id} id={id} back={back} />;
}
function MatterHistory({ id, back }: { id: string | undefined; back: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { status } = useAuth();
  const [pages, setPages] = useState([0]);
  const options = { enabled: status === 'authenticated', retry: false };
  const record = useMatter(id, options);
  const memory = useMatterMemory(id, options);
  const facts = useMatterFacts(id, undefined, options);
  const events = useMatterEvents(id, pages[pages.length - 1], options);
  const members = useMatterMembers(id, options);
  if (!id)
    return (
      <ContentState
        layout="fill"
        title={interfaceCopy('无法打开事项')}
        description={interfaceCopy('历史记录链接不完整。')}
        actions={
          <>
            <Link to="/">{interfaceCopy('返回会话')}</Link>
            <Link to={back}>{interfaceCopy('返回历史事项')}</Link>
          </>
        }
      />
    );
  if (status !== 'authenticated')
    return <GuestAccessEmpty description={interfaceCopy('请登录后查看历史事项。')} />;
  if (record.isLoading)
    return <ContentState layout="fill" busy title={interfaceCopy('正在读取历史记录…')} />;
  if (record.error || !record.data)
    return (
      <ContentState
        layout="fill"
        tone="error"
        title={interfaceCopy('历史记录不可读取，或你已没有访问权限。')}
        actions={
          <>
            <Button type="primary" onClick={() => void record.refetch()}>
              {interfaceCopy('重试')}
            </Button>
            <Link to={back}>{interfaceCopy('返回历史事项')}</Link>
          </>
        }
      />
    );
  const names = new Map(
    record.data.aggregates?.members.map((member) => [member.id, member.displayName])
  );
  const workspace = record.data.workspace;
  const stageLabel = workspace?.stages.find((stage) => stage.key === workspace.stageKey)?.label;
  const eventPage = events.data?.data ?? [];
  // A superseded fact points at nothing itself; the fact that replaced it carries
  // its id in `supersedes`, so index those to name the replacement.
  const supersededBy = new Map<string, string>();
  for (const fact of facts.data?.data ?? []) {
    if (fact.supersedes) supersededBy.set(fact.supersedes, fact.summary || fact.key);
  }
  // An event's actor is a business principal; resolve a human's name from the
  // member directory and otherwise fall back to its kind.
  const actorLabel = (actor: { type: string; id: string }) =>
    names.get(actor.id) ||
    interfaceCopy(
      actor.type === 'agent'
        ? '智能体'
        : actor.type === 'workflow'
          ? '工作流'
          : actor.type === 'service'
            ? '服务'
            : '姓名未记录'
    );
  return (
    <main className="matters-page matter-history" aria-label={interfaceCopy('历史事项详情')}>
      <Link to={back}>{interfaceCopy('返回历史事项')}</Link>
      <header className="matter-history-heading">
        <h1>{record.data.title}</h1>
        <Tag>{interfaceCopy('只读')}</Tag>
        <Tag>{matterStateLabels[record.data.state] ?? record.data.state}</Tag>
      </header>
      <StatusNotice as="p" tone="info" className="matter-history-notice">
        {interfaceCopy('此事项已保留为只读历史。后续工作请在会话或项目中继续。')}
      </StatusNotice>
      <p className="matter-history-muted">
        {/* The list names the accountable owner; the detail must not drop who
            the archived matter belongs to. */}
        {(() => {
          const owner = record.data.ownerDisplayName || names.get(record.data.accountableOwner.id);
          return owner ? (
            <>
              {interfaceCopy('负责人：')}
              <span>{owner}</span>
              {' · '}
            </>
          ) : null;
        })()}
        {interfaceCopy('创建于 {{time}}', {
          time: formatHistoryDate(record.data.createdAt)
        })}
        {' · '}
        {interfaceCopy('最近更新 · {{time}}', {
          time: formatHistoryDate(record.data.updatedAt)
        })}
      </p>
      {record.data.description && (
        <p className="matter-history-description">{record.data.description}</p>
      )}
      {record.data.aggregates && (
        // The contract carries these display-only counts on both list and detail
        // reads; the history detail must not drop the open work the list shows.
        <ul className="matter-history-counts" aria-label={interfaceCopy('事项工作量')}>
          {record.data.aggregates.discussionCount > 0 && (
            <li>
              {interfaceCopy('讨论 {{v0}}', {
                v0: String(record.data.aggregates.discussionCount)
              })}
            </li>
          )}
          {record.data.aggregates.openTodoCount > 0 && (
            <li>
              {interfaceCopy('待办 {{v0}}', { v0: String(record.data.aggregates.openTodoCount) })}
            </li>
          )}
          {record.data.aggregates.pendingDecisionCount > 0 && (
            <li>
              {interfaceCopy('待决定 {{v0}}', {
                v0: String(record.data.aggregates.pendingDecisionCount)
              })}
            </li>
          )}
          {record.data.aggregates.memberCount > 0 && (
            <li>
              {interfaceCopy('成员 {{v0}}', { v0: String(record.data.aggregates.memberCount) })}
            </li>
          )}
        </ul>
      )}
      {workspace && (
        <dl className="matter-history-workspace">
          <div>
            <dt>优先级</dt>
            <dd>{matterPriorityLabels[workspace.priority]}</dd>
          </div>
          {workspace.stageKey && (
            <div>
              <dt>阶段</dt>
              <dd>{stageLabel || workspace.stageKey}</dd>
            </div>
          )}
          {workspace.dueAt && (
            <div>
              <dt>截止</dt>
              <dd>
                <time dateTime={workspace.dueAt}>{formatHistoryDate(workspace.dueAt)}</time>
              </dd>
            </div>
          )}
          {workspace.tags.length > 0 && (
            <div>
              <dt>标签</dt>
              <dd>{workspace.tags.join('、')}</dd>
            </div>
          )}
          {workspace.external && (
            <div>
              <dt>来源</dt>
              <dd>外部事项</dd>
            </div>
          )}
        </dl>
      )}
      {record.data.aggregates?.latestProgress && (
        <p className="matter-history-latest">
          {interfaceCopy('最近进展：{{v0}}', {
            v0:
              record.data.aggregates.latestProgress.summary ||
              record.data.aggregates.latestProgress.type
          })}
          {' · '}
          {record.data.aggregates.latestProgress.actorName}
          {' · '}
          <time dateTime={record.data.aggregates.latestProgress.at}>
            {formatHistoryDate(record.data.aggregates.latestProgress.at)}
          </time>
        </p>
      )}
      <HistorySection
        title="记录正文"
        query={memory}
        empty={!memory.data?.text}
        emptyTitle="暂无正文"
      >
        <p className="matter-history-body">{memory.data?.text}</p>
        {memory.data && (
          <p className="matter-history-muted">
            {interfaceCopy('更新于 {{time}}', {
              time: formatHistoryDate(memory.data.updatedAt)
            })}
            {names.get(memory.data.updatedBy) &&
              ' · ' + interfaceCopy('由{{v0}}更新', { v0: names.get(memory.data.updatedBy) ?? '' })}
          </p>
        )}
      </HistorySection>
      <HistorySection
        title="事实与决定"
        query={facts}
        empty={!facts.data?.data.length}
        emptyTitle="暂无事实与决定"
      >
        <ul className="matter-history-list">
          {facts.data?.data.map((fact) => (
            <li key={fact.factId} className="matter-history-fact">
              <div className="matter-history-fact-head">
                <span className="matter-history-fact-summary">{fact.summary || fact.key}</span>
                {/* The section is titled 事实与决定; name each fact's kind so a
                    decision reads differently from a constraint or a date. */}
                {fact.kind ? (
                  <span className="matter-history-fact-kind">{matterFactKindLabel(fact.kind)}</span>
                ) : null}
                {fact.validity ? <MatterFactStatus validity={fact.validity} /> : null}
              </div>
              {fact.validity === 'superseded' && supersededBy.has(fact.factId) && (
                <p className="matter-history-muted">
                  {interfaceCopy('已由「{{v0}}」替代', { v0: supersededBy.get(fact.factId) ?? '' })}
                </p>
              )}
              <MatterFactDetails
                sourceRef={fact.sourceRef}
                recordedAt={fact.recordedAt}
                occurredAt={fact.occurredAt}
                recordedBy={names.get(fact.recordedById)}
                recordKey={fact.key}
              />
            </li>
          ))}
        </ul>
      </HistorySection>
      <HistorySection
        title="成员"
        query={members}
        empty={!members.data?.data.length}
        emptyTitle="暂无成员记录"
      >
        <ul className="matter-history-list">
          {members.data?.data.map((member) => (
            <li key={member.principal.id}>
              {names.get(member.principal.id) || interfaceCopy('姓名未记录')}
              <span className="matter-history-member-role">{memberRoleLabel(member.role)}</span>
              {/* The archive records the full membership span, not only when someone left. */}
              <span className="matter-history-member-joined">
                {interfaceCopy('加入于 {{time}}', { time: formatHistoryDate(member.joinedAt) })}
              </span>
              {/* Who added this member, when that differs from the member themselves. */}
              {member.addedBy.id !== member.principal.id && names.get(member.addedBy.id) && (
                <span className="matter-history-member-added-by">
                  {interfaceCopy('由{{v0}}添加', { v0: names.get(member.addedBy.id) ?? '' })}
                </span>
              )}
              {/* A removed member keeps their record; show that they left rather
                  than letting them read as still active. */}
              {member.status === 'removed' && (
                <span className="matter-history-member-left">
                  {member.leftAt
                    ? interfaceCopy('离开于 {{time}}', { time: formatHistoryDate(member.leftAt) })
                    : interfaceCopy('已离开')}
                </span>
              )}
            </li>
          ))}
        </ul>
      </HistorySection>
      <HistorySection
        title="历史事件"
        query={events}
        empty={!eventPage.length}
        emptyTitle="暂无历史事件"
      >
        <ul className="matter-history-list matter-history-events">
          {eventPage.map((event) => (
            <li key={event.eventId}>
              <span>{event.payload.summary || interfaceCopy('事项更新')}</span>
              {actorLabel(event.actor) && (
                <span className="matter-history-event-actor">{actorLabel(event.actor)}</span>
              )}
              <time dateTime={event.occurredAt}>{formatHistoryDate(event.occurredAt)}</time>
              {!event.payload.summary && (
                <Disclosure>
                  <Disclosure.Summary>{interfaceCopy('查看事件类型')}</Disclosure.Summary>
                  <code>{event.type}</code>
                </Disclosure>
              )}
            </li>
          ))}
        </ul>
      </HistorySection>
      {(pages.length > 1 || eventPage.length >= 100) && (
        <nav className="matter-history-pagination" aria-label={interfaceCopy('历史事件分页')}>
          <Button
            type="text"
            disabled={pages.length === 1 || events.isFetching}
            onClick={() => setPages((current) => current.slice(0, -1))}
          >
            {interfaceCopy('上一页')}
          </Button>
          <Button
            type="text"
            disabled={eventPage.length < 100 || events.isFetching}
            onClick={() =>
              setPages((current) => [...current, eventPage[eventPage.length - 1]!.sequence])
            }
          >
            {interfaceCopy('下一页')}
          </Button>
        </nav>
      )}
    </main>
  );
}

function HistorySection({
  title,
  query,
  empty,
  emptyTitle,
  children
}: {
  title: string;
  query: { isLoading: boolean; error: unknown; refetch: () => unknown };
  empty: boolean;
  emptyTitle: string;
  children: ReactNode;
}) {
  return (
    <section className="matter-history-section" aria-label={interfaceCopy(title)}>
      <h2>{interfaceCopy(title)}</h2>
      {query.error ? (
        <LoadFailure title={interfaceCopy('这部分内容暂时无法加载')} onRetry={query.refetch} />
      ) : query.isLoading ? (
        <ContentState busy title={interfaceCopy('正在读取…')} />
      ) : empty ? (
        <p className="matter-history-muted">{interfaceCopy(emptyTitle)}</p>
      ) : (
        children
      )}
    </section>
  );
}
const matterPriorityLabels: Record<MatterPriority, string> = {
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急'
};
const matterStateLabels: Record<MatterState, string> = {
  draft: '草稿',
  active: '进行中',
  blocked: '受阻',
  completed: '已完成',
  cancelled: '已取消'
};
const matterFactKindLabels: Record<string, string> = {
  date: '日期',
  text: '文本',
  number: '数值',
  decision: '决定',
  constraint: '约束',
  todo: '待办'
};
function matterFactKindLabel(kind: string) {
  return interfaceCopy(matterFactKindLabels[kind] ?? kind);
}
const memberRoles: Record<MatterMemberView['role'], string> = {
  owner: '负责人',
  contributor: '参与者',
  reviewer: '评审人',
  observer: '观察者'
};
function memberRoleLabel(role: MatterMemberView['role']) {
  return interfaceCopy(memberRoles[role] ?? role);
}
function formatHistoryDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? interfaceCopy('时间未记录')
    : new Intl.DateTimeFormat(interfaceLocale(), {
        dateStyle: 'medium',
        timeStyle: 'short'
      }).format(date);
}

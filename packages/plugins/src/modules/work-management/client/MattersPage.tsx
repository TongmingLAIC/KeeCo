import { withHostFeature } from '@keeco/components/advanced/HostFeatureBoundary';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import type { MatterListParams, MatterState } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { useMatters } from '@keeco/plugins/work-management/client/hooks';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Alert, Button, Select, Skeleton } from '@keeco/components/basic';
import {
  ArrowDown,
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  CircleHelp,
  Layers,
  ListTodo,
  MessageSquare,
  Search,
  SquarePen,
  UserRound
} from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import './MattersPage.css';

const states: { value: MatterState; label: string }[] = [
  {
    value: 'draft',
    get label() {
      return interfaceCopy('草稿');
    }
  },
  {
    value: 'active',
    get label() {
      return interfaceCopy('进行中');
    }
  },
  {
    value: 'blocked',
    get label() {
      return interfaceCopy('受阻');
    }
  },
  {
    value: 'completed',
    get label() {
      return interfaceCopy('已完成');
    }
  },
  {
    value: 'cancelled',
    get label() {
      return interfaceCopy('已取消');
    }
  }
];
const relationships = [
  {
    value: 'all',
    get label() {
      return interfaceCopy('全部事项');
    }
  },
  {
    value: 'owned',
    get label() {
      return interfaceCopy('我负责');
    }
  },
  {
    value: 'participating',
    get label() {
      return interfaceCopy('我参与');
    }
  }
] as const;

function MattersPage() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { status, user } = useAuth();
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const relationship =
    relationships.find((item) => item.value === search.get('relationship'))?.value ?? 'all';
  const state = states.find((item) => item.value === search.get('state'))?.value;
  const keyword = search.get('keyword')?.trim() ?? '';
  const cursor = search.get('cursor') ?? '';
  const params: MatterListParams = {
    limit: 20,
    relationship,
    state,
    keyword: keyword || undefined,
    cursor: cursor || undefined
  };
  const signedIn = status === 'authenticated';
  const matters = useMatters(params, { enabled: signedIn, retry: false });
  const items = matters.data?.data ?? [];
  const filtered = relationship !== 'all' || Boolean(state || keyword);

  function changeFilter(key: string, value: string) {
    const next = new URLSearchParams(search);
    next.delete('cursor');
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next);
  }

  function movePage(nextCursor: string) {
    const next = new URLSearchParams(search);
    if (nextCursor) next.set('cursor', nextCursor);
    else next.delete('cursor');
    setSearch(next);
  }

  return (
    <main className="matters-page" aria-label={interfaceCopy('历史事项')}>
      <WindowToolbar as="header" className="matters-page-heading">
        <div>
          <Link to="/" aria-label={interfaceCopy('返回首页')}>
            <ArrowLeft size={18} aria-hidden />
          </Link>
          <h1>{interfaceCopy('历史事项')}</h1>
          <span>{interfaceCopy('只读')}</span>
        </div>
        <Link className="matters-start-link" to="/">
          <SquarePen size={15} aria-hidden />
          {interfaceCopy('开始任务')}
        </Link>
      </WindowToolbar>

      {!signedIn ? (
        <GuestAccessEmpty description={interfaceCopy('登录后查看你负责和参与的事项')} />
      ) : (
        <>
          <div className="matters-toolbar">
            <nav
              className="matters-relationship tm-option-tags"
              aria-label={interfaceCopy('事项范围')}
            >
              {relationships.map((item) => (
                <ControlButton
                  key={item.value}
                  htmlType="button"
                  aria-pressed={relationship === item.value}
                  onClick={() =>
                    changeFilter('relationship', item.value === 'all' ? '' : item.value)
                  }
                >
                  {item.label}
                </ControlButton>
              ))}
            </nav>
            <div className="matters-query-controls">
              <Select
                aria-label={interfaceCopy('事项状态')}
                value={state ?? ''}
                options={[{ value: '', label: interfaceCopy('全部状态') }, ...states]}
                onChange={(value) => changeFilter('state', value)}
              />
              <UnifiedSearchInput
                type="search"
                key={keyword}
                aria-label={interfaceCopy('搜索事项')}
                placeholder={interfaceCopy('搜索标题或背景')}
                defaultValue={keyword}
                maxLength={200}
                allowClear
                onSearch={(value) => changeFilter('keyword', value.trim())}
              />
            </div>
          </div>

          {!matters.isLoading && !matters.error && items.length > 0 && (
            <div className="matters-list-heading">
              <span>{cursor ? interfaceCopy('较早更新的事项') : interfaceCopy('最近更新')}</span>
              <span>
                {interfaceCopy('本页 ')}
                {items.length}
                {interfaceCopy(' 项')}
              </span>
            </div>
          )}

          {matters.isLoading ? (
            <div className="matters-list-loading" aria-label={interfaceCopy('正在加载事项')}>
              <Skeleton active />
              <Skeleton active />
            </div>
          ) : matters.error ? (
            <Alert
              type="error"
              showIcon
              title={interfaceCopy('事项暂时无法加载')}
              description={interfaceCopy(
                '请重试；如果链接中的筛选条件已经变化，可以回到最新事项。'
              )}
              action={
                <div className="matters-error-actions">
                  <Button onClick={() => void matters.refetch()}>{interfaceCopy('重试')}</Button>
                  {cursor && (
                    <Button onClick={() => movePage('')}>{interfaceCopy('回到最新')}</Button>
                  )}
                </div>
              }
            />
          ) : items.length === 0 ? (
            <div className="matters-empty">
              {filtered ? <Search size={25} aria-hidden /> : <ListTodo size={25} aria-hidden />}
              <h2>
                {filtered
                  ? interfaceCopy('没有符合条件的事项')
                  : cursor
                    ? interfaceCopy('已到最后一页')
                    : interfaceCopy('暂无事项')}
              </h2>
              {filtered ? (
                <Button onClick={() => setSearch({})}>{interfaceCopy('清除筛选')}</Button>
              ) : cursor ? (
                <Button onClick={() => movePage('')}>{interfaceCopy('回到最新')}</Button>
              ) : null}
            </div>
          ) : (
            <ul className="matters-list" aria-label={interfaceCopy('事项列表')}>
              {items.map((item) => (
                <li key={item.matterId}>
                  <Link
                    className="matter-list-link"
                    to={`/matter?matterId=${encodeURIComponent(item.matterId)}`}
                    state={{ from: `${location.pathname}${location.search}` }}
                  >
                    <Layers className="keeco-list-glyph" size={18} aria-hidden />
                    <div className="matter-list-content">
                      <div className="matter-list-title">
                        <span className="matter-list-state" data-state={item.state}>
                          {states.find((candidate) => candidate.value === item.state)?.label ??
                            item.state}
                        </span>
                        <h2>{item.title}</h2>
                      </div>
                      {item.description && (
                        <p className="matter-list-description">{item.description}</p>
                      )}
                      <div className="matter-list-meta">
                        <span>
                          <UserRound size={13} aria-hidden />
                          {item.ownerDisplayName ||
                            (item.accountableOwner.id === user?.id
                              ? interfaceCopy('我')
                              : interfaceCopy('事项负责人'))}
                        </span>
                        {item.aggregates && item.aggregates.discussionCount > 0 && (
                          <span>
                            <MessageSquare size={13} aria-hidden />
                            {interfaceCopy('讨论 {{v0}}', {
                              v0: String(item.aggregates.discussionCount)
                            })}
                          </span>
                        )}
                        {item.aggregates && item.aggregates.openTodoCount > 0 && (
                          <span>
                            <ListTodo size={13} aria-hidden />
                            {interfaceCopy('待办 {{v0}}', {
                              v0: String(item.aggregates.openTodoCount)
                            })}
                          </span>
                        )}
                        {item.aggregates && item.aggregates.pendingDecisionCount > 0 && (
                          <span>
                            <CircleHelp size={13} aria-hidden />
                            {interfaceCopy('待决定 {{v0}}', {
                              v0: String(item.aggregates.pendingDecisionCount)
                            })}
                          </span>
                        )}
                        {item.aggregates && item.aggregates.memberCount > 0 && (
                          <span>
                            <UserRound size={13} aria-hidden />
                            {interfaceCopy('成员 {{v0}}', {
                              v0: String(item.aggregates.memberCount)
                            })}
                          </span>
                        )}
                        {(item.workspace?.priority === 'urgent' ||
                          item.workspace?.priority === 'high') && (
                          <span
                            className="matter-list-priority"
                            data-priority={item.workspace.priority}
                          >
                            {interfaceCopy(
                              item.workspace.priority === 'urgent' ? '紧急' : '高优先级'
                            )}
                          </span>
                        )}
                        {item.workspace?.dueAt && (
                          <span>
                            <CalendarClock size={13} aria-hidden />
                            {interfaceCopy('截止')}{' '}
                            <time dateTime={item.workspace.dueAt}>
                              {new Date(item.workspace.dueAt).toLocaleString(interfaceLocale(), {
                                month: 'numeric',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit'
                              })}
                            </time>
                          </span>
                        )}
                        <time dateTime={item.updatedAt}>
                          {interfaceCopy('更新于')}{' '}
                          {new Date(item.updatedAt).toLocaleString(interfaceLocale(), {
                            month: 'numeric',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit'
                          })}
                        </time>
                      </div>
                    </div>
                    <ChevronRight size={16} aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          )}

          {!matters.error && !matters.isLoading && items.length > 0 && (
            <footer className="matters-pagination">
              {cursor && <Button onClick={() => movePage('')}>{interfaceCopy('回到最新')}</Button>}
              {matters.data?.nextCursor && (
                <Button
                  icon={<ArrowDown size={14} />}
                  onClick={() => movePage(matters.data?.nextCursor ?? '')}
                >
                  {interfaceCopy('查看更早事项')}
                </Button>
              )}
            </footer>
          )}
        </>
      )}
    </main>
  );
}

export default withHostFeature(MattersPage, 'matterHistory');

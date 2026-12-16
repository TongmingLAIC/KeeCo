import { useMarketDetailBack } from '@keeco/components/advanced/market/MarketDetailBack';
import {
  Button,
  ChoiceInput,
  IconButton,
  ListItemButton,
  LoadingLogo,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { MobileFilterGroup } from '@keeco/components/mobile/MobileFilterGroup';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import type { PersonalTodo, ProjectCatalogView } from '@keeco/contracts';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ChevronRight, ListFilter } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { emptyTodoFilter, filterActive, TodoFilterFields, type TodoFilter } from './TodoFilters';
import { completedToday, detailsOf, todoListMeta } from './model';
import './MobileTodos.css';

export function MobileTodos({
  todos,
  visible,
  projects,
  enabled,
  ready,
  summary,
  busy,
  filter,
  source,
  onChange,
  onBack,
  onAdd,
  onSelect,
  onToggle,
  children
}: {
  todos: PersonalTodo[];
  visible: PersonalTodo[];
  projects?: ProjectCatalogView | undefined;
  enabled: boolean;
  ready: boolean;
  summary: 'pending' | 'ready' | 'unavailable';
  busy: boolean;
  filter: TodoFilter;
  source?: ReactNode;
  onChange: (filter: TodoFilter) => void;
  onBack?: (() => void) | undefined;
  onAdd: () => void;
  onSelect: (todo: PersonalTodo) => void;
  onToggle: (todo: PersonalTodo) => void;
  children: ReactNode;
}) {
  const [draft, setDraft] = useState<TodoFilter>();
  const back = useMarketDetailBack(onBack, interfaceCopy('返回首页'));
  const upcomingId = useId();
  const filtered =
    filterActive(filter) || !!filter.search || filter.sort !== 'due' || filter.view === 'upcoming';
  const pending: PersonalTodo[] = [],
    completed: PersonalTodo[] = [],
    cancelled: PersonalTodo[] = [];
  for (const item of visible) {
    if (detailsOf(item).status === 'cancelled') cancelled.push(item);
    else if (item.completed) completed.push(item);
    else pending.push(item);
  }
  const total = pending.length + completed.length;
  const segments = Math.min(total, 10);
  const openFilters = () => setDraft(filter);
  const closeFilters = () => setDraft(undefined);
  function group(label: string, items: PersonalTodo[], first: boolean) {
    if (!items.length) return null;
    return (
      <section className="mobile-todo-group" aria-label={label}>
        <header>
          <h2>{label}</h2>
          {first && (
            <Button type="link" inline onClick={openFilters} aria-haspopup="dialog">
              {interfaceCopy('筛选')}
              <ChevronRight aria-hidden size={14} />
            </Button>
          )}
        </header>
        <ul>
          {items.map((item) => {
            const d = detailsOf(item);
            const meta = todoListMeta(item, {
              omitUndated: true,
              projectName: d.projectId
                ? (projects?.projects.find((p) => p.id === d.projectId)?.name ?? '')
                : ''
            });
            return (
              <li
                key={item.id}
                data-ended={item.completed || d.status === 'cancelled' || undefined}
              >
                {d.status !== 'cancelled' && (
                  <ChoiceInput
                    presentation="completion"
                    className="mobile-todo-toggle"
                    aria-label={item.title}
                    checked={item.completed}
                    disabled={busy || item.sharing?.canEdit === false}
                    onChange={() => onToggle(item)}
                  />
                )}
                <ListItemButton
                  variant="row"
                  className="mobile-todo-open"
                  onClick={() => onSelect(item)}
                >
                  <span className="mobile-todo-copy">
                    <span>{item.title}</span>
                    {!item.completed && meta.text && (
                      <small data-alert={meta.alert || undefined}>{meta.text}</small>
                    )}
                    <ChevronRight size={15} aria-hidden />
                  </span>
                </ListItemButton>
              </li>
            );
          })}
        </ul>
      </section>
    );
  }
  return (
    <div className="mobile-todos" data-android={androidPresentation() || undefined}>
      <MobileTopBar
        className="mobile-todo-heading"
        title={interfaceCopy('我的待办')}
        back={onBack && back}
        actions={
          <IconButton
            label={interfaceCopy('筛选待办')}
            aria-haspopup="dialog"
            aria-expanded={!!draft}
            aria-pressed={filtered}
            active={filtered}
            icon={<ListFilter size={20} strokeWidth={1.8} aria-hidden />}
            onClick={openFilters}
          />
        }
      />
      <MobileFilterGroup
        className="mobile-todo-tabs"
        label={interfaceCopy('待办视图')}
        value={filter.view}
        options={[
          { value: 'today', label: interfaceCopy('今天') },
          { value: 'all', label: interfaceCopy('全部') },
          { value: 'completed', label: interfaceCopy('已完成') }
        ]}
        onChange={(view) => onChange({ ...filter, view })}
      />
      {source && <div className="mobile-todo-source">{source}</div>}
      {filtered && (
        <Button
          type="link"
          inline
          className="mobile-todo-clear"
          onClick={() =>
            onChange({ ...emptyTodoFilter, view: filter.view === 'upcoming' ? 'all' : filter.view })
          }
        >
          {interfaceCopy('清除筛选')}
        </Button>
      )}
      {children}
      {ready && total > 0 && summary === 'pending' && (
        <section
          className="mobile-todo-summary"
          role="status"
          aria-label={interfaceCopy('正在读取待办…')}
          aria-busy="true"
        >
          <LoadingLogo size={20} />
        </section>
      )}
      {ready && total > 0 && summary === 'ready' && (
        <section className="mobile-todo-summary">
          <div>
            <strong>{interfaceCopy('还有 {{count}} 项待办', { count: pending.length })}</strong>
            <span>
              {interfaceCopy('今天已完成 {{count}} 项', {
                count: completed.filter((item) => completedToday(item)).length
              })}
            </span>
          </div>
          <div
            className="mobile-todo-meter"
            role="progressbar"
            aria-label={interfaceCopy('待办进度')}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={completed.length}
          >
            {Array.from({ length: segments }, (_, i) => (
              <span key={i}>
                <i
                  style={{
                    width:
                      Math.min(
                        100,
                        Math.max(0, ((completed.length * segments) / total - i) * 100)
                      ) + '%'
                  }}
                />
              </span>
            ))}
          </div>
        </section>
      )}
      {ready && (
        <>
          {group(interfaceCopy('待完成'), pending, true)}
          {group(interfaceCopy('已完成'), completed, !pending.length)}
          {group(interfaceCopy('已取消'), cancelled, !pending.length && !completed.length)}
        </>
      )}
      <footer>
        <Button type="primary" mobileAction="primary" block disabled={!enabled} onClick={onAdd}>
          {interfaceCopy('新增待办')}
        </Button>
      </footer>
      {draft && (
        <BottomSheet
          open
          className="keeco-sheet-actions keeco-sheet-form mobile-todo-sheet"
          title={interfaceCopy('筛选待办')}
          onClose={closeFilters}
          footer={
            <>
              <Button onClick={closeFilters}>{interfaceCopy('取消')}</Button>
              <Button
                type="primary"
                onClick={() => {
                  onChange(draft);
                  closeFilters();
                }}
              >
                {interfaceCopy('应用')}
              </Button>
            </>
          }
        >
          <div className="mobile-todo-filter">
            <UnifiedSearchInput
              aria-label={interfaceCopy('搜索待办')}
              placeholder={interfaceCopy('搜索待办')}
              value={draft.search}
              onChange={(search) => setDraft({ ...draft, search })}
            />
            <TodoFilterFields
              projects={projects}
              todos={todos}
              draft={draft}
              setDraft={setDraft}
              compact
            />
            <div className="keeco-todo-filter-field">
              <label htmlFor={upcomingId}>{interfaceCopy('即将到期')}</label>
              <ChoiceInput
                id={upcomingId}
                checked={draft.view === 'upcoming'}
                onChange={(e) =>
                  setDraft({ ...draft, view: e.target.checked ? 'upcoming' : 'all' })
                }
              />
            </div>
          </div>
        </BottomSheet>
      )}
    </div>
  );
}

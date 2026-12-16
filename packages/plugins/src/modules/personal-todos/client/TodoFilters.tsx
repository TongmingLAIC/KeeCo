import { Button, PickerPopover, Select, Tabs, UnifiedSearchInput } from '@keeco/components/basic';
import { todoDueInstant, type PersonalTodo, type ProjectCatalogView } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useState, type ReactNode } from 'react';
import { completedToday, detailsOf, todoGroup, todoPriorities } from './model';
export interface TodoFilter {
  view: string;
  search: string;
  priority: string;
  tag: string;
  list: string;
  sort: string;
  project: string;
  person: string;
}
export const emptyTodoFilter: TodoFilter = {
  view: 'all',
  search: '',
  priority: '',
  tag: '',
  list: '',
  sort: 'due',
  project: '',
  person: ''
};
export function filterActive(filter: TodoFilter) {
  return Boolean(filter.priority || filter.tag || filter.list || filter.project || filter.person);
}
export function filterTodos(todos: PersonalTodo[], filter: TodoFilter) {
  const filtered = todos.filter((t) => {
    const d = detailsOf(t);
    const group = filter.view === 'today' || filter.view === 'upcoming' ? todoGroup(t) : undefined;
    return (
      (filter.view === 'all' ||
        (filter.view === 'today' &&
          (group === '今天' || group === '已逾期' || completedToday(t))) ||
        (filter.view === 'upcoming' && group === '即将到期') ||
        (filter.view === 'completed' && t.completed)) &&
      (!filter.search ||
        [t.title, d.description, ...d.tags, ...d.people.map((p) => p.name)]
          .join(' ')
          .toLocaleLowerCase()
          .includes(filter.search.toLocaleLowerCase())) &&
      (!filter.priority || d.priority === filter.priority) &&
      (!filter.tag || d.tags.includes(filter.tag)) &&
      (!filter.list || d.list === filter.list) &&
      (!filter.project || d.projectId === filter.project) &&
      (!filter.person || d.people.some((p) => p.contactId === filter.person))
    );
  });
  if (filter.sort === 'created')
    return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (filter.sort === 'priority') {
    const order = { high: 0, medium: 1, low: 2, none: 3 };
    return filtered.sort((a, b) => order[detailsOf(a).priority] - order[detailsOf(b).priority]);
  }
  // A date-only deadline needs a timezone conversion. Resolve it once per row.
  return filtered
    .map((todo) => {
      const due = todoDueInstant(detailsOf(todo));
      return { todo, timestamp: due ? Date.parse(due) : Number.MAX_SAFE_INTEGER };
    })
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(({ todo }) => todo);
}
export const sortLabels: Record<string, string> = {
  due: '截止时间',
  priority: '优先级',
  created: '创建时间'
};
export function TodoFilters({
  projects,
  value,
  onChange,
  todos,
  source,
  count
}: {
  projects?: ProjectCatalogView;
  value: TodoFilter;
  onChange: (v: TodoFilter) => void;
  todos: PersonalTodo[];
  source?: ReactNode;
  count?: number;
}) {
  const patch = (p: Partial<TodoFilter>) => onChange({ ...value, ...p });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  return (
    <div className="keeco-todo-filters">
      <Tabs
        activeKey={value.view}
        onChange={(view) => patch({ view })}
        items={[
          { key: 'all', label: '全部' },
          { key: 'today', label: '今天' },
          { key: 'upcoming', label: '即将到期' },
          { key: 'completed', label: '已完成' }
        ]}
      />
      <div className="keeco-todo-toolbar">
        <UnifiedSearchInput
          aria-label="搜索待办"
          placeholder="搜索待办"
          value={value.search}
          onChange={(search) => patch({ search })}
        />
        <div className="keeco-todo-toolbar-side">
          {source}
          <PickerPopover
            open={open}
            trigger="click"
            placement="bottomRight"
            overlaySize="standard"
            onOpenChange={(next) => {
              if (next) setDraft(value);
              setOpen(next);
            }}
            content={
              <form
                className="keeco-todo-filter-panel"
                onSubmit={(event) => {
                  event.preventDefault();
                  onChange({
                    ...value,
                    priority: draft.priority,
                    list: draft.list,
                    tag: draft.tag,
                    project: draft.project,
                    person: draft.person
                  });
                  setOpen(false);
                }}
              >
                <header>
                  <span>筛选待办</span>
                  <Button onClick={() => setOpen(false)}>取消</Button>
                </header>
                <TodoFilterFields
                  projects={projects}
                  todos={todos}
                  draft={draft}
                  setDraft={setDraft}
                />
                <footer>
                  <Button
                    onClick={() =>
                      setDraft({
                        ...draft,
                        priority: '',
                        list: '',
                        tag: '',
                        project: '',
                        person: ''
                      })
                    }
                  >
                    重置
                  </Button>
                  <Button type="primary" htmlType="submit">
                    应用
                  </Button>
                </footer>
              </form>
            }
          >
            <Button
              variant="outlined"
              aria-expanded={open}
              aria-pressed={filterActive(value)}
              color={filterActive(value) ? 'primary' : 'default'}
            >
              筛选
            </Button>
          </PickerPopover>
          <Select
            aria-label="排序"
            value={value.sort}
            popupMatchSelectWidth={false}
            options={Object.entries(sortLabels).map(([option, label]) => ({
              value: option,
              label
            }))}
            onChange={(sort) => patch({ sort })}
          />
          {count !== undefined && <span className="keeco-todo-result-count">{count} 项</span>}
        </div>
      </div>
    </div>
  );
}

export function TodoFilterFields({
  projects,
  todos,
  draft,
  setDraft,
  compact
}: {
  projects?: ProjectCatalogView | undefined;
  todos: PersonalTodo[];
  draft: TodoFilter;
  setDraft: (value: TodoFilter) => void;
  compact?: boolean;
}) {
  const details = todos.map(detailsOf);
  const projectIds = new Set(details.flatMap((d) => (d.projectId ? [d.projectId] : [])));
  const people = new Map(details.flatMap((d) => d.people).map((p) => [p.contactId, p.name]));
  const field = (
    key: 'priority' | 'list' | 'tag' | 'project' | 'person' | 'sort',
    label: string,
    accessibleName: string,
    options: { value: string; label: string }[]
  ) => (
    <label className="keeco-todo-filter-field">
      <span>{interfaceCopy(label)}</span>
      <Select
        aria-label={interfaceCopy(accessibleName)}
        value={draft[key] || ''}
        style={{ width: '100%' }}
        options={options}
        onChange={(value) => setDraft({ ...draft, [key]: value })}
      />
    </label>
  );
  const options = (values: string[]) =>
    [...new Set(values)].map((value) => ({ value, label: value }));
  return (
    <>
      {field('priority', '优先级', '优先级筛选', [
        { value: '', label: interfaceCopy('全部') },
        ...Object.entries(todoPriorities).map(([value, label]) => ({
          value,
          label: interfaceCopy(label)
        }))
      ])}
      {field('list', '清单', '清单筛选', [
        { value: '', label: interfaceCopy('全部清单') },
        ...options(details.map((d) => d.list).filter(Boolean))
      ])}
      {field('tag', '标签', '标签筛选', [
        { value: '', label: interfaceCopy('全部标签') },
        ...options(details.flatMap((d) => d.tags))
      ])}
      {(!compact || projectIds.size > 0 || draft.project) &&
        field('project', '项目', '项目筛选', [
          { value: '', label: interfaceCopy('全部项目') },
          ...[...projectIds].map((value) => ({
            value,
            label:
              projects?.projects?.find((p) => p.id === value)?.name ??
              interfaceCopy('不可访问的项目')
          }))
        ])}
      {(!compact || people.size > 0 || draft.person) &&
        field('person', '关联人员', '关联人员筛选', [
          { value: '', label: interfaceCopy('全部人员') },
          ...[...people].map(([value, label]) => ({ value, label }))
        ])}
      {compact &&
        field(
          'sort',
          '排序',
          '排序',
          Object.entries(sortLabels).map(([value, label]) => ({
            value,
            label: interfaceCopy(label)
          }))
        )}
    </>
  );
}

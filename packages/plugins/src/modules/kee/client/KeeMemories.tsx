import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { BookMarked, Bot, ChevronRight, Pencil, Plus, Search, Undo2 } from 'lucide-react';
import {
  memoryEntryChangeSchema,
  memoryEntryKindSchema,
  type PersonalMemoryEntry
} from '@keeco/contracts';
import { Button, Modal, QueryState, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { MultilineInput, TextInput } from '@keeco/components/basic/TextFields';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { KeeActionButton, KeeBadge, KeeFullTextButton } from './KeeCard';
import {
  collaborationDraft,
  KeeCollaborationPreference,
  preferenceText
} from './KeeCollaborationPreference';
import {
  personalEntryError,
  usePersonalEntryChange,
  usePersonalEntries as useKeeMemoryEntries
} from '@keeco/shared/pluginUI/workspacePersonalEntries';
import { KeeMarkdown } from './KeeMarkdown';

export { useKeeMemoryEntries };

export const memoryKindLabels: Record<PersonalMemoryEntry['kind'], string> = {
  fact: '事实',
  preference: '偏好',
  decision: '决定',
  workflow: '流程',
  summary: '摘要',
  experience: '经验',
  skill: '技能'
};
type Selection =
  | { operation: 'create'; collaboration?: boolean }
  | { operation: 'correct' | 'revoke'; entry: PersonalMemoryEntry };

function MemoryEntryDialog({
  selection,
  refresh,
  close
}: {
  selection: Selection;
  refresh: () => Promise<unknown>;
  close: () => void;
}) {
  const entry = selection.operation === 'create' ? null : selection.entry;
  const revoke = selection.operation === 'revoke';
  const [preference, setPreference] = useState(() => {
    if (selection.operation === 'correct') return collaborationDraft(selection.entry);
    if (selection.operation === 'create' && selection.collaboration) return collaborationDraft();
  });
  const [kind, setKind] = useState(preference ? 'preference' : (entry?.kind ?? 'fact'));
  const [body, setBody] = useState(entry?.text ?? '');
  const text = preference ? preferenceText(preference) : body;
  const textId = useId();
  const write = usePersonalEntryChange(refresh, close);
  if (!write || !personalEntryError) return null;
  const valid = memoryEntryChangeSchema.safeParse(
    selection.operation === 'create'
      ? { operation: 'create', kind, text }
      : selection.operation === 'correct'
        ? {
            operation: 'correct',
            id: selection.entry.id,
            expectedRevision: selection.entry.revision,
            kind,
            text
          }
        : {
            operation: 'revoke',
            id: selection.entry.id,
            expectedRevision: selection.entry.revision
          }
  );
  const unchanged =
    selection.operation === 'correct' && entry?.kind === kind && entry.text === text.trim();
  return (
    <Modal
      open
      overlaySize="compact"
      title={copy(
        revoke ? '撤销这条记忆？' : preference ? '协作偏好' : entry ? '更正记忆' : '新增记忆'
      )}
      okText={copy(revoke ? '撤销记忆' : entry ? '保存更正' : preference ? '保存偏好' : '保存记忆')}
      cancelText={copy('取消')}
      okButtonProps={{ disabled: !valid.success || unchanged, danger: revoke }}
      cancelButtonProps={{ disabled: write.isPending }}
      confirmLoading={write.isPending}
      onCancel={() => {
        if (!write.isPending) close();
      }}
      onOk={() => {
        if (valid.success && !unchanged && !write.isPending) write.mutate(valid.data);
      }}
    >
      {revoke ? (
        <div className="kee-memory-fields">
          <p>{copy('撤销后，这条记忆会从列表和召回结果中移除。')}</p>
          {entry && <KeeMarkdown>{entry.text}</KeeMarkdown>}
        </div>
      ) : preference ? (
        <KeeCollaborationPreference
          value={preference}
          onChange={setPreference}
          disabled={write.isPending}
        />
      ) : (
        <div className="kee-memory-fields">
          <label>
            {copy('种类')}
            <Select
              aria-label={copy('种类')}
              value={kind}
              disabled={write.isPending}
              onChange={setKind}
              options={memoryEntryKindSchema.options.map((value) => ({
                value,
                label: copy(memoryKindLabels[value])
              }))}
            />
          </label>
          <label htmlFor={textId}>{copy('记忆正文')}</label>
          <MultilineInput
            id={textId}
            value={text}
            maxLength={8000}
            disabled={write.isPending}
            autoSize={{ minRows: 4, maxRows: 10 }}
            onChange={(event) => setBody(event.target.value)}
          />
        </div>
      )}
      {write.isError && (
        <StatusNotice className="kee-memory-error" tone="error" role="alert">
          {personalEntryError(write.error)}
        </StatusNotice>
      )}
    </Modal>
  );
}

function MemoryCard({
  entry,
  date,
  select,
  readOnly = false
}: {
  entry: PersonalMemoryEntry;
  date: Intl.DateTimeFormat;
  select: (value: Selection) => void;
  readOnly?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const long = entry.text.length > 240 || entry.text.split('\n').length > 4;
  return (
    <li className="kee-card kee-memory-card">
      <div className="kee-card-meta">
        <Bot size={18} aria-hidden />
        <KeeBadge>{copy(memoryKindLabels[entry.kind])}</KeeBadge>
        {entry.createdAt !== entry.updatedAt && (
          <time dateTime={entry.createdAt}>
            {copy('写入于 {{time}}', { time: date.format(new Date(entry.createdAt)) })}
          </time>
        )}
        <time dateTime={entry.updatedAt}>{date.format(new Date(entry.updatedAt))}</time>
      </div>
      <KeeMarkdown
        id={bodyId}
        className="kee-memory-text"
        data-preview={(long && !expanded) || undefined}
        onFocus={long ? () => setExpanded(true) : undefined}
      >
        {entry.text}
      </KeeMarkdown>
      <div className="kee-memory-actions">
        {entry.sourceSessionId && (
          <Link to={'/session/' + encodeURIComponent(entry.sourceSessionId)}>
            {copy('来源会话')}
          </Link>
        )}
        <div>
          {long && (
            <KeeFullTextButton
              bodyId={bodyId}
              expanded={expanded}
              onToggle={() => setExpanded(!expanded)}
            />
          )}
          {!readOnly && (
            <>
              <KeeActionButton
                label={copy('更正')}
                icon={<Pencil size={16} aria-hidden />}
                onClick={() => select({ entry, operation: 'correct' })}
              />
              <KeeActionButton
                label={copy('撤销')}
                icon={<Undo2 size={16} aria-hidden />}
                danger
                onClick={() => select({ entry, operation: 'revoke' })}
              />
            </>
          )}
        </div>
      </div>
    </li>
  );
}

export function KeeMemories({
  entries,
  readOnly = false
}: {
  entries: ReturnType<typeof useKeeMemoryEntries>;
  /** The tool-panel view lists the entries; editing stays in 记忆空间. */
  readOnly?: boolean;
}) {
  const language = useInterfaceLanguage();
  const [selection, setSelection] = useState<Selection>();
  const [kind, setKind] = useState<PersonalMemoryEntry['kind'] | 'all'>('all');
  const [search, setSearch] = useState('');
  if (!entries) return <StatusNotice tone="warning">{copy('当前入口不可用。')}</StatusNotice>;
  const searchText = search.trim().toLocaleLowerCase(language);
  const add = (
    <Button
      type="primary"
      icon={<Plus size={16} aria-hidden="true" />}
      onClick={() => setSelection({ operation: 'create' })}
    >
      {copy('新增记忆')}
    </Button>
  );
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  return (
    <section className="kee-dashboard kee-memory" aria-label={copy('个人记忆条目')}>
      <div className="kee-section-heading">
        <h2>{copy('个人记忆')}</h2>
        {!entries.isError && entries.data && (
          <KeeBadge>{copy('{{count}} 条记忆', { count: entries.data.length })}</KeeBadge>
        )}
        {!readOnly && (
          <div className="kee-section-action kee-memory-create">
            <Button onClick={() => setSelection({ operation: 'create', collaboration: true })}>
              {copy('协作偏好')}
            </Button>
            {add}
          </div>
        )}
      </div>
      <QueryState
        isLoading={entries.isPending}
        data={entries.data}
        error={
          entries.error
            ? entries.error instanceof ApiError
              ? entries.error
              : new ApiError(500, copy('无法读取记忆条目'))
            : null
        }
        isEmpty={(items) => !items.length}
        empty={
          <div className="kee-card kee-memory-empty">
            <BookMarked size={28} aria-hidden="true" />
            <h3>{copy('暂无记忆条目')}</h3>
            <p>{copy('把希望 KeeBot 下次想起的事实、偏好或流程存成一条记忆。')}</p>
          </div>
        }
        errorMessage={copy('记忆条目暂时无法加载')}
        retainDataOnError={false}
        onRetry={() => void entries.refetch()}
      >
        {(items) => {
          const visible = items.filter(
            (entry) =>
              (kind === 'all' || entry.kind === kind) &&
              entry.text.toLocaleLowerCase(language).includes(searchText)
          );
          return (
            <>
              <div className="kee-filter-bar">
                <Select
                  aria-label={copy('记忆种类')}
                  value={kind}
                  onChange={setKind}
                  options={[
                    { value: 'all', label: copy('全部种类') },
                    ...memoryEntryKindSchema.options.map((value) => ({
                      value,
                      label: copy(memoryKindLabels[value])
                    }))
                  ]}
                />
                <TextInput
                  allowClear
                  prefix={<Search size={16} aria-hidden="true" />}
                  aria-label={copy('搜索记忆')}
                  placeholder={copy('搜索记忆')}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              {visible.length ? (
                <ul className="kee-card-grid">
                  {visible.map((entry) => (
                    <MemoryCard
                      key={entry.id}
                      entry={entry}
                      date={date}
                      select={setSelection}
                      readOnly={readOnly}
                    />
                  ))}
                </ul>
              ) : (
                <div className="kee-card kee-quiet-card">
                  <p className="kee-card-state">{copy('没有符合筛选条件的记忆')}</p>
                  <div className="kee-section-footer">
                    <Button
                      onClick={() => {
                        setKind('all');
                        setSearch('');
                      }}
                    >
                      {copy('清除筛选')}
                    </Button>
                  </div>
                </div>
              )}
            </>
          );
        }}
      </QueryState>
      <Link to="/memory/personal" className="kee-settings-link">
        <span>{copy('记忆空间')}</span>
        <span className="kee-settings-value">{copy('管理记忆')}</span>
        <ChevronRight size={16} aria-hidden />
      </Link>
      {!readOnly && selection && (
        <MemoryEntryDialog
          selection={selection}
          close={() => setSelection(undefined)}
          refresh={() => entries.refetch()}
        />
      )}
    </section>
  );
}

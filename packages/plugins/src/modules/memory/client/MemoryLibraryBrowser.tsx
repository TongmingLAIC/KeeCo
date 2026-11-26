import { LibraryExperienceWorkspace } from './LibraryExperienceWorkspace';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, FileText, Network } from 'lucide-react';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { Button, ContentState, ListItemButton, UnifiedSearchInput } from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { LibraryGraphOverview, LibraryNeighborhood } from './MemoryLibraryGraph';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { LibraryAccess } from '../public';
import type { LibraryContent, LibraryRead } from '../library-content';
import { librarySections as sections } from './sections';
import './MemoryDocument.css';
import './MemoryLibraryBrowser.css';

type Section = (typeof sections)[number]['value'];

function libraryRead(
  section: Section,
  query: string,
  entity: string | undefined,
  source: string
): LibraryRead | null {
  switch (section) {
    case 'experiences':
    case 'skills':
      return null;
    case 'graph':
      if (entity) return { view: 'neighbors', entity };
      return query ? { view: 'entities', query } : { view: 'graph' };
    case 'memories':
      return query ? { view: 'memories', query } : null;
    case 'passages':
      if (query) return { view: 'passages', query, ...(source ? { source } : {}) };
      return source ? null : { view: 'documents' };
  }
}

const memoryKinds: Record<string, string> = {
  fact: '事实',
  decision: '决策',
  preference: '偏好',
  summary: '摘要',
  workflow: '流程',
  skill: 'Skill'
};

function MatchText({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .split(new RegExp('(' + escaped + ')', 'giu'))
    .map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

function fileSize(bytes: number) {
  if (bytes < 1000) return bytes + ' B';
  const mb = bytes >= 1000000;
  return new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit: mb ? 'megabyte' : 'kilobyte',
    maximumFractionDigits: 1
  }).format(bytes / (mb ? 1000000 : 1000));
}

function Results({
  data,
  query,
  fromMemory,
  open
}: {
  data: LibraryContent;
  query: string;
  open(id: string): void;
  fromMemory?: (hit: { id: string; content: string }) => void;
}) {
  switch (data.view) {
    case 'graph':
      return <LibraryGraphOverview data={data} />;
    case 'neighbors':
      return <LibraryNeighborhood data={data} open={open} />;
    case 'entities':
    case 'documents': {
      const items =
        data.view === 'entities'
          ? data.entities.map((row) => ({
              id: row.id,
              name: row.label || row.id,
              meta: row.type,
              size: ''
            }))
          : data.items.map((row) => {
              const note = row.path.startsWith('notes/');
              return {
                id: row.source,
                name: row.path.split('/').at(-1) ?? row.path,
                meta: copy(note ? '笔记' : '上传文件'),
                size: row.size >= 0 ? fileSize(row.size) : ''
              };
            });
      return items.length ? (
        <ul className="memory-catalog-grid library-directory">
          {items.map(({ id, name, meta, size }) => (
            <li key={id}>
              <ListItemButton
                className="memory-catalog-card library-directory-card"
                onClick={() => open(id)}
                aria-label={name}
                data-library-item={id}
              >
                {data.view === 'documents' ? (
                  <FileTypeIcon name={name} size={48} />
                ) : (
                  <Network size={32} aria-hidden />
                )}
                <span className="memory-card-copy">
                  <strong>{name}</strong>
                  <span>{[meta, size].filter(Boolean).join(' · ')}</span>
                </span>
              </ListItemButton>
            </li>
          ))}
        </ul>
      ) : (
        <ContentState
          title={copy(data.view === 'entities' ? '没有找到匹配的实体' : '库中暂无笔记或上传文档')}
        />
      );
    }
    case 'memories':
      return data.results.length ? (
        <ul className="library-reading-list">
          {data.results.map((hit) => (
            <li key={hit.id}>
              <p>
                <MatchText text={hit.content} query={query} />
              </p>
              <div className="library-reading-meta">
                {hit.kind && (
                  <span className="library-kind" data-kind={hit.kind}>
                    {Object.hasOwn(memoryKinds, hit.kind) ? copy(memoryKinds[hit.kind]) : hit.kind}
                  </span>
                )}
                {hit.person && <span>{hit.person}</span>}
                {hit.kind === 'workflow' && fromMemory && (
                  <Button size="small" type="text" onClick={() => fromMemory(hit)}>
                    {copy('整理为经验')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <ContentState title={copy('没有找到匹配的记忆')} />
      );
    case 'passages':
      return data.results.length ? (
        <ul className="library-reading-list">
          {data.results.map((hit) => (
            <li key={hit.id}>
              <p>
                <MatchText text={hit.text} query={query} />
              </p>
              {hit.source && (
                <div className="library-reading-meta">
                  <FileText size={14} aria-hidden />
                  <span>{hit.source}</span>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <ContentState title={copy('没有找到匹配的文档片段')} />
      );
  }
}

export function MemoryLibraryBrowser({
  installationId,
  identity,
  access,
  requestedView,
  onViewChange,
  paused = false,
  inWorkspace = false,
  onSettings
}: {
  installationId: string;
  identity: string;
  access: LibraryAccess;
  requestedView?: string | null;
  onViewChange?(view: Section): void;
  paused?: boolean;
  inWorkspace?: boolean;
  onSettings?: (() => void) | undefined;
}) {
  const visible = sections.filter((tab) => access.sections.includes(tab.value));
  const [localSection, setLocalSection] = useState<Section>('graph');
  const preferredSection = onViewChange ? requestedView : localSection;
  const setSection = onViewChange ?? setLocalSection;
  const selected = visible.find((tab) => tab.value === preferredSection) ?? visible[0];
  const section = selected?.value ?? 'graph';
  const [seed, setSeed] = useState<{ id: string; content: string }>();
  const [drafts, setDrafts] = useState({
    graph: '',
    memories: '',
    passages: '',
    experiences: '',
    skills: ''
  });
  const [queries, setQueries] = useState(drafts);
  const [selectedSource, setSelectedSource] = useState('');
  const [trail, setTrail] = useState<string[]>([]);
  const tabsId = useId();
  const panelId = tabsId + '-panel';
  const searchInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<'search' | 'entity' | { item: string } | null>(null);
  const query = queries[section];
  const entity = trail.at(-1);
  const read = libraryRead(section, query, entity, selectedSource);
  const result = useQuery({
    queryKey: ['linkeemem-content', identity, installationId, read],
    queryFn: ({ signal }) =>
      apiCommand<LibraryContent>(
        `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/library-content`,
        read,
        { signal }
      ),
    enabled: !!selected && !!read && !paused,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true
  });
  const problem = result.error instanceof ApiError ? apiProblemCode(result.error) : undefined;
  const documentError =
    problem === 'document_source_unavailable'
      ? '无法定位这份文档的索引来源'
      : problem === 'library_index_rebuild_required'
        ? '记忆库索引需要在 LinkeeMem 中重建'
        : undefined;
  const unavailable =
    !documentError &&
    result.error instanceof ApiError &&
    [401, 403, 404, 409].includes(result.error.status);
  const browsingSource = section === 'passages' && !!selectedSource;
  const canGoBack =
    section === 'graph'
      ? !!(entity || query)
      : section === 'passages' && !!(selectedSource || query);
  useLayoutEffect(() => {
    const focus = pendingFocus.current;
    if (!focus || paused) return;
    if (focus !== 'search' && result.isPending) return;
    let target: HTMLElement | null | undefined = searchInput.current;
    if (focus === 'entity') target = panel.current?.querySelector('[data-current-entity]');
    else if (typeof focus === 'object') {
      target = Array.from(
        panel.current?.querySelectorAll<HTMLButtonElement>('[data-library-item]') ?? []
      ).find((item) => item.dataset.libraryItem === focus.item);
    }
    (target ?? searchInput.current)?.focus();
    pendingFocus.current = null;
  }, [entity, selectedSource, query, paused, result.isPending]);
  if (paused || !selected) return null;

  function clearQuery() {
    if (section === 'graph') setTrail([]);
    setQueries({ ...queries, [section]: '' });
    setDrafts({ ...drafts, [section]: '' });
  }
  function goBack() {
    if (section === 'graph' && entity) {
      setTrail(trail.slice(0, -1));
      pendingFocus.current = { item: entity };
    } else {
      if (section === 'passages') setSelectedSource('');
      clearQuery();
      pendingFocus.current = browsingSource ? { item: selectedSource } : 'search';
    }
  }
  function submit(value: string) {
    const next = value.trim();
    if (!next) {
      clearQuery();
      return;
    }
    if (section === 'graph') setTrail([]);
    if (next === query && !(section === 'graph' && entity)) void result.refetch();
    setQueries({ ...queries, [section]: next });
  }
  return (
    <div className="library-browser">
      {(!inWorkspace || selected.search) && (
        <ListToolbar
          className="library-toolbar"
          actions={
            selected.search ? (
              <UnifiedSearchInput
                inputRef={searchInput}
                aria-label={copy(selected.search)}
                placeholder={copy(browsingSource ? '在这份文档中搜索' : selected.search)}
                maxLength={512}
                value={drafts[section]}
                onChange={(value) => {
                  if (value) setDrafts({ ...drafts, [section]: value });
                  else clearQuery();
                }}
                onSearch={submit}
              />
            ) : undefined
          }
        >
          {!inWorkspace && (
            <ViewTabs
              id={tabsId}
              panelId={panelId}
              appearance="pills"
              label={copy('记忆库内容')}
              value={section}
              onChange={(next) => {
                pendingFocus.current = null;
                setSeed(undefined);
                setSection(next);
              }}
              items={visible.map(({ value, label }) => ({ key: value, label: copy(label) }))}
            />
          )}
        </ListToolbar>
      )}
      <div
        ref={panel}
        className="library-content-panel"
        role={inWorkspace ? undefined : 'tabpanel'}
        id={panelId}
        aria-labelledby={inWorkspace ? undefined : tabsId + '-' + section + '-tab'}
      >
        {section === 'experiences' || section === 'skills' ? (
          <LibraryExperienceWorkspace
            key={section}
            access={access}
            seed={seed}
            onCancelSeed={() => {
              setSeed(undefined);
              setSection('memories');
            }}
            section={section}
            identity={identity}
            installationId={installationId}
            onSettings={onSettings}
          />
        ) : (
          <>
            {canGoBack && (
              <div className="library-location">
                <Button
                  type="text"
                  size="small"
                  icon={<ArrowLeft size={15} aria-hidden />}
                  onClick={goBack}
                >
                  {section === 'passages'
                    ? copy('返回文档目录')
                    : trail.length > 1
                      ? copy('返回{{name}}', { name: trail[trail.length - 2] })
                      : entity && query
                        ? copy('返回搜索结果')
                        : copy('返回图谱概览')}
                </Button>
                {browsingSource && (
                  <span>
                    <FileText size={15} aria-hidden />
                    {selectedSource.slice(selectedSource.search(/[/\\]/) + 1)}
                  </span>
                )}
              </div>
            )}
            <div aria-live="polite" aria-busy={result.isFetching}>
              {result.isError ? (
                <ContentState
                  tone="error"
                  title={copy(
                    documentError ?? (unavailable ? '当前连接无法读取此内容' : '记忆库未能返回内容')
                  )}
                  actions={
                    <>
                      <Button onClick={() => void result.refetch()}>{copy('重试')}</Button>
                      {unavailable && onSettings && (
                        <Button type="link" onClick={onSettings}>
                          {copy('连接设置')}
                        </Button>
                      )}
                    </>
                  }
                />
              ) : !read && inWorkspace && section === 'memories' ? null : !read ? (
                <ContentState
                  title={copy(
                    section === 'memories' ? '输入关键词查找记忆' : '输入关键词查找文档片段'
                  )}
                />
              ) : result.isPending ? (
                <ContentState busy title={copy('正在读取内容…')} />
              ) : (
                <Results
                  fromMemory={
                    access.createExperience
                      ? (hit) => {
                          setSeed({ id: hit.id, content: hit.content });
                          setSection('experiences');
                        }
                      : undefined
                  }
                  data={result.data}
                  query={query}
                  open={(id) => {
                    if (section === 'passages') {
                      setSelectedSource(id);
                      setDrafts({ ...drafts, passages: '' });
                      setQueries({ ...queries, passages: '' });
                      pendingFocus.current = 'search';
                    } else {
                      pendingFocus.current = 'entity';
                      setTrail([...trail, id]);
                    }
                  }}
                />
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

import { MatchText } from './LibraryMatchText';
import { LibraryExperienceWorkspace } from './LibraryExperienceWorkspace';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, FileText, Network } from 'lucide-react';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import {
  Button,
  ContentState,
  IconButton,
  ListItemButton,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { MemoryLibraryDocuments } from './MemoryLibraryDocuments';
import { MemoryLibraryMemories } from './MemoryLibraryMemories';
import { formatFileSize } from '@keeco/shared/domain/fileMetadata';
import { MemoryLibraryDocument } from './MemoryLibraryDocument';
import { LibraryGraphOverview } from './MemoryLibraryGraph';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { LibraryAccess } from '../public';
import type { LibraryContent, LibraryRead } from '../library-content';
import { useLibraryGraph } from './useLibraryGraph';
import { librarySections as sections } from './sections';
import './MemoryLibraryBrowser.css';

type Section = (typeof sections)[number]['value'];
type BrowserContent = Exclude<
  LibraryContent,
  { view: 'document' | 'documentIndex' | 'evolutionStatus' }
>;
type DocumentEntry = Extract<LibraryContent, { view: 'documents' }>['items'][number];
type Neighborhood = Extract<BrowserContent, { view: 'neighbors' }>;

function isSelectedNeighborhood(
  data: BrowserContent | undefined,
  id?: string
): data is Neighborhood {
  return data?.view === 'neighbors' && data.entity === id;
}

function deniesRead(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 409].includes(error.status);
}

function recheckingRead(query: { isPending: boolean; errorUpdatedAt: number }) {
  return query.isPending && query.errorUpdatedAt > 0;
}

function libraryRead(
  section: Section,
  query: string,
  entity: string | undefined,
  source: string,
  listMemories: boolean,
  offset: number
): Extract<LibraryRead, { view: BrowserContent['view'] }> | null {
  switch (section) {
    case 'experiences':
      return null;
    case 'graph':
      if (entity) return { view: 'neighbors', entity };
      return query ? { view: 'entities', query } : null;
    case 'memories':
      return query
        ? { view: 'memories', query }
        : listMemories
          ? { view: 'memories', ...(offset ? { offset } : {}) }
          : null;
    case 'passages':
      if (query) return { view: 'passages', query, ...(source ? { source } : {}) };
      return source ? null : { view: 'documents' };
  }
}

const documentName = (path: string) => path.slice(path.indexOf('/') + 1);

function Results({
  data,
  query,
  withinDocument,
  open
}: {
  data: Extract<BrowserContent, { view: 'entities' | 'passages' }>;
  query: string;
  withinDocument: boolean;
  open(id: string): void;
}) {
  switch (data.view) {
    case 'entities':
      return data.entities.length ? (
        <ul className="memory-catalog-grid library-directory">
          {data.entities.map(({ id, label, type }) => (
            <li key={id}>
              <ListItemButton
                className="memory-catalog-card library-directory-card"
                onClick={() => open(id)}
                aria-label={label || id}
                data-library-item={id}
              >
                <Network size={32} aria-hidden />
                <span className="memory-card-copy">
                  <strong>{label || id}</strong>
                  <span>{type}</span>
                </span>
              </ListItemButton>
            </li>
          ))}
        </ul>
      ) : (
        <ContentState title={copy('没有找到匹配的实体')} />
      );
    case 'passages':
      return data.results.length ? (
        <ul className="library-reading-list">
          {data.results.map((hit) => (
            <li key={hit.id}>
              <p>
                <MatchText text={hit.text} query={query} />
              </p>
              {hit.source && !withinDocument && (
                <div className="library-reading-meta">
                  <FileText size={14} aria-hidden />
                  <span>{hit.source}</span>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : withinDocument ? (
        <StatusNotice tone="neutral">{copy('没有找到匹配的文档片段')}</StatusNotice>
      ) : (
        <ContentState title={copy('没有找到匹配的文档片段')} />
      );
  }
}

function useLibraryRead<Content extends BrowserContent = BrowserContent>(
  installationId: string,
  identity: string,
  read: (LibraryRead & { view: Content['view'] }) | null
) {
  return useQuery({
    queryKey: ['linkeemem-content', identity, installationId, read],
    queryFn: ({ signal }) =>
      apiCommand<Content>(
        `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/library-content`,
        read,
        { signal }
      ),
    enabled: !!read,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true
  });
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
    experiences: ''
  });
  const [queries, setQueries] = useState(drafts);
  const [documentOrder, setDocumentOrder] = useState<'name' | 'size'>('name');
  const [memoryOffset, setMemoryOffset] = useState(0);
  const [selectedDocument, setSelectedDocument] = useState<DocumentEntry>();
  const [trail, setTrail] = useState<string[]>([]);
  const tabsId = useId();
  const panelId = tabsId + '-panel';
  const searchInput = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const documentHeading = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<'search' | 'entity' | 'document' | { item: string } | null>(null);
  const query = queries[section];
  const entity = trail.at(-1);
  const document = section === 'passages' ? selectedDocument : undefined;
  const selectedSource = document?.source ?? '';
  const search = section === 'passages' && access.searchDocuments === false ? '' : selected?.search;
  const active = !!selected && !paused;
  const { query: overview, graph } = useLibraryGraph(
    installationId,
    identity,
    active && section === 'graph'
  );
  const fullGraph = graph?.graph && !graph.graph.truncated ? graph.graph : undefined;
  const term = query.toLowerCase();
  const localMatches =
    section === 'graph' && !entity && term && fullGraph
      ? {
          view: 'entities' as const,
          entities: fullGraph.nodes.filter(
            (node) =>
              node.label.toLowerCase().includes(term) || node.id.toLowerCase().includes(term)
          )
        }
      : undefined;
  const covered = entity && fullGraph?.nodes.some((node) => node.id === entity);
  const read =
    active && !localMatches && !(section === 'graph' && covered)
      ? libraryRead(
          section,
          search ? query : '',
          entity,
          selectedSource,
          !!access.listMemories,
          memoryOffset
        )
      : null;
  // Keep the authorized search result available for node names and types during neighbor navigation.
  const searchEntities = useLibraryRead<Extract<BrowserContent, { view: 'entities' }>>(
    installationId,
    identity,
    active && section === 'graph' && query && !fullGraph ? { view: 'entities', query } : null
  );
  const detail = useLibraryRead(installationId, identity, read?.view === 'entities' ? null : read);
  const refusedGraph =
    section === 'graph' && (overview.isError || recheckingRead(overview)) ? overview : null;
  const result =
    refusedGraph ||
    (read?.view === 'entities' ? searchEntities : section === 'graph' && !read ? overview : detail);
  const matches = localMatches ?? (!searchEntities.isError ? searchEntities.data : undefined);
  const current = detail.data;
  const neighborhood =
    !detail.isError && isSelectedNeighborhood(current, entity) ? current : undefined;
  const problem = result.error instanceof ApiError ? apiProblemCode(result.error) : undefined;
  const documentError =
    problem === 'document_source_unavailable'
      ? '无法定位这份文档的索引来源'
      : problem === 'library_index_rebuild_required'
        ? '记忆库索引需要在 LinkeeMem 中重建'
        : undefined;
  const unavailable = !documentError && deniesRead(result.error);
  const showGraph =
    section === 'graph' && !overview.isError && !unavailable && !recheckingRead(result);
  const browsingSource = section === 'passages' && !!selectedSource;
  const canGoBack =
    section === 'graph' ? !!(entity || query) : section === 'passages' && !document && !!query;
  useLayoutEffect(() => {
    const focus = pendingFocus.current;
    if (!focus || paused) return;
    if (focus !== 'search' && focus !== 'document' && result.isPending) return;
    let target: HTMLElement | null | undefined = searchInput.current;
    if (focus === 'entity') target = panel.current?.querySelector('[data-current-entity]');
    else if (focus === 'document') target = documentHeading.current;
    else if (typeof focus === 'object') {
      target = Array.from(
        panel.current?.querySelectorAll<HTMLButtonElement>('[data-library-item]') ?? []
      ).find((item) => item.dataset.libraryItem === focus.item);
    }
    (target ?? searchInput.current)?.focus({
      preventScroll: focus === 'entity'
    });
    pendingFocus.current = null;
  }, [entity, selectedSource, query, paused, result.isPending, graph]);
  if (paused) return null;
  if (!selected) return <ContentState title={copy('此内容当前不可访问')} />;

  function selectEntity(id?: string) {
    if (id === entity) return;
    pendingFocus.current = id ? 'entity' : entity ? { item: entity } : 'search';
    setTrail(id ? [...trail, id] : []);
  }
  function clearQuery() {
    if (section === 'memories') setMemoryOffset(0);
    if (section === 'graph') setTrail([]);
    setQueries({ ...queries, [section]: '' });
    setDrafts({ ...drafts, [section]: '' });
  }
  function goBack() {
    if (section === 'graph' && entity) {
      setTrail(trail.slice(0, -1));
      pendingFocus.current = { item: entity };
    } else {
      if (section === 'passages') setSelectedDocument(undefined);
      clearQuery();
      pendingFocus.current = browsingSource ? { item: selectedSource } : 'search';
    }
  }
  function submit(value: string) {
    const next = value.trim();
    if (section === 'memories') setMemoryOffset(0);
    if (!next) {
      clearQuery();
      return;
    }
    if (section === 'graph') setTrail([]);
    if (next === query && !(section === 'graph' && entity)) void result.refetch();
    setQueries({ ...queries, [section]: next });
  }
  const searchField = search ? (
    <UnifiedSearchInput
      inputRef={searchInput}
      placeholder={copy(browsingSource ? '在这份文档中搜索' : search)}
      showLeadingIcon={!browsingSource}
      maxLength={512}
      value={drafts[section]}
      onChange={(value) => {
        if (value) setDrafts({ ...drafts, [section]: value });
        else clearQuery();
      }}
      onSearch={submit}
    />
  ) : null;
  const errorTitle = copy(
    documentError ??
      (problem === 'console_graph_unavailable'
        ? '无法从控制台读取全图。请重试，或在连接设置中更换已失效的令牌。'
        : problem === 'console_grant_changed'
          ? '图谱授权已变更，请重新读取。'
          : unavailable
            ? '当前连接无法读取此内容'
            : '记忆库未能返回内容')
  );
  const retry = (
    <Button variant="outlined" onClick={() => void result.refetch()}>
      {copy('重试')}
    </Button>
  );
  return (
    <div className="library-browser">
      {(!inWorkspace || (!document && searchField)) && (
        <ListToolbar className="library-toolbar" actions={document ? undefined : searchField}>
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
        data-document={document ? true : undefined}
        role={inWorkspace ? undefined : 'tabpanel'}
        id={panelId}
        aria-labelledby={inWorkspace ? undefined : tabsId + '-' + section + '-tab'}
      >
        {section === 'experiences' ? (
          <LibraryExperienceWorkspace
            access={access}
            seed={seed}
            onCancelSeed={() => {
              setSeed(undefined);
              setSection('memories');
            }}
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
              </div>
            )}
            {showGraph && matches && !entity && (
              <div className="library-entity-results" aria-live="polite">
                <Results data={matches} query={query} withinDocument={false} open={selectEntity} />
              </div>
            )}
            {showGraph && graph && overview.isFetching && !fullGraph && (
              <p className="library-meta" role="status">
                {copy('正在补齐关系图谱…')}
              </p>
            )}
            {showGraph && (graph || neighborhood) && (
              <LibraryGraphOverview
                data={graph}
                selected={entity}
                onSelect={selectEntity}
                neighborhood={neighborhood}
                searchNodes={matches?.entities}
              />
            )}
            {document && (
              <header className="library-document-header">
                <div className="library-document-identity">
                  <IconButton
                    label={copy('返回文档目录')}
                    icon={<ArrowLeft size={18} aria-hidden />}
                    onClick={goBack}
                  />
                  <FileTypeIcon name={documentName(document.path)} size={24} />
                  <div>
                    <h2 ref={documentHeading} tabIndex={-1}>
                      {documentName(document.path)}
                    </h2>
                    <small>
                      {[
                        copy(document.path.startsWith('notes/') ? '笔记' : '上传文件'),
                        document.size >= 0 ? formatFileSize(document.size) : ''
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  </div>
                </div>
                {searchField && <div className="library-document-search">{searchField}</div>}
              </header>
            )}
            {document && !read ? (
              <MemoryLibraryDocument
                installationId={installationId}
                identity={identity}
                source={document.source}
                name={documentName(document.path)}
                access={access}
              />
            ) : (
              <div aria-live="polite" aria-busy={result.isFetching}>
                {document && query && (
                  <div className="library-document-results">
                    <h3 className="library-document-label">{copy('搜索结果')}</h3>
                    <Button
                      type="text"
                      size="small"
                      onClick={() => {
                        pendingFocus.current = 'document';
                        clearQuery();
                      }}
                    >
                      {copy('返回阅读')}
                    </Button>
                  </div>
                )}
                {result.isError ? (
                  document ? (
                    <StatusNotice tone="error" actions={retry}>
                      {errorTitle}
                    </StatusNotice>
                  ) : (
                    <ContentState
                      tone="error"
                      title={errorTitle}
                      actions={
                        <>
                          {retry}
                          {unavailable && onSettings && (
                            <Button type="link" onClick={onSettings}>
                              {copy('连接设置')}
                            </Button>
                          )}
                        </>
                      }
                    />
                  )
                ) : showGraph && !read && graph ? null : !read && section !== 'graph' ? (
                  <ContentState
                    title={copy(
                      section === 'memories' ? '输入关键词查找记忆' : '输入关键词查找文档片段'
                    )}
                  />
                ) : result.isPending ? (
                  <ContentState busy title={copy('正在读取内容…')} />
                ) : result.data.view === 'documents' ? (
                  <MemoryLibraryDocuments
                    items={result.data.items}
                    identity={identity}
                    installationId={installationId}
                    showIndex={!!access.documentIndex}
                    order={documentOrder}
                    onOrderChange={setDocumentOrder}
                    open={(id) => {
                      if (result.data.view !== 'documents') return;
                      setSelectedDocument(result.data.items.find((item) => item.source === id));
                      setDrafts({ ...drafts, passages: '' });
                      setQueries({ ...queries, passages: '' });
                      pendingFocus.current = 'document';
                    }}
                  />
                ) : result.data.view === 'memories' ? (
                  <MemoryLibraryMemories
                    key={JSON.stringify([identity, installationId, query, memoryOffset])}
                    data={result.data}
                    query={query}
                    offset={memoryOffset}
                    onPage={setMemoryOffset}
                    fromMemory={
                      access.createExperience && access.sections.includes('experiences')
                        ? (hit) => {
                            setSeed({ id: hit.id, content: hit.content });
                            setSection('experiences');
                          }
                        : undefined
                    }
                  />
                ) : result.data.view === 'neighbors' ||
                  result.data.view === 'graph' ||
                  result.data.view === 'entities' ? null : (
                  <Results
                    data={result.data}
                    query={query}
                    withinDocument={browsingSource}
                    open={selectEntity}
                  />
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

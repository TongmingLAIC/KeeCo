import { Users } from 'lucide-react';
import { MaterialsState, MaterialsHeadingTools } from './MaterialsCatalog';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { useHostFeature } from '../../shared/host/useHostFeature';
import { useAuth } from '@keeco/shared/auth';
import { useKnowledgeBases } from '@keeco/plugins/knowledge/client/hooks';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button, UnifiedSearchInput } from '@keeco/components/basic';
import { KnowledgeBaseDetail } from '@keeco/plugins/knowledge/client/KnowledgeBaseDetail';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { PersonalFilesBrowser } from './PersonalFilesBrowser';
import '../desktop/DesktopHome.css';
import { CompactFilesBrowser } from './CompactFilesBrowser';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import './WorkspaceAppPanels.css';
import { WidgetSections } from './WorkspacePanelPrimitives';

export type FilesSection = 'self' | 'tenant';
export const filesPanelHref = (section: FilesSection) => `/files?section=${section}`;

export function FilesPanel({
  section,
  onChange,
  onLocationChange
}: {
  section: FilesSection;
  onChange: (section: FilesSection) => void;
  onLocationChange?: (href: string) => void;
}) {
  useInterfaceLanguage();
  const signedIn = useAuth().status === 'authenticated';
  const navigation = (
    <WidgetSections
      label={interfaceCopy('资料范围')}
      className="os-files-sections"
      value={section}
      onChange={onChange}
      options={[
        { value: 'self', label: interfaceCopy('产物'), icon: spectrumIcons.document },
        { value: 'tenant', label: interfaceCopy('共享资料'), icon: spectrumIcons.team }
      ]}
    />
  );
  return (
    <CompactFilesBrowser
      signedIn={signedIn}
      section={section}
      navigation={navigation}
      onLocationChange={onLocationChange}
      scopeContent={section !== 'self' ? <FilesScopeResources section={section} /> : undefined}
    />
  );
}

export function FilesScopeResources({
  section,
  expanded = false
}: {
  section: FilesSection;
  expanded?: boolean;
}) {
  useInterfaceLanguage();
  if (section === 'self') return <PersonalFilesBrowser compact={!expanded} />;
  return <SharedKnowledgeBrowser key={section} scope={section} expanded={expanded} />;
}

function SharedKnowledgeBrowser({
  scope,
  expanded
}: {
  scope: 'tenant' | 'self';
  expanded: boolean;
}) {
  const { status } = useAuth();
  const knowledgeAvailable = useHostFeature('knowledge');
  // Bookmarked searches use the URL. Embedded panels keep their own search term.
  const [searchParams, setSearchParams] = useSearchParams();
  const [panelSearch, setPanelSearch] = useState('');
  const search = expanded ? (searchParams.get('q') ?? '') : panelSearch;
  const setSearch = (value: string) => {
    if (!expanded) {
      setPanelSearch(value);
      return;
    }
    const next = new URLSearchParams(searchParams);
    if (value) next.set('q', value);
    else next.delete('q');
    setSearchParams(next, { replace: true });
  };
  const [id, setId] = useState<string>();
  const knowledge = useKnowledgeBases(scope, {
    enabled: knowledgeAvailable && status === 'authenticated',
    retry: false
  });
  const items = !knowledgeAvailable || knowledge.error ? [] : (knowledge.data ?? []);
  const active = items.find((base) => base.id === id);
  const title = interfaceCopy(scope === 'tenant' ? '共享资料' : '个人资料');
  const searchField = (
    <UnifiedSearchInput
      aria-label={interfaceCopy(scope === 'tenant' ? '搜索共享资料' : '搜索个人资料')}
      placeholder={interfaceCopy(scope === 'tenant' ? '搜索共享资料' : '搜索个人资料')}
      value={search}
      onChange={setSearch}
      allowClear
    />
  );
  const error = knowledge.error
    ? interfaceCopy(
        [401, 403].includes(knowledge.error.status)
          ? '没有读取共享资料的权限'
          : '资料暂时无法加载，请刷新重试'
      )
    : undefined;
  const emptyText = interfaceCopy(
    !knowledgeAvailable ? '当前设备尚未接入团队知识库' : search ? '没有匹配的资料' : '暂无资料'
  );
  const rows = items
    .filter((base) => base.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    .map((base) => ({
      id: base.id,
      name: base.name,
      icon: <spectrumIcons.knowledge size={24} />,
      meta: [
        interfaceCopy('{{v0}} 篇文档', { v0: base.itemCount }),
        base.updatedAt ? new Date(base.updatedAt).toLocaleDateString(interfaceLocale()) : ''
      ]
        .filter(Boolean)
        .join(' · '),
      source: interfaceCopy(scope === 'tenant' ? '团队知识库' : '个人知识库'),
      type: interfaceCopy('知识库'),
      modified: base.updatedAt
        ? new Date(base.updatedAt).toLocaleDateString(interfaceLocale())
        : undefined,
      cells: { content: interfaceCopy('{{v0}} 篇文档', { v0: base.itemCount }) }
    }));
  const closeDetail = () => setId(undefined);
  const browser = (
    <DocumentBrowser
      compact={!expanded}
      browse
      chrome={!expanded}
      search={false}
      replaceList={false}
      label={title}
      items={rows}
      columns={['source', 'modified', 'content']}
      columnLabels={{ content: interfaceCopy('内容') }}
      onOpen={(item) => setId(item.id)}
      preview={
        active && {
          key: active.id,
          onReturn: closeDetail,
          content: (
            <KnowledgeBaseDetail
              backLabel={interfaceCopy('返回资料列表')}
              scope={scope}
              base={active}
              canManage={false}
              onBack={closeDetail}
              browseOnly
            />
          )
        }
      }
      loading={knowledge.isLoading}
      error={error}
      errorAction={
        <Button onClick={() => void knowledge.refetch()}>{interfaceCopy('重试')}</Button>
      }
      centerEmpty
      emptyText={emptyText}
      emptyContent={
        expanded &&
        knowledgeAvailable &&
        !search && (
          <MaterialsState
            icon={Users}
            title={interfaceCopy('还没有共享资料')}
            description={interfaceCopy('他人与你共享的资料会显示在这里。')}
          />
        )
      }
      emptyActions={
        knowledgeAvailable &&
        search && <Button onClick={() => setSearch('')}>{interfaceCopy('清除搜索')}</Button>
      }
    />
  );
  if (!expanded) {
    return (
      <div className="materials-panel">
        {searchField}
        {browser}
      </div>
    );
  }
  return (
    <div className="materials-library">
      {(items.length > 0 || search) && <MaterialsHeadingTools>{searchField}</MaterialsHeadingTools>}
      {browser}
    </div>
  );
}

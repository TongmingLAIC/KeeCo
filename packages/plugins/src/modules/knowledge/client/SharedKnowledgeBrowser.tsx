import { Users } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button, UnifiedSearchInput } from '@keeco/components/basic';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import {
  MaterialsState,
  MaterialsHeadingTools
} from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useKnowledgeBases } from './hooks';
import { KnowledgeBaseDetail } from './KnowledgeBaseDetail';

export default function SharedKnowledgeBrowser() {
  useInterfaceLanguage();
  const { status } = useAuth();
  const knowledgeAvailable = useHostFeature('knowledge');
  const [searchParams, setSearchParams] = useSearchParams();
  const search = searchParams.get('q') ?? '';
  const setSearch = (value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set('q', value);
    else next.delete('q');
    setSearchParams(next, { replace: true });
  };
  const [id, setId] = useState<string>();
  const knowledge = useKnowledgeBases('tenant', {
    enabled: knowledgeAvailable && status === 'authenticated',
    retry: false
  });
  const items = !knowledgeAvailable || knowledge.error ? [] : (knowledge.data ?? []);
  const active = items.find((base) => base.id === id);
  const title = interfaceCopy('共享资料');
  const searchField = (
    <UnifiedSearchInput
      aria-label={interfaceCopy('搜索共享资料')}
      placeholder={interfaceCopy('搜索共享资料')}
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
      source: interfaceCopy('团队知识库'),
      type: interfaceCopy('知识库'),
      modified: base.updatedAt
        ? new Date(base.updatedAt).toLocaleDateString(interfaceLocale())
        : undefined,
      cells: { content: interfaceCopy('{{v0}} 篇文档', { v0: base.itemCount }) }
    }));
  const closeDetail = () => setId(undefined);
  const browser = (
    <DocumentBrowser
      browse
      chrome={false}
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
              scope="tenant"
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
  return (
    <div className="materials-library">
      {(items.length > 0 || search) && <MaterialsHeadingTools>{searchField}</MaterialsHeadingTools>}
      {browser}
    </div>
  );
}

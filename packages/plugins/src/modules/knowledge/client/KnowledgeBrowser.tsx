import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';
import { useAuth } from '@keeco/shared/auth';
import { formatMaterialTime } from '@keeco/shared/domain/fileMetadata';
import { formatFullDateTime } from '@keeco/shared/domain';
import { baseStatusLabels, visibilityLabels } from './knowledgePresentation';
import { useKnowledgeBases } from './hooks';

import type { KnowledgeUIHost, KnowledgeSection } from './host';
export const knowledgeSections: KnowledgeSection[] = [
  {
    value: 'self',
    get label() {
      return interfaceCopy('我的知识库');
    },
    icon: spectrumIcons.knowledge
  },
  {
    value: 'tenant',
    get label() {
      return interfaceCopy('团队知识库');
    },
    icon: spectrumIcons.team
  }
];
export function KnowledgeEntries({
  items,
  layout,
  onOpen,
  renderAction
}: {
  items: KnowledgeBase[];
  layout: 'grid' | 'list';
  onOpen: (base: KnowledgeBase) => void;
  renderAction?: (base: KnowledgeBase) => React.ReactNode;
}) {
  useInterfaceLanguage();
  return (
    <div className="knowledge-entries" data-layout={layout}>
      {items.map((item) => (
        <article className="knowledge-entry" key={item.id}>
          <ControlButton
            className="knowledge-entry-open"
            htmlType="button"
            onClick={() => onOpen(item)}
          >
            <spectrumIcons.knowledge size={layout === 'grid' ? 48 : 24} />
            <span className="knowledge-entry-copy">
              <strong>{item.name}</strong>
              <small>
                {item.itemCount} {interfaceCopy(' 篇文档')}
                {item.updatedAt && (
                  <>
                    {' · '}
                    <time dateTime={item.updatedAt}>{formatMaterialTime(item.updatedAt)}</time>
                  </>
                )}
                {!item.enabled ? interfaceCopy(' · 已停用') : ''}
                {(item.status === 'provisioning' || item.status === 'failed') &&
                  // The desktop and compact details surface a provisioning/failed
                  // status; the catalog row must not present a failed base as
                  // healthy.
                  ` · ${baseStatusLabels[item.status]}`}
              </small>
            </span>
          </ControlButton>
          {renderAction && <div className="knowledge-entry-delete">{renderAction(item)}</div>}
        </article>
      ))}
    </div>
  );
}

export function CompactKnowledgePanel({
  onLocationChange,
  Frame: ResourceExplorer,
  LayoutSwitch: ExplorerLayoutSwitch,
  QueryMessage
}: KnowledgeUIHost & {
  onLocationChange: (href: string) => void;
}) {
  useInterfaceLanguage();
  const signedIn = useAuth().status === 'authenticated';
  const [scope, setScope] = useState<'self' | 'tenant'>('self');
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [selected, setSelected] = useState<KnowledgeBase>();
  const query = useKnowledgeBases(scope, { enabled: signedIn, retry: false });
  const href = `/knowledge?scope=${scope}&layout=${layout}${selected ? `&id=${encodeURIComponent(selected.id)}` : ''}`;
  useEffect(() => onLocationChange(href), [href, onLocationChange]);
  return (
    <ResourceExplorer
      compact
      title={interfaceCopy('知识库')}
      section={scope}
      sections={knowledgeSections}
      onChange={(next) => {
        setScope(next);
        setSelected(undefined);
      }}
      path={selected?.name}
      actions={<ExplorerLayoutSwitch value={layout} onChange={setLayout} />}
      footer={
        <>
          <span>
            {query.data?.length ?? 0} {interfaceCopy(' 个知识库')}
          </span>
          <Link to={href}>
            {selected ? interfaceCopy('查看文档') : interfaceCopy('管理知识库')}
          </Link>
        </>
      }
    >
      <QueryMessage
        signedIn={signedIn}
        loading={query.isLoading}
        error={query.error}
        retry={query.refetch}
        count={query.data?.length ?? 0}
        empty={interfaceCopy('把常用资料整理成知识库')}
      >
        {selected ? (
          <div className="compact-resource-detail">
            <ControlButton onClick={() => setSelected(undefined)}>
              {interfaceCopy('返回知识库')}
            </ControlButton>
            <h3>{selected.name}</h3>
            <p>{selected.description || interfaceCopy('这个知识库还没有描述。')}</p>
            <small>
              {selected.itemCount} {interfaceCopy(' 篇文档')}
              {!selected.enabled ? interfaceCopy(' · 已停用') : ''}
              {/* The desktop detail names 可见范围; the compact detail must not
                  drop who can see the base. */}
              {' · '}
              {visibilityLabels[selected.visibility] ?? selected.visibility}
            </small>
            {(selected.status === 'provisioning' || selected.status === 'failed') && (
              // The desktop header and mobile cover show a provisioning/failed
              // status tag; the compact detail must not read a failed base as
              // healthy.
              <small>
                {interfaceCopy('状态')} · {baseStatusLabels[selected.status]}
              </small>
            )}
            {selected.updatedAt && (
              // The desktop detail dates the base with 更新时间; the compact
              // detail must not drop when it last changed.
              <small>
                <time dateTime={selected.updatedAt}>
                  {interfaceCopy('更新于 {{time}}', {
                    time: formatFullDateTime(selected.updatedAt)
                  })}
                </time>
              </small>
            )}
            {selected.createdAt && (
              // The desktop detail shows 创建时间; the compact detail must not
              // drop when the base was created.
              <small>
                <time dateTime={selected.createdAt}>
                  {interfaceCopy('创建于 {{time}}', {
                    time: formatFullDateTime(selected.createdAt)
                  })}
                </time>
              </small>
            )}
          </div>
        ) : (
          <KnowledgeEntries items={query.data ?? []} layout={layout} onOpen={setSelected} />
        )}
      </QueryMessage>
    </ResourceExplorer>
  );
}

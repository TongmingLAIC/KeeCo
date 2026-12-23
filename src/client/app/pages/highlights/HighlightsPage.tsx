import { Star } from 'lucide-react';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';

import type { HighlightView } from '@keeco/contracts';
import { Button, ConfirmActionButton, UnifiedSearchInput } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  MaterialDetailHeader,
  MaterialsHeadingTools,
  MaterialsState
} from '../../workspace/MaterialsCatalog';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { formatMaterialTime } from '../../workspace/PersonalFilesBrowser';
import { dismissHighlight, listPersonalHighlights } from '../../../shared/api/highlights';
import { highlightSourcePath } from '../../session/HighlightsList';
import { HIGHLIGHTS_CHANGED_EVENT, highlightTypeLabels } from '../../session/highlightsShared';

function flagLabel(view: HighlightView): string {
  if (view.actor.isMe) return interfaceCopy('我标记的');
  if (view.actor.kind === 'system') return interfaceCopy('系统发现');
  return view.actor.name || interfaceCopy('我标记的');
}
function sourceLabel(view: HighlightView): string {
  if (view.source.label) return view.source.label;
  if (!view.source.available) return interfaceCopy('来源不可用');
  if (view.source.kind === 'memory_record') return interfaceCopy('记忆');
  return interfaceCopy('会话');
}

export default function HighlightsPage() {
  useInterfaceLanguage();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [term, setTerm] = useState('');
  const [selectedId, setSelectedId] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const changed = () => void queryClient.invalidateQueries({ queryKey: ['highlights'] });
    window.addEventListener(HIGHLIGHTS_CHANGED_EVENT, changed);
    return () => window.removeEventListener(HIGHLIGHTS_CHANGED_EVENT, changed);
  }, [queryClient]);
  const list = useInfiniteQuery({
    queryKey: ['highlights', { kind: 'personal' }, term],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      listPersonalHighlights({
        q: term || undefined,
        hidden: 'visible',
        status: 'active',
        cursor: pageParam ?? undefined,
        limit: 30
      }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false
  });
  const rows = list.data?.pages.flatMap((page) => page.highlights) ?? [];
  const emptyCatalog = list.isSuccess && !rows.length && !list.hasNextPage && !search && !term;
  const active = rows.find((view) => view.id === selectedId);
  async function unfavorite(id: string) {
    await dismissHighlight(id);
    setSelectedId(undefined);
    await list.refetch();
  }
  const items = rows.map((view) => ({
    id: view.id,
    name: view.title,
    icon: <spectrumIcons.favorite size={24} />,
    meta: [sourceLabel(view), formatMaterialTime(view.updatedAt), flagLabel(view)]
      .filter(Boolean)
      .join(' · '),
    type: interfaceCopy(highlightTypeLabels[view.type] ?? '引用'),
    source: sourceLabel(view),
    modified: formatMaterialTime(view.updatedAt),
    cells: { flag: flagLabel(view) }
  }));
  return (
    <div className="materials-library">
      {!emptyCatalog && (
        <MaterialsHeadingTools>
          <UnifiedSearchInput
            aria-label={interfaceCopy('搜索收藏夹')}
            placeholder={interfaceCopy('搜索收藏夹')}
            value={search}
            onChange={setSearch}
            allowClear
          />
        </MaterialsHeadingTools>
      )}
      <DocumentBrowser
        replaceList={false}
        preview={{
          key: active?.id,
          onReturn: () => setSelectedId(undefined),
          content: active && (
            <>
              <MaterialDetailHeader
                title={active.title}
                backLabel={interfaceCopy('返回收藏夹')}
                onBack={() => setSelectedId(undefined)}
                icon={<spectrumIcons.favorite size={48} />}
                meta={
                  <>
                    <span>{sourceLabel(active)}</span>
                    {active.createdAt !== active.updatedAt && (
                      <span>
                        {interfaceCopy('收藏于 {{time}}', {
                          time: formatMaterialTime(active.createdAt)
                        })}
                      </span>
                    )}
                    <span>{formatMaterialTime(active.updatedAt)}</span>
                    {active.currentStatus && <span>{active.currentStatus}</span>}
                    {active.pinnedForMe && <span>{interfaceCopy('已为我置顶')}</span>}
                    {active.featured && <span>{interfaceCopy('项目精选')}</span>}
                  </>
                }
              />
              <div className="materials-detail-body">
                {active.source.available ? (
                  <>
                    {active.excerptDrifted && (
                      <StatusNotice as="p" tone="warning" role="status">
                        {interfaceCopy('原文已变化，以上引用是收藏时的原文。')}
                      </StatusNotice>
                    )}
                    {active.excerpt && <p>{active.excerpt}</p>}
                    {active.note && active.note !== active.excerpt && (
                      <p className="materials-detail-note">{active.note}</p>
                    )}
                    {!active.excerpt && !active.note && active.reason && <p>{active.reason}</p>}
                    {Boolean(active.occurrence?.confirmation) && (
                      // The session list detail distinguishes a proposed decision
                      // from a human-confirmed one; the favorites detail must not
                      // read a proposal as settled.
                      <p>
                        {active.occurrence?.confirmation === 'human_confirmed'
                          ? interfaceCopy('确认依据来自人类消息')
                          : interfaceCopy('系统提议，尚未由人类确认')}
                      </p>
                    )}
                    {active.evidence && active.evidence.length > 1 && (
                      <Disclosure>
                        <Disclosure.Summary>
                          {interfaceCopy('查看观点形成依据（')}
                          {active.evidence.length}
                          {interfaceCopy(' 条）')}
                        </Disclosure.Summary>
                        {active.evidence.map((e) => (
                          <p key={e.itemId}>
                            {e.role === 'user_message'
                              ? interfaceCopy('用户')
                              : interfaceCopy('助手')}
                            ：{e.text}
                          </p>
                        ))}
                      </Disclosure>
                    )}
                  </>
                ) : (
                  <StatusNotice as="p" tone="warning" role="status">
                    {interfaceCopy('原内容已无法打开')}
                  </StatusNotice>
                )}
              </div>
              <div className="materials-detail-actions">
                {active.source.available && highlightSourcePath(active) && (
                  <Button type="primary" onClick={() => navigate(highlightSourcePath(active)!)}>
                    {interfaceCopy('打开来源')}
                  </Button>
                )}
                {active.canDismiss && (
                  <ConfirmActionButton
                    key={active.id}
                    variant="outlined"
                    confirmTitle={interfaceCopy('移出收藏夹？')}
                    confirmLabel={interfaceCopy('取消收藏')}
                    confirmContent={
                      <>
                        <p>{active.title}</p>
                        {interfaceCopy('移除后会保留原内容。')}
                      </>
                    }
                    describeError={(reason) =>
                      reason instanceof Error ? reason.message : interfaceCopy('操作失败，请重试')
                    }
                    onConfirm={() => unfavorite(active.id)}
                  >
                    {interfaceCopy('取消收藏')}
                  </ConfirmActionButton>
                )}
              </div>
            </>
          )
        }}
        chrome={false}
        label={interfaceCopy('收藏夹')}
        items={items}
        columns={['source', 'modified', 'flag']}
        columnLabels={{
          modified: interfaceCopy('最近更新'),
          flag: interfaceCopy('标记')
        }}
        onOpen={(item) => setSelectedId(item.id)}
        loading={list.isLoading}
        error={list.error instanceof Error ? list.error.message : undefined}
        centerEmpty
        emptyContent={
          emptyCatalog && (
            <MaterialsState
              icon={Star}
              title={interfaceCopy('还没有收藏的内容')}
              description={interfaceCopy('在会话中收藏的内容会显示在这里。')}
            />
          )
        }
        emptyText={interfaceCopy('没有匹配的收藏')}
        emptyActions={
          term && <Button onClick={() => setSearch('')}>{interfaceCopy('清除搜索')}</Button>
        }
        footer={
          list.error ? (
            <Button onClick={() => void list.refetch()}>{interfaceCopy('重试')}</Button>
          ) : list.hasNextPage ? (
            <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {interfaceCopy('加载更多')}
            </Button>
          ) : undefined
        }
      />
    </div>
  );
}

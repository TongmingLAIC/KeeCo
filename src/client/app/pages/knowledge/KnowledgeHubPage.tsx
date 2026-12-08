import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ArrowLeft } from 'lucide-react';
import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { App as AntdApp, Button, UnifiedSearchInput } from '@keeco/components/basic';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCan } from '@keeco/shared/auth';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';
import {
  useCreateKnowledgeBase,
  useKnowledgeBase,
  useKnowledgeBases
} from '@keeco/plugins/knowledge/client/hooks';
import { KnowledgeBaseDetail } from '@keeco/plugins/knowledge/client/KnowledgeBaseDetail';
import {
  KnowledgeBaseFormModal,
  type KnowledgeBaseFormValues
} from '@keeco/plugins/knowledge/client/KnowledgeBaseFormModal';
import { useHostFeature } from '../../../shared/host/useHostFeature';
import { useFileReadOnlyPresentation } from '../../../shared/hooks/useFileReadOnlyPresentation';
import { MaterialsHeadingTools } from '../../workspace/MaterialsCatalog';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { formatMaterialTime } from '../../workspace/PersonalFilesBrowser';

type ScopedBase = { base: KnowledgeBase; scope: 'self' | 'tenant' };

export default function KnowledgeHubPage() {
  useInterfaceLanguage();
  const { message } = AntdApp.useApp();
  const signedIn = useSignedIn();
  const knowledgeAvailable = useHostFeature('knowledge');
  const canManageContent = useCan('workspace.content.manage');
  const readOnly = useFileReadOnlyPresentation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);

  const enabled = knowledgeAvailable && signedIn;
  const tenantQuery = useKnowledgeBases('tenant', { enabled, retry: false });
  const selfQuery = useKnowledgeBases('self', { enabled, retry: false });
  const createMutation = useCreateKnowledgeBase('self');

  const listed: ScopedBase[] = !enabled
    ? []
    : [
        ...(tenantQuery.data ?? []).map((base) => ({ base, scope: 'tenant' as const })),
        ...(selfQuery.data ?? []).map((base) => ({ base, scope: 'self' as const }))
      ];
  const loading = tenantQuery.isLoading || selfQuery.isLoading;
  const failures = [tenantQuery, selfQuery].filter((query) => query.error);
  const error = failures.length === 2 ? failures[1].error : undefined;
  const partialFailure = failures.length === 1;
  const errorText = error
    ? interfaceCopy(
        [401, 403].includes(error.status)
          ? '没有读取共享资料的权限'
          : '资料暂时无法加载，请刷新重试'
      )
    : undefined;

  const activeId = searchParams.get('id')?.trim() ?? '';
  const detailScope = searchParams.get('scope') === 'tenant' ? 'tenant' : 'self';
  const listedActive = listed.find((row) => row.base.id === activeId);
  const detailQuery = useKnowledgeBase(detailScope, activeId, {
    enabled: enabled && Boolean(activeId) && !listedActive
  });
  const active: ScopedBase | undefined =
    listedActive ?? (detailQuery.data ? { base: detailQuery.data, scope: detailScope } : undefined);
  const canManageActive = !readOnly && (active?.scope === 'tenant' ? canManageContent : signedIn);

  function openDetail(id: string) {
    const next = new URLSearchParams(searchParams);
    next.set('id', id);
    setSearchParams(next, { replace: true });
  }
  function closeDetail() {
    const next = new URLSearchParams(searchParams);
    next.delete('id');
    next.delete('documentId');
    setSearchParams(next, { replace: true });
  }
  async function submitCreate(values: KnowledgeBaseFormValues) {
    setCreateSubmitting(true);
    try {
      await createMutation.mutateAsync({
        name: values.name,
        description: values.description,
        kind: 'vector',
        visibility: 'private'
      });
      message.success(interfaceCopy('知识库已创建'));
      setCreateOpen(false);
    } catch (reason) {
      message.error(reason instanceof Error ? reason.message : interfaceCopy('保存失败'));
    } finally {
      setCreateSubmitting(false);
    }
  }

  if (!signedIn) {
    return (
      <div className="materials-library">
        <GuestAccessEmpty description={interfaceCopy('登录后查看知识库')} />
      </div>
    );
  }

  const items = listed
    .filter(({ base }) =>
      [base.name, base.description]
        .join(' ')
        .toLocaleLowerCase()
        .includes(search.trim().toLocaleLowerCase())
    )
    .sort((a, b) => (b.base.updatedAt ?? '').localeCompare(a.base.updatedAt ?? ''))
    .map(({ base, scope }) => ({
      id: base.id,
      name: base.name,
      icon: <spectrumIcons.knowledge size={24} />,
      meta: [
        interfaceCopy(scope === 'tenant' ? '团队知识库' : '个人知识库'),
        base.updatedAt ? formatMaterialTime(base.updatedAt) : '',
        interfaceCopy('{{v0}} 份', { v0: base.itemCount })
      ]
        .filter(Boolean)
        .join(' · '),
      type: interfaceCopy(scope === 'tenant' ? '团队知识库' : '个人知识库'),
      source: interfaceCopy(scope === 'tenant' ? '团队知识库' : '我的知识库'),
      modified: base.updatedAt ? formatMaterialTime(base.updatedAt) : undefined,
      cells: { content: interfaceCopy('{{v0}} 份', { v0: base.itemCount }) }
    }));

  const emptyCatalog = !activeId && !search && !loading && !failures.length && !listed.length;
  const createButton = knowledgeAvailable && !readOnly && (
    <Button type="primary" onClick={() => setCreateOpen(true)}>
      {interfaceCopy('新建知识库')}
    </Button>
  );
  return (
    <div className="materials-library" data-empty-catalog={emptyCatalog || undefined}>
      {!emptyCatalog && (
        <MaterialsHeadingTools>
          <UnifiedSearchInput
            aria-label={interfaceCopy('搜索知识库')}
            placeholder={interfaceCopy('搜索知识库')}
            value={search}
            onChange={setSearch}
            allowClear
          />
          {createButton}
        </MaterialsHeadingTools>
      )}
      <DocumentBrowser
        replaceList={false}
        preview={{
          key: activeId,
          onReturn: closeDetail,
          content: active ? (
            <KnowledgeBaseDetail
              scope={active.scope}
              base={active.base}
              canManage={canManageActive}
              browseOnly={readOnly}
              documentId={searchParams.get('documentId')?.trim() || undefined}
              onBack={closeDetail}
            />
          ) : activeId && !loading && !detailQuery.isLoading ? (
            <>
              <Button type="text" icon={<ArrowLeft size={16} />} onClick={closeDetail}>
                {interfaceCopy('返回知识库')}
              </Button>
              <StatusNotice as="p" tone="warning" role="alert">
                {interfaceCopy('知识库不存在或无权访问')}
              </StatusNotice>
            </>
          ) : undefined
        }}
        chrome={false}
        label={interfaceCopy('知识库')}
        items={items}
        columns={['source', 'modified', 'content']}
        columnLabels={{
          modified: interfaceCopy('最近更新'),
          content: interfaceCopy('内容')
        }}
        onOpen={(item) => openDetail(item.id)}
        loading={loading}
        error={errorText}
        centerEmpty
        emptyActions={
          search ? (
            <Button onClick={() => setSearch('')}>{interfaceCopy('清除搜索')}</Button>
          ) : (
            emptyCatalog && createButton
          )
        }
        emptyText={interfaceCopy(
          !knowledgeAvailable
            ? '当前设备尚未接入团队知识库'
            : search
              ? '没有匹配的知识库'
              : '暂无知识库'
        )}
        footer={
          partialFailure || errorText ? (
            <StatusNotice as="span" tone="error" role="status">
              {partialFailure && interfaceCopy('部分知识库暂时无法加载')}{' '}
              <Button
                onClick={() => {
                  void tenantQuery.refetch();
                  void selfQuery.refetch();
                }}
              >
                {interfaceCopy('重试')}
              </Button>
            </StatusNotice>
          ) : undefined
        }
      />
      <KnowledgeBaseFormModal
        open={createOpen}
        editing={null}
        submitting={createSubmitting}
        onClose={() => setCreateOpen(false)}
        onSubmit={(values) => void submitCreate(values)}
      />
    </div>
  );
}

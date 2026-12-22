import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ArrowLeft, BookOpen, LockKeyhole } from 'lucide-react';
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
import { baseStatusLabels } from '@keeco/plugins/knowledge/client';
import {
  KnowledgeBaseFormModal,
  type KnowledgeBaseFormValues
} from '@keeco/plugins/knowledge/client/KnowledgeBaseFormModal';
import { useHostFeature } from '../../../shared/host/useHostFeature';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { MobileKnowledge } from './MobileKnowledge';
import { useFileReadOnlyPresentation } from '../../../shared/hooks/useFileReadOnlyPresentation';
import { MaterialsHeadingTools, MaterialsState } from '../../workspace/MaterialsCatalog';
import { DocumentBrowser } from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { formatMaterialTime } from '../../workspace/PersonalFilesBrowser';

type ScopedBase = { base: KnowledgeBase; scope: 'self' | 'tenant' };

export default function KnowledgeHubPage() {
  useInterfaceLanguage();
  const { message } = AntdApp.useApp();
  const signedIn = useSignedIn();
  const native = hostCapability('mobileRuntime');
  const knowledgeAvailable = useHostFeature('knowledge') && !native;
  const canManageContent = useCan('workspace.content.manage');
  const readOnly = useFileReadOnlyPresentation();
  const mobile = useMobileForm() || native;
  const [searchParams, setSearchParams] = useSearchParams();
  const [localSearch, setLocalSearch] = useState('');
  const search = native ? (searchParams.get('q') ?? '').slice(0, 200) : localSearch;
  const setSearch = (query: string) => {
    if (!native) return setLocalSearch(query);
    const params = new URLSearchParams(searchParams);
    if (query) params.set('q', query);
    else params.delete('q');
    setSearchParams(params, { replace: true });
  };
  const [createOpen, setCreateOpen] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);

  const enabled = knowledgeAvailable && signedIn;
  const tenantQuery = useKnowledgeBases('tenant', { enabled, retry: false });
  const selfQuery = useKnowledgeBases('self', { enabled, retry: false });
  const createMutation = useCreateKnowledgeBase('self');
  const createShared = useCreateKnowledgeBase('tenant');
  const writable = enabled && (!readOnly || (mobile && hostCapability('fileEditing')));
  const allowSharedCreation =
    writable && canManageContent && !!tenantQuery.data && !tenantQuery.error;

  const listed: ScopedBase[] = !enabled
    ? []
    : [
        ...(tenantQuery.error ? [] : (tenantQuery.data ?? [])).map((base) => ({
          base,
          scope: 'tenant' as const
        })),
        ...(selfQuery.error ? [] : (selfQuery.data ?? [])).map((base) => ({
          base,
          scope: 'self' as const
        }))
      ];
  const loading = enabled && (tenantQuery.isLoading || selfQuery.isLoading);
  const failures = [tenantQuery, selfQuery].filter((query) => enabled && query.error);
  const partialFailure = failures.length === 1;
  const denied = failures.length > 0 && failures.every((query) => query.error?.status === 403);
  const deniedTitle = interfaceCopy('无权读取知识库');
  const deniedHint = interfaceCopy('请联系知识库所有者确认访问权限。');
  const deniedScope =
    partialFailure && denied
      ? interfaceCopy(tenantQuery.error ? '团队知识库' : '个人知识库')
      : undefined;
  const errorText =
    failures.length === 2 && !denied
      ? interfaceCopy(
          failures.every((query) => query.error?.status === 401)
            ? '没有读取共享资料的权限'
            : '资料暂时无法加载，请刷新重试'
        )
      : undefined;

  const activeId = searchParams.get('id')?.trim() ?? '';
  const detailScope = searchParams.get('scope') === 'tenant' ? 'tenant' : 'self';
  const listedActive = listed.find(
    (row) => row.base.id === activeId && (!searchParams.has('scope') || row.scope === detailScope)
  );
  const detailQuery = useKnowledgeBase(detailScope, activeId, {
    enabled: enabled && Boolean(activeId) && !listedActive
  });
  const detailDenied = !listedActive && detailQuery.error?.status === 403;
  const active: ScopedBase | undefined =
    listedActive ??
    (enabled && detailQuery.data && !detailQuery.error
      ? { base: detailQuery.data, scope: detailScope }
      : undefined);
  const canManageActive =
    writable &&
    (active?.scope === 'tenant' ? canManageContent && !tenantQuery.error : !selfQuery.error);

  function openDetail(id: string, scope: 'tenant' | 'self') {
    const next = new URLSearchParams(searchParams);
    next.set('id', id);
    next.set('scope', scope);
    next.delete('documentId');
    setSearchParams(next, { replace: true });
  }
  function closeDetail() {
    const next = new URLSearchParams(searchParams);
    next.delete('id');
    next.delete('scope');
    next.delete('documentId');
    setSearchParams(next, { replace: true });
  }
  async function submitCreate(values: KnowledgeBaseFormValues) {
    const shared = values.visibility === 'tenant';
    if (!writable || (shared ? !allowSharedCreation : selfQuery.error?.status === 403)) {
      message.error(interfaceCopy('无权读取知识库'));
      return;
    }
    setCreateSubmitting(true);
    try {
      const created = await (shared ? createShared : createMutation).mutateAsync({
        name: values.name,
        description: values.description,
        kind: 'vector',
        visibility: shared ? 'tenant' : 'private'
      });
      message.success(interfaceCopy('知识库已创建'));
      setCreateOpen(false);
      setSearch('');
      setSearchParams({ id: created.id, scope: shared ? 'tenant' : 'self' });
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
    .map(({ base, scope }) => {
      // A base can be enabled yet still provisioning or failed; the detail
      // header and the catalog row surface that status, so the merged listing
      // must not read a failed base as healthy by leaving only the count.
      const nonReady =
        base.status === 'provisioning' || base.status === 'failed'
          ? (baseStatusLabels[base.status] ?? base.status)
          : '';
      return {
        id: scope + ':' + base.id,
        baseId: base.id,
        scope,
        name: base.name,
        icon: <spectrumIcons.knowledge size={24} />,
        meta: [
          interfaceCopy(scope === 'tenant' ? '团队知识库' : '个人知识库'),
          base.updatedAt ? formatMaterialTime(base.updatedAt) : '',
          interfaceCopy('{{v0}} 份', { v0: base.itemCount }),
          base.enabled ? '' : interfaceCopy('已停用'),
          nonReady
        ]
          .filter(Boolean)
          .join(' · '),
        type: interfaceCopy(scope === 'tenant' ? '团队知识库' : '个人知识库'),
        source: interfaceCopy(scope === 'tenant' ? '团队知识库' : '我的知识库'),
        modified: base.updatedAt ? formatMaterialTime(base.updatedAt) : undefined,
        cells: {
          // The detail and the compact preview mark a disabled base with 已停用;
          // the desktop listing's content cell must not omit the state either.
          content: [
            interfaceCopy('{{v0}} 份', { v0: base.itemCount }),
            base.enabled ? '' : interfaceCopy('已停用'),
            nonReady
          ]
            .filter(Boolean)
            .join(' · ')
        }
      };
    });

  const emptyCatalog = !activeId && !search && !loading && !failures.length && !listed.length;
  const denialOnly = denied && !listed.length && !activeId;
  const retry = (
    <Button
      onClick={() => {
        for (const query of failures) void query.refetch();
      }}
    >
      {interfaceCopy('重试')}
    </Button>
  );
  const createButton = writable && selfQuery.error?.status !== 403 && (
    <Button type={mobile ? 'text' : 'primary'} onClick={() => setCreateOpen(true)}>
      {interfaceCopy('新建知识库')}
    </Button>
  );
  const modal = (
    <KnowledgeBaseFormModal
      open={createOpen && writable}
      editing={null}
      allowSharedCreation={allowSharedCreation}
      submitting={createSubmitting}
      onClose={() => setCreateOpen(false)}
      onSubmit={(values) => void submitCreate(values)}
    />
  );
  if (mobile && activeId && knowledgeAvailable) {
    if (active)
      return (
        <div className="mobile-knowledge-detail">
          <KnowledgeBaseDetail
            key={active.scope + ':' + active.base.id}
            scope={active.scope}
            base={active.base}
            canManage={canManageActive}
            documentId={searchParams.get('documentId')?.trim() || undefined}
            onBack={closeDetail}
          />
        </div>
      );
    return (
      <MaterialsState
        icon={detailDenied ? LockKeyhole : BookOpen}
        warning={!detailQuery.isLoading && !loading}
        title={
          detailDenied
            ? deniedTitle
            : loading || detailQuery.isLoading
              ? interfaceCopy('正在读取资料…')
              : interfaceCopy('知识库不存在或无权访问')
        }
        {...(detailDenied && { description: deniedHint })}
        actions={
          <>
            <Button onClick={closeDetail}>{interfaceCopy('返回知识库')}</Button>
            {detailQuery.error && (
              <Button onClick={() => void detailQuery.refetch()}>{interfaceCopy('重试')}</Button>
            )}
          </>
        }
      />
    );
  }
  if (mobile) {
    return (
      <>
        <MobileKnowledge
          search={search}
          onSearch={setSearch}
          entries={items}
          available={knowledgeAvailable}
          loading={loading}
          onOpen={openDetail}
          create={createButton}
          failure={
            failures.length > 0 && (
              <StatusNotice as="div" tone="error" role="status">
                {denied
                  ? [deniedScope, deniedTitle, deniedHint].filter(Boolean).join(' · ')
                  : (errorText ?? interfaceCopy('部分知识库暂时无法加载'))}{' '}
                {retry}
              </StatusNotice>
            )
          }
        />
        {modal}
      </>
    );
  }
  return (
    <div className="materials-library">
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
          ) : activeId && detailDenied ? (
            <MaterialsState
              warning
              icon={LockKeyhole}
              title={deniedTitle}
              description={deniedHint}
              actions={
                <Button type="primary" onClick={closeDetail}>
                  {interfaceCopy('返回知识库')}
                </Button>
              }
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
        onOpen={(item) => openDetail(item.baseId, item.scope)}
        loading={loading}
        error={errorText}
        centerEmpty
        emptyContent={
          denialOnly ? (
            <MaterialsState
              warning
              icon={LockKeyhole}
              title={deniedScope ? deniedScope + ' · ' + deniedTitle : deniedTitle}
              description={deniedHint}
              actions={retry}
            />
          ) : (
            emptyCatalog &&
            knowledgeAvailable && (
              <MaterialsState
                icon={BookOpen}
                title={interfaceCopy('暂无知识库')}
                actions={createButton}
              />
            )
          )
        }
        emptyActions={
          search && <Button onClick={() => setSearch('')}>{interfaceCopy('清除搜索')}</Button>
        }
        emptyText={interfaceCopy(
          !knowledgeAvailable
            ? '当前设备尚未接入团队知识库'
            : search
              ? '没有匹配的知识库'
              : '暂无知识库'
        )}
        footer={
          failures.length && !denialOnly ? (
            <StatusNotice as="span" tone="error" role="status">
              {denied ? (
                <>
                  {deniedScope && deniedScope + ' · '}
                  {deniedTitle} · {deniedHint}
                </>
              ) : (
                partialFailure && interfaceCopy('部分知识库暂时无法加载')
              )}{' '}
              {retry}
            </StatusNotice>
          ) : undefined
        }
      />
      {modal}
    </div>
  );
}

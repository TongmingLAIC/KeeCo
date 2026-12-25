import './MemoryPage.css';
import { Building2, Globe, Layers } from 'lucide-react';
import { MaterialsState } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { useCallback, useId, useRef } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { type UseQueryResult, useQueryClient } from '@tanstack/react-query';
import { Button } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic/ContentState';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import type { MemoryScope, MemoryScopeView, SaveProjectMemory } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import { scopedMemoryApi } from '@keeco/plugins/memory/client/api/scopedMemory';
import {
  memoryKindLabel,
  memoryScopeHref,
  pluginMemoryScopeHref,
  scopedMemorySections
} from '@keeco/plugins/memory/client/sections';
import {
  MemoryDocument,
  type MemoryDocumentBlocks
} from '@keeco/plugins/memory/client/MemoryDocument';
import { MemoryRecallPreview } from '@keeco/plugins/memory/client/MemoryRecallPreview';

function ScopedDocument<Draft extends { remove?: boolean }>({
  blocks,
  scope,
  label,
  readOnly,
  onBack
}: {
  blocks?: MemoryDocumentBlocks<Draft> | undefined;
  scope: MemoryScopeView;
  label: string;
  readOnly: boolean;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const { kind, id } = scope;
  const read = useCallback(
    () =>
      queryClient.fetchQuery({
        queryKey: ['memory-document', kind, id],
        staleTime: 0,
        queryFn: ({ signal }) => scopedMemoryApi.read({ kind, id }, { signal })
      }),
    [queryClient, kind, id]
  );
  const write = useCallback(
    async (input: SaveProjectMemory & { private: boolean }) => {
      const result = await scopedMemoryApi.save({
        ...input,
        scope: { kind, id }
      });
      await queryClient.invalidateQueries({ queryKey: ['memory-document', kind, id] });
      return result;
    },
    [queryClient, kind, id]
  );
  return (
    <MemoryDocument
      blocks={blocks}
      label={label}
      ownerLabel={scope.kind === 'personal' || scope.kind === 'global' ? undefined : scope.label}
      onBack={onBack}
      actions={<MemoryRecallPreview scopes={[scope]} />}
      active={scope.writable && !readOnly}
      scope={scope}
      read={read}
      write={write}
    />
  );
}

function isMemoryScope(value: string): value is MemoryScope {
  return scopedMemorySections.some((item) => item.value === value);
}

export default function MemoryPage<Draft extends { remove?: boolean }>({
  blocks,
  href,
  inPlugin,
  scopes
}: {
  blocks?: MemoryDocumentBlocks<Draft>;
  href?: typeof memoryScopeHref;
  inPlugin: boolean;
  scopes: UseQueryResult<MemoryScopeView[]>;
}) {
  useInterfaceLanguage();
  const signedIn = useSignedIn();
  const readOnly = useFileReadOnlyPresentation();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const id = useId();
  const lastOpened = useRef('');
  const section = scopedMemorySections.find((item) => item.value === params.get('section'));
  const scopeId = params.get('scope');
  const available = scopes.data ?? [];
  const kinds = scopedMemorySections.filter(
    (kind) => kind === section || available.some((item) => item.kind === kind.value)
  );
  const cards = kinds
    .filter((item) => !section || section === item)
    .flatMap((item) =>
      available.filter((owner) => owner.kind === item.value).map((owner) => ({ owner, item }))
    );
  const scope = available.find((item) => item.kind === section?.value && item.id === scopeId);
  const scopeHref = href ?? (inPlugin ? pluginMemoryScopeHref : memoryScopeHref);
  function returnToList() {
    if (location.state?.fromMemoryCatalog) navigate(-1);
    else navigate(scopeHref(section?.value), { replace: true });
  }
  const empty =
    section?.value === 'agent'
      ? '暂无智能体'
      : section?.value === 'project'
        ? '暂无项目'
        : '暂无记忆';
  return (
    <div className="materials-library memory-workspace">
      {!signedIn ? (
        <GuestAccessEmpty description={interfaceCopy('登录后查看记忆')} />
      ) : scopes.isError ? (
        <ContentState
          layout="fill"
          tone="error"
          title={interfaceCopy('记忆暂时无法加载，请刷新重试')}
          actions={
            <Button type="primary" onClick={() => void scopes.refetch()}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : scopes.isLoading ? (
        <ContentState layout="fill" busy title={interfaceCopy('正在读取记忆')} />
      ) : scopeId !== null ? (
        scope && section ? (
          <ScopedDocument
            blocks={blocks}
            key={scope.kind + '/' + scope.id}
            scope={scope}
            label={section.label}
            readOnly={readOnly}
            onBack={returnToList}
          />
        ) : (
          <ContentState
            layout="fill"
            title={interfaceCopy('当前记忆范围不可用')}
            actions={<Button onClick={returnToList}>{interfaceCopy('返回列表')}</Button>}
          />
        )
      ) : (
        <div className="memory-catalog">
          {/* Scope selector (全部/个人/项目…) for the list state only; detail
              views carry their scope in the context row instead. */}
          {kinds.length > 0 && (
            <div
              className="tm-option-pills keeco-toolbar-options"
              role="group"
              aria-label={interfaceCopy('记忆范围')}
            >
              {[
                { value: '', label: interfaceCopy('全部记忆') },
                ...kinds.map((item) => ({ value: item.value, label: item.label }))
              ].map(({ value, label }) => (
                <Button
                  key={value || 'all'}
                  aria-pressed={(section?.value ?? '') === value}
                  onClick={() =>
                    navigate(scopeHref(isMemoryScope(value) ? value : undefined), {
                      state: location.state
                    })
                  }
                >
                  {label}
                </Button>
              ))}
            </div>
          )}
          {cards.length === 0 ? (
            section?.value === 'team' ? (
              <MaterialsState
                icon={Building2}
                title={interfaceCopy('尚未加入团队')}
                description={interfaceCopy('加入团队后，可在此查看获准使用的团队记忆。')}
              />
            ) : section?.value === 'global' ? (
              <MaterialsState
                icon={Globe}
                title={interfaceCopy('暂无全局记忆')}
                description={interfaceCopy('这里仅列出标记为全局范围的记忆。')}
              />
            ) : (
              <MaterialsState icon={Layers} title={interfaceCopy(empty)} />
            )
          ) : (
            <section className="memory-scope-list" aria-label={interfaceCopy('记忆空间')}>
              {cards.map(({ owner, item }) => {
                const key = owner.kind + '/' + owner.id;
                const name =
                  owner.kind === 'personal' || owner.kind === 'global' ? item.label : owner.label;
                const labelId = id + key;
                return (
                  <Link
                    key={key}
                    className="memory-scope-link"
                    to={scopeHref(owner.kind, owner.id)}
                    state={{ ...location.state, fromMemoryCatalog: true }}
                    aria-labelledby={labelId}
                    aria-describedby={labelId + '-meta'}
                    ref={(node) => {
                      if (node && lastOpened.current === key) {
                        node.focus();
                        lastOpened.current = '';
                      }
                    }}
                    onClick={(event) => {
                      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
                        lastOpened.current = key;
                    }}
                  >
                    <span className="memory-scope-icon">
                      <Layers size={22} strokeWidth={1.6} aria-hidden />
                    </span>
                    <span className="memory-card-copy">
                      <strong id={labelId}>{name}</strong>
                      {owner.label !== name ? owner.label : item.label !== name ? item.label : null}
                    </span>
                    <span id={labelId + '-meta'} className="memory-scope-meta">
                      <span>{memoryKindLabel(owner.kind)}</span>
                      <span>{interfaceCopy(owner.writable && !readOnly ? '可编辑' : '只读')}</span>
                    </span>
                  </Link>
                );
              })}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

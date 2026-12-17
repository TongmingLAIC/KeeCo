import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { withHostFeature } from '@keeco/components/advanced/HostFeatureBoundary';
import { useMarketDetailBack } from '@keeco/components/advanced/market/MarketDetailBack';
import { useDeferredValue, useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Users, ChevronRight } from 'lucide-react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Button,
  Input,
  Modal,
  ProductStatus,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { ListRow, ListToolbar, PageHeader, ProPageContainer } from '@keeco/components/advanced';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { personalContactsApi } from '@keeco/plugins/directory/client/api/personalContacts';
import {
  type PersonalContact,
  type PersonalContactFields
} from '@keeco/shared/api/types/personalContacts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './PersonalContactsPage.css';

const blank = (): PersonalContactFields => ({ name: '', email: '', phone: '', notes: '' });
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : interfaceCopy('操作失败，请重试。');
const denied = (error: unknown) =>
  [401, 403].includes(Number((error as { status?: number } | null)?.status));

function PersonalContactsPage() {
  useInterfaceLanguage();
  const { user } = useAuth();
  const ownerId = authSubjectId(user);
  const cache = useQueryClient();
  const navigate = useNavigate();
  const { state } = useLocation();
  const mobile = useMobileForm();
  const back = useMarketDetailBack(() => navigate('/'), interfaceCopy('返回首页'));
  const [params, setParams] = useSearchParams();
  const routeSearch = params.get('q') ?? '';
  const [search, setSearch] = useState(routeSearch);
  const writtenSearch = useRef(routeSearch);
  useEffect(() => {
    if (routeSearch !== writtenSearch.current) {
      writtenSearch.current = routeSearch;
      setSearch(routeSearch);
    }
  }, [routeSearch]);
  const filter = useDeferredValue(search);
  const [editor, setEditor] = useState<PersonalContact | 'new' | null>(null);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const [draft, setDraft] = useState(blank);
  const [commandKey, setCommandKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState('');
  const acting = useRef(false);
  const query = useInfiniteQuery({
    queryKey: ['personal-contacts', ownerId, filter],
    enabled: !!ownerId,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      try {
        return await personalContactsApi.list(filter, pageParam, signal);
      } catch (failure) {
        if (denied(failure))
          cache.setQueriesData(
            { queryKey: ['personal-contacts', ownerId] },
            { pages: [], pageParams: [] }
          );
        throw failure;
      }
    },
    getNextPageParam: (page) => page.nextCursor,
    retry: false
  });
  useEffect(() => {
    setEditor(null);
    setDraft(blank());
    setError('');
  }, [ownerId]);
  useEffect(() => {
    if (denied(query.error) && editor !== 'new') {
      setEditor(null);
      setDraft(blank());
    }
  }, [query.error, editor]);
  useEffect(() => {
    let current = true;
    const refreshAuthority = () => {
      void (async () => {
        const prefix = { queryKey: ['personal-contacts', ownerId] };
        await cache.cancelQueries(prefix);
        if (!current) return;
        cache.setQueriesData(prefix, { pages: [], pageParams: [] });
        if (editorRef.current !== 'new') {
          setEditor(null);
          setDraft(blank());
        }
        await cache.invalidateQueries(prefix);
      })();
    };
    window.addEventListener('keeco:authorizations-changed', refreshAuthority);
    return () => {
      current = false;
      window.removeEventListener('keeco:authorizations-changed', refreshAuthority);
    };
  }, [cache, ownerId]);
  const open = (contact: PersonalContact | 'new') => {
    setDraft(
      contact === 'new'
        ? blank()
        : { name: contact.name, email: contact.email, phone: contact.phone, notes: contact.notes }
    );
    setEditor(contact);
    setCommandKey(createClientIdempotencyKey('contact.create'));
    setConfirmRemove(false);
    setError('');
  };
  const change = (field: keyof PersonalContactFields, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setCommandKey(createClientIdempotencyKey('contact.create'));
  };
  const cancel = () => {
    if (saving) return;
    if (confirmRemove) setConfirmRemove(false);
    else setEditor(null);
  };
  const save = async (remove = false) => {
    if (!editor || acting.current) return;
    acting.current = true;
    setSaving(true);
    setError('');
    try {
      if (remove && editor !== 'new') await personalContactsApi.remove(editor.id, editor.revision);
      else if (editor === 'new') await personalContactsApi.create({ ...draft, commandKey });
      else
        await personalContactsApi.update(editor.id, {
          ...draft,
          expectedRevision: editor.revision
        });
      setEditor(null);
      setDraft(blank());
      await cache.invalidateQueries({ queryKey: ['personal-contacts', ownerId] });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      acting.current = false;
      setSaving(false);
    }
  };
  const items = denied(query.error)
    ? []
    : (query.data?.pages.flatMap((page) => page.contacts) ?? []);
  const empty = Boolean(ownerId) && !query.isPending && !query.isError && !items.length;
  const showEmptyCreate = empty && !filter;
  return (
    <ProPageContainer className="personal-contacts-page" scrollable>
      <PageHeader
        title={interfaceCopy('我的联系人')}
        back={back}
        primaryAction={
          !showEmptyCreate && (
            <Button
              type="primary"
              mobileAction={mobile ? 'primary' : undefined}
              disabled={!ownerId}
              onClick={() => open('new')}
            >
              {interfaceCopy('新建联系人')}
            </Button>
          )
        }
      />
      <ListToolbar
        actions={
          <Button type="text" loading={query.isFetching} onClick={() => void query.refetch()}>
            {interfaceCopy('刷新')}
          </Button>
        }
      >
        <UnifiedSearchInput
          presentation={mobile ? 'mobile' : 'default'}
          aria-label={interfaceCopy('搜索联系人')}
          placeholder={interfaceCopy('搜索姓名、邮箱或电话')}
          allowClear
          value={search}
          onChange={(event) => {
            const next = new URLSearchParams(params);
            const value = event;
            setSearch(value);
            writtenSearch.current = value;
            if (value) next.set('q', value);
            else next.delete('q');
            setParams(next, { replace: true, state });
          }}
        />
      </ListToolbar>
      {!ownerId ? (
        <ProductStatus
          domain="load"
          value="failed"
          title={interfaceCopy('身份暂不可用')}
          layout="section"
        />
      ) : query.isPending ? (
        <ProductStatus domain="load" value="loading" layout="section" />
      ) : null}
      {query.isError && (
        <Alert
          type="error"
          title={interfaceCopy('联系人读取失败')}
          description={errorMessage(query.error)}
          action={<Button onClick={() => void query.refetch()}>{interfaceCopy('重试')}</Button>}
        />
      )}
      <div
        className="personal-contacts-list"
        aria-label={interfaceCopy('联系人列表')}
        aria-busy={query.isFetching}
      >
        {items.map((contact) => (
          <ListRow
            key={contact.id}
            role="button"
            aria-label={contact.name}
            onOpen={() => open(contact)}
          >
            <div className="personal-contacts-row">
              <Users className="keeco-list-glyph" size={18} aria-hidden />
              <strong>{contact.name}</strong>
              {contact.email && <span>{contact.email}</span>}
              {contact.phone && <span>{contact.phone}</span>}
              <ChevronRight size={16} aria-hidden />
            </div>
          </ListRow>
        ))}
      </div>
      {empty && (
        <ProductStatus
          domain="load"
          value="empty"
          title={interfaceCopy(filter ? '没有匹配的联系人' : '暂无联系人')}
          description={interfaceCopy(
            filter
              ? '试试其他姓名、邮箱或电话。'
              : '保存常用联系人的姓名、电话和邮箱，方便随时查找。'
          )}
          actions={
            showEmptyCreate && (
              <Button
                type="primary"
                mobileAction={mobile ? 'primary' : undefined}
                onClick={() => open('new')}
              >
                {interfaceCopy('添加联系人')}
              </Button>
            )
          }
          layout="section"
        />
      )}
      {query.hasNextPage && !denied(query.error) && (
        <Button
          type="text"
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {interfaceCopy('加载更多')}
        </Button>
      )}
      <Modal
        open={editor !== null}
        title={interfaceCopy(
          confirmRemove ? '删除联系人' : editor === 'new' ? '新建联系人' : '编辑联系人'
        )}
        overlaySize={confirmRemove ? 'compact' : 'prompt'}
        mobileFullscreen={mobile && !confirmRemove}
        footer={null}
        onCancel={cancel}
      >
        {editor && (
          <form
            className="personal-contacts-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!confirmRemove) void save();
            }}
          >
            {confirmRemove ? (
              <div className="personal-contact-confirm">
                <strong>{editor !== 'new' ? editor.name : draft.name}</strong>
                {editor !== 'new' && editor.email && <div>{editor.email}</div>}
                <StatusNotice as="p" tone="warning">
                  {interfaceCopy(
                    '删除后，此联系人的电话、邮箱和备注将从个人通讯录移除，无法恢复。'
                  )}
                </StatusNotice>
              </div>
            ) : (
              <>
                <label htmlFor="contact-name">
                  {interfaceCopy('姓名')}
                  <Input
                    id="contact-name"
                    autoFocus={!mobile}
                    required
                    maxLength={200}
                    value={draft.name}
                    disabled={saving}
                    onChange={(event) => change('name', event.target.value)}
                  />
                </label>
                <label htmlFor="contact-phone">
                  {interfaceCopy('电话')}
                  <Input
                    id="contact-phone"
                    type="tel"
                    maxLength={100}
                    value={draft.phone}
                    disabled={saving}
                    onChange={(event) => change('phone', event.target.value)}
                  />
                </label>
                <label htmlFor="contact-email">
                  {interfaceCopy('邮箱')}
                  <Input
                    id="contact-email"
                    type="email"
                    maxLength={320}
                    value={draft.email}
                    disabled={saving}
                    onChange={(event) => change('email', event.target.value)}
                  />
                </label>
                <label htmlFor="contact-notes">
                  {interfaceCopy('备注')}
                  <Input.TextArea
                    id="contact-notes"
                    rows={4}
                    maxLength={10000}
                    value={draft.notes}
                    disabled={saving}
                    onChange={(event) => change('notes', event.target.value)}
                  />
                </label>
              </>
            )}
            {error && <Alert type="error" title={error} />}
            <div className="personal-contacts-actions">
              {editor !== 'new' && !confirmRemove && (
                <Button
                  className="personal-contact-remove"
                  variant="outlined"
                  danger
                  disabled={saving}
                  onClick={() => {
                    setConfirmRemove(true);
                    setError('');
                  }}
                >
                  {interfaceCopy('删除')}
                </Button>
              )}
              <Button type="text" disabled={saving} onClick={cancel}>
                {interfaceCopy('取消')}
              </Button>
              {confirmRemove ? (
                <Button type="primary" danger loading={saving} onClick={() => void save(true)}>
                  {interfaceCopy('确认删除')}
                </Button>
              ) : (
                <Button
                  type="primary"
                  mobileAction={mobile ? 'primary' : undefined}
                  htmlType="submit"
                  loading={saving}
                  disabled={!draft.name.trim()}
                >
                  {interfaceCopy('保存')}
                </Button>
              )}
            </div>
          </form>
        )}
      </Modal>
    </ProPageContainer>
  );
}

export default withHostFeature(PersonalContactsPage, 'personalContacts');

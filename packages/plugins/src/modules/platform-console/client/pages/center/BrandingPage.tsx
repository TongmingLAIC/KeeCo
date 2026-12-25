import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  Form,
  Grid,
  ColorInput,
  Input,
  Table,
  Tag,
  Modal,
  type TableColumnsType,
  Select,
  QueryState
} from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { LoginHostPreview } from './LoginHostPreview';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, CircleCheck, Palette, Info } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useLocation, useSearchParams } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { ApiError } from '@keeco/shared/api';
import {
  brandingApi,
  profileToUpdateRequest,
  useBranding,
  type BrandingAssetSlot,
  type BrandingProfile,
  type UpdateBrandingProfileRequest
} from '@keeco/shared/branding';
import { useLoginHosts } from '@keeco/shared/hooks';
import type { LoginHost } from '@keeco/shared/api';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import { LoginHostConfirm } from './LoginHostConfirm';
import { BrandingAssets } from './BrandingAssets';
import './BrandingPage.css';

type BrandingFormValues = Omit<UpdateBrandingProfileRequest, 'loginStoryLines'>;
type BrandingTab = 'basic' | 'copy' | 'assets';
type BrandingLinks = Pick<BrandingFormValues, 'supportUrl' | 'privacyUrl' | 'termsUrl'>;

export default function BrandingPage() {
  const { t } = useTranslation();
  const hosts = useLoginHosts();
  const [params, setParams] = useSearchParams();
  const requested = params.get('hostId');
  const list = canKeepDraft(hosts.error) ? (hosts.data?.items ?? []) : [];
  const host = requested
    ? list.find((item) => item.id === requested)
    : (list.find((item) => item.isDefault) ?? list[0]);
  const { pathname } = useLocation();
  const loginHostsHref = rebaseAdminHref('/center/login-hosts', pathname);
  const hostSelector =
    (list.length > 1 || !host) && list.length > 0 ? (
      <Select
        id="branding-host"
        aria-label={t('brandingPage.editHost')}
        className="branding-host-select"
        variant="borderless"
        size="small"
        value={host?.id}
        placeholder={t('brandingPage.chooseHost')}
        options={list.map((item) => ({
          value: item.id,
          label: item.hostname + (item.isDefault ? ' · ' + t('loginHostsPage.defaultHost') : '')
        }))}
        onChange={(id) =>
          setParams((previous) => {
            const next = new URLSearchParams(previous);
            next.set('hostId', id);
            return next;
          })
        }
      />
    ) : null;
  return (
    <ProPageContainer surface="admin" className="branding-page keeco-toolbar-options">
      <PageHeader title={t('brandingPage.title')} />
      <QueryState
        isLoading={hosts.isLoading}
        error={hosts.data && canKeepDraft(hosts.error) ? null : hosts.error}
        data={hosts.data}
        isEmpty={(data) => !data.items.length}
        onRetry={() => void hosts.refetch()}
        emptyDescription={t('brandingPage.noHosts')}
        emptyActions={
          <ManagementRouteButton type="primary" to={loginHostsHref}>
            前往添加登录域名
          </ManagementRouteButton>
        }
      >
        {() => (
          <>
            {hosts.error && (
              <Alert
                type="warning"
                title={t('loginHostsPage.loadError')}
                action={
                  <Button type="text" onClick={() => void hosts.refetch()}>
                    {t('brandingPage.retry')}
                  </Button>
                }
              />
            )}
            {host ? (
              <HostBrandingEditor key={host.id} host={host} hostSelector={hostSelector} />
            ) : (
              <PagePanel title={t('brandingPage.chooseHost')} extra={hostSelector}>
                <StatusNotice as="p" tone="error" role="alert">
                  {t('brandingPage.hostMissing')}
                </StatusNotice>
              </PagePanel>
            )}
          </>
        )}
      </QueryState>
    </ProPageContainer>
  );
}

function HostBrandingEditor({ host, hostSelector }: { host: LoginHost; hostSelector: ReactNode }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const hostId = host.id;
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const view = params.get('view');
  const tab =
    view === 'saved' && state?.brandingHostId === host.id
      ? 'saved'
      : isEditor(view)
        ? view
        : 'summary';
  const setTab = (next: BrandingTab | 'summary' | 'saved') => {
    const nextParams = new URLSearchParams(params);
    if (next === 'summary') nextParams.delete('view');
    else nextParams.set('view', next);
    setParams(nextParams, {
      replace: tab !== 'summary',
      state: next === 'saved' ? { brandingHostId: host.id } : null
    });
  };
  const [linksOpen, setLinksOpen] = useState(false);
  const tabId = useId();
  const tabItems = [
    { key: 'basic', label: t('brandingPage.basicTab') },
    { key: 'copy', label: t('brandingPage.copyTab') },
    { key: 'assets', label: t('brandingPage.assetTab') }
  ] as const;
  const [form] = Form.useForm<BrandingFormValues>();
  const queryClient = useQueryClient();
  const { reload: reloadPublicBranding } = useBranding();
  const [busySlot, setBusySlot] = useState<BrandingAssetSlot | null>(null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (tab === 'summary') setDirty(false);
    setLinksOpen(false);
  }, [tab]);
  const themeColor = Form.useWatch('themeColor', { form, preserve: true });
  const shortName = Form.useWatch('productShortName', { form, preserve: true });
  const locale = Form.useWatch('defaultLocale', { form, preserve: true });
  const brandingQueryKey = ['branding', 'management', hostId ?? 'default'] as const;

  const query = useQuery<BrandingProfile, ApiError>({
    queryKey: brandingQueryKey,
    queryFn: () => brandingApi.manageProfile(hostId)
  });
  const updateMutation = useMutation<BrandingProfile, ApiError, UpdateBrandingProfileRequest>({
    mutationFn: (body) => brandingApi.updateProfile(body, hostId)
  });

  useEffect(() => {
    if (!query.data || dirty) return;
    form.setFieldsValue(profileToUpdateRequest(query.data));
    setDirty(false);
  }, [dirty, form, query.data]);

  useEffect(() => {
    if (!dirty) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [dirty]);

  const drafts = useManagementDraft(dirty, updateMutation.isPending || busySlot !== null, true);

  const saveProfile = async () => {
    try {
      const values = await form.validateFields();
      if (!query.data) return;
      const profile = await updateMutation.mutateAsync({
        ...form.getFieldsValue(true),
        ...values,
        loginStoryLines: query.data.loginStoryLines
      });
      queryClient.setQueryData(brandingQueryKey, profile);
      await reloadPublicBranding();
      form.setFieldsValue(profileToUpdateRequest(profile));
      setDirty(false);
      setTab('saved');
    } catch (reason) {
      if (isFormValidationError(reason)) {
        const name = reason.errorFields[0]?.name[0];
        if (name) {
          setTab(BASIC_FIELDS.some((field) => field === name) ? 'basic' : 'copy');
          requestAnimationFrame(() => form.focusField(name));
        }
        return;
      }
      message.error(brandingErrorMessage(reason, 'save', t));
    }
  };

  const trackChanges = () => {
    if (!query.data) return;
    const draft = form.getFieldsValue(true);
    setDirty(
      Object.entries(profileToUpdateRequest(query.data)).some(
        ([key, value]) =>
          key !== 'loginStoryLines' && draft[key as keyof BrandingFormValues] !== value
      )
    );
  };
  const restoreSaved = () => {
    if (!query.data) return;
    form.setFieldsValue(profileToUpdateRequest(query.data));
    setDirty(false);
  };

  const uploadAsset = async (slot: BrandingAssetSlot, file: File) => {
    setBusySlot(slot);
    try {
      const asset = await brandingApi.uploadAsset(slot, file, hostId);
      queryClient.setQueryData<BrandingProfile>(brandingQueryKey, (current) =>
        current ? { ...current, assets: { ...current.assets, [slot]: asset } } : current
      );
      await reloadPublicBranding();
      message.success(t('brandingPage.uploadSuccess'));
    } catch (reason) {
      message.error(brandingErrorMessage(reason, 'upload', t));
    } finally {
      setBusySlot(null);
    }
  };

  const resetAsset = async (slot: BrandingAssetSlot) => {
    setBusySlot(slot);
    try {
      await brandingApi.resetAsset(slot, hostId);
      queryClient.setQueryData<BrandingProfile>(brandingQueryKey, (current) => {
        if (!current) return current;
        const assets = { ...current.assets };
        delete assets[slot];
        return { ...current, assets };
      });
      await reloadPublicBranding();
      message.success(t('brandingPage.resetSuccess'));
      return true;
    } catch (reason) {
      message.error(brandingErrorMessage(reason, 'reset', t));
      return false;
    } finally {
      setBusySlot(null);
    }
  };

  const busy = updateMutation.isPending || busySlot !== null;
  const leave = () => setTab('summary');
  const edit = (name: BasicField) => {
    setTab('basic');
    requestAnimationFrame(() => form.focusField(name));
  };
  const changeColor = (value: string) => {
    form.setFieldValue('themeColor', value);
    trackChanges();
  };
  const tabs = (
    <ViewTabs<BrandingTab>
      id={tabId}
      panelId={tabId}
      appearance="pills"
      label={t('brandingPage.title')}
      value={tab === 'saved' || tab === 'summary' ? 'basic' : tab}
      onChange={(next) => {
        setTab(next);
        if (tab === 'summary')
          requestAnimationFrame(() => document.getElementById(`${tabId}-${next}-tab`)?.focus());
      }}
      items={tabItems}
    />
  );
  const saveAction = (
    <Button
      type="primary"
      loading={updateMutation.isPending}
      disabled={!dirty || busySlot !== null}
      onClick={() => void saveProfile()}
    >
      {t('brandingPage.saveApply')}
    </Button>
  );
  return (
    <>
      {dirty && <BrandingLeaveGuard approved={drafts?.approved} host={host} saving={busy} />}
      <QueryState
        layout="fill"
        isLoading={query.isLoading}
        error={query.data && canKeepDraft(query.error) ? null : query.error}
        data={query.data}
        isEmpty={() => false}
        onRetry={() => void query.refetch()}
        errorMessage={t('brandingPage.loadError')}
        errorDescription={t('brandingPage.loadErrorDescription')}
      >
        {(profile) => (
          <>
            {query.error && (
              <Alert
                type="warning"
                title={t('brandingPage.loadError')}
                action={
                  <Button type="text" onClick={() => void query.refetch()}>
                    {t('brandingPage.retry')}
                  </Button>
                }
              />
            )}
            <Form<BrandingFormValues>
              form={form}
              initialValues={profileToUpdateRequest(profile)}
              component={false}
              disabled={busy}
              onValuesChange={trackChanges}
              labelAlign="left"
              labelCol={{ xs: 9, sm: 6 }}
              labelWrap
              colon={false}
              requiredMark={false}
            >
              {tab === 'saved' ? (
                <BrandingSuccess profile={profile} host={host} onReturn={() => setTab('summary')} />
              ) : tab === 'summary' ? (
                <div className="login-host-layout">
                  <PagePanel flush className="branding-summary">
                    <div className="branding-summary-toolbar">
                      {tabs}
                      {saveAction}
                    </div>
                    <div id={tabId} role="tabpanel" aria-labelledby={`${tabId}-basic-tab`}>
                      <BrandingSummary
                        profile={profile}
                        onEdit={edit}
                        themeColor={themeColor ?? profile.themeColor}
                        onColor={changeColor}
                      />
                    </div>
                    <footer className="platform-table-footer">
                      {interfaceCopy('当前显示 {{v0}} 条记录', { v0: BASIC_FIELDS.length })}
                      {dirty && (
                        <Button type="link" onClick={restoreSaved}>
                          {t('brandingPage.restoreSaved')}
                        </Button>
                      )}
                    </footer>
                  </PagePanel>
                  <LoginHostPreview host={host} profile={profile} hostSelector={hostSelector} />
                </div>
              ) : (
                <div className="platform-related branding-editor-layout">
                  <PagePanel className="branding-editor" flush>
                    <div className="branding-editor-heading platform-detail-heading">
                      <Palette size={22} aria-hidden />
                      <div>
                        <strong>{host.displayName}</strong>
                        <small>
                          {host.hostname} ·{' '}
                          {tab === 'assets'
                            ? t('brandingPage.assetTab')
                            : tab === 'copy'
                              ? t('brandingPage.copyTab')
                              : host.isDefault
                                ? interfaceCopy('默认登录域名')
                                : t('loginHostsPage.listTitle')}
                        </small>
                      </div>
                      {dirty && (
                        <Tag color="warning" variant="filled">
                          {t('loginHostDetailPage.pendingSave')}
                        </Tag>
                      )}
                    </div>
                    {tabs}
                    <div
                      id={tabId}
                      role="tabpanel"
                      aria-labelledby={`${tabId}-${tab}-tab`}
                      className="branding-fields"
                    >
                      <div hidden={tab !== 'basic'}>
                        {BASIC_FIELDS.slice(0, 4).map((name) => (
                          <Form.Item
                            className="branding-field"
                            key={name}
                            name={name}
                            label={t(`brandingPage.${name}`)}
                            rules={[
                              {
                                required: true,
                                whitespace: true,
                                message: t(`brandingPage.${name}Required`)
                              }
                            ]}
                          >
                            <Input maxLength={120} />
                          </Form.Item>
                        ))}
                        <Form.Item
                          className="branding-field"
                          name="defaultLocale"
                          label={t('brandingPage.defaultLocale')}
                          rules={[{ required: true }]}
                        >
                          <Select options={LOCALE_OPTIONS} />
                        </Form.Item>
                        <Form.Item
                          className="branding-field"
                          name="themeColor"
                          label={t('brandingPage.themeColor')}
                          rules={[
                            { required: true },
                            {
                              pattern: /^#[0-9A-Fa-f]{6}$/,
                              message: t('brandingPage.themeColorInvalid')
                            }
                          ]}
                        >
                          <Input
                            maxLength={7}
                            prefix={
                              <ColorInput
                                inline
                                value={themeColor || profile.themeColor}
                                onChange={changeColor}
                                disabled={busy}
                              >
                                <span
                                  aria-hidden
                                  className="branding-color-dot"
                                  style={{ backgroundColor: themeColor }}
                                />
                              </ColorInput>
                            }
                          />
                        </Form.Item>
                        <StatusNotice tone="info">
                          {interfaceCopy('主题色使用六位十六进制值。保存后仅对当前登录域名生效。')}
                        </StatusNotice>
                      </div>
                      <div hidden={tab !== 'copy'}>
                        {COPY_FIELDS.map(([name, label, required]) => (
                          <Form.Item
                            className="branding-field"
                            key={name}
                            name={name}
                            label={t(`brandingPage.${label}`)}
                            rules={
                              name === 'supportEmail'
                                ? [{ type: 'email' }]
                                : [{ required, whitespace: required }]
                            }
                          >
                            <Input maxLength={120} />
                          </Form.Item>
                        ))}
                        <Form.Item className="branding-field" label={interfaceCopy('帮助与条款')}>
                          <Button
                            className="branding-links-action"
                            inline
                            block
                            type="link"
                            onClick={() => setLinksOpen(true)}
                          >
                            {interfaceCopy('编辑链接')} <ChevronRight size={16} aria-hidden />
                          </Button>
                        </Form.Item>
                      </div>
                      {tab === 'assets' && (
                        <BrandingAssets
                          host={host}
                          profile={profile}
                          busySlot={busySlot}
                          disabled={busy}
                          onUpload={uploadAsset}
                          onReset={resetAsset}
                        />
                      )}
                    </div>
                    <footer className="branding-footer">
                      <span role="status">
                        {t(dirty ? 'brandingPage.dirty' : 'brandingPage.clean')}
                      </span>
                      <Button color="primary" variant="filled" disabled={busy} onClick={leave}>
                        {tab === 'assets' ? interfaceCopy('返回') : t('brandingPage.cancel')}
                      </Button>
                      {tab === 'assets' && !dirty ? (
                        <Button disabled={busy} type="primary" onClick={leave}>
                          {interfaceCopy('完成')}
                        </Button>
                      ) : (
                        saveAction
                      )}
                    </footer>
                  </PagePanel>
                  <PagePanel
                    className="branding-site"
                    flush
                    title={interfaceCopy('当前站点')}
                    extra={<Info size={16} aria-hidden />}
                  >
                    <dl className="platform-fields">
                      {tab === 'assets' ? (
                        <>
                          <div>
                            <dt>{interfaceCopy('标志与产品图标')}</dt>
                            <dd>≤ 2 MB · ≤ 4096 × 4096 px</dd>
                          </div>
                          <div>
                            <dt>{t('brandingPage.assetFaviconTitle')}</dt>
                            <dd>PNG / ICO</dd>
                          </div>
                          <div>
                            <dt>{interfaceCopy('图标大小')}</dt>
                            <dd>≤ 512 KB · ≤ 512 × 512 px</dd>
                          </div>
                        </>
                      ) : (
                        <>
                          <div>
                            <dt>{t('loginHostsPage.listTitle')}</dt>
                            <dd>{hostSelector || host.hostname}</dd>
                          </div>
                          <div>
                            <dt>{t('brandingPage.productShortName')}</dt>
                            <dd>{shortName}</dd>
                          </div>
                          <div>
                            <dt>{t('brandingPage.themeColor')}</dt>
                            <dd>{themeColor}</dd>
                          </div>
                          <div>
                            <dt>{t('brandingPage.defaultLocale')}</dt>
                            <dd>{languageName(locale)}</dd>
                          </div>
                        </>
                      )}
                    </dl>
                    {tab !== 'assets' && (
                      <>
                        {dirty && (
                          <small className="keeco-visually-hidden">
                            {t('brandingPage.draftPreview')}
                          </small>
                        )}
                        <Button
                          presentation="branding-restore"
                          type="text"
                          block
                          className="branding-restore"
                          disabled={!dirty || busy}
                          onClick={restoreSaved}
                        >
                          {t('brandingPage.restoreSaved')} <ChevronRight size={16} aria-hidden />
                        </Button>
                      </>
                    )}
                  </PagePanel>
                </div>
              )}
            </Form>
            {linksOpen && (
              <BrandingLinksModal
                links={form.getFieldsValue(true)}
                onClose={() => setLinksOpen(false)}
                onApply={(values) => {
                  form.setFieldsValue(values);
                  trackChanges();
                  setLinksOpen(false);
                }}
              />
            )}
          </>
        )}
      </QueryState>
    </>
  );
}

const LOCALE_OPTIONS = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' }
];

function canKeepDraft(error: ApiError | null) {
  return !error || error.status === 0 || error.status >= 500;
}

const BASIC_FIELDS = [
  'companyName',
  'companyShortName',
  'productName',
  'productShortName',
  'defaultLocale',
  'themeColor'
] as const;

type BasicField = (typeof BASIC_FIELDS)[number];

const COPY_FIELDS = [
  ['loginCardSubtitle', 'loginSubtitle', true],
  ['adminTitle', 'adminTitle', true],
  ['appTitle', 'appTitle', true],
  ['copyrightText', 'copyright', false],
  ['icpNumber', 'icp', false],
  ['supportEmail', 'supportEmail', false]
] as const;

function languageName(value: string) {
  return LOCALE_OPTIONS.find((item) => item.value === value)?.label ?? interfaceCopy('其他语言');
}

function urlRules(t: TFunction) {
  return [
    { type: 'url' as const, message: t('brandingPage.urlInvalid') },
    { pattern: /^https?:\/\//i, message: t('brandingPage.urlInvalid') }
  ];
}

function isFormValidationError(reason: unknown): reason is { errorFields: { name: string[] }[] } {
  return (
    typeof reason === 'object' &&
    reason !== null &&
    'errorFields' in reason &&
    Array.isArray(reason.errorFields)
  );
}

function brandingErrorMessage(
  reason: unknown,
  operation: 'save' | 'upload' | 'reset',
  t: TFunction
): string {
  if (reason instanceof ApiError) {
    if (reason.status === 413) return t('brandingPage.uploadTooLarge');
    if (reason.status === 415) return t('brandingPage.uploadUnsupported');
    const detail = reason.message.trim().toLowerCase();
    if (detail.includes('dimensions')) return t('brandingPage.uploadDimensionsExceeded');
    if (detail.includes('not supported') || detail.includes('malformed')) {
      return t('brandingPage.uploadUnsupported');
    }
    if (detail.includes('too large') || detail.includes('byte limit')) {
      return t('brandingPage.uploadTooLarge');
    }
    if (reason.message.trim()) return reason.message;
  }
  if (operation === 'upload') return t('brandingPage.uploadError');
  if (operation === 'reset') return t('brandingPage.resetError');
  return t('brandingPage.saveError');
}

type ImageScope = { host: LoginHost; profile: BrandingProfile };

function BrandingSummary({
  profile,
  onEdit,
  themeColor,
  onColor
}: {
  profile: BrandingProfile;
  onEdit: (name: BasicField) => void;
  themeColor: string;
  onColor: (value: string) => void;
}) {
  const { t } = useTranslation();
  const screens = Grid.useBreakpoint();
  const selected = themeColor === profile.themeColor ? 'companyName' : 'themeColor';
  const columns: TableColumnsType<BasicField> = [
    {
      title: interfaceCopy('设置项'),
      key: 'name',
      width: screens.md ? '27%' : '32%',
      render: (_, name) => (
        <Button type={name === selected ? 'link' : 'text'} inline onClick={() => onEdit(name)}>
          {t(`brandingPage.${name}`)}
        </Button>
      )
    },
    {
      title: interfaceCopy('当前内容'),
      key: 'value',
      width: screens.md ? '28%' : '45%',
      render: (_, name) =>
        name === 'defaultLocale'
          ? languageName(profile[name])
          : name === 'themeColor'
            ? themeColor
            : profile[name]
    },
    {
      title: interfaceCopy('状态'),
      key: 'state',
      responsive: ['md'],
      width: '20%',
      render: (_, name) =>
        name === 'themeColor' && themeColor !== profile.themeColor ? (
          <Tag color="warning" variant="filled">
            {t('loginHostDetailPage.pendingSave')}
          </Tag>
        ) : (
          <Tag color="success" variant="filled">
            {interfaceCopy('已保存')}
          </Tag>
        )
    },
    {
      title: interfaceCopy('操作'),
      key: 'action',
      render: (_, name) =>
        name === 'themeColor' ? (
          <ColorInput
            inline
            value={themeColor}
            onChange={onColor}
            aria-label={interfaceCopy('选色')}
          >
            <span className="branding-pick-color">{interfaceCopy('选色')}</span>
          </ColorInput>
        ) : (
          <Button type="link" inline onClick={() => onEdit(name)}>
            {name === 'defaultLocale' ? interfaceCopy('选择') : interfaceCopy('编辑')}
          </Button>
        )
    }
  ];
  return (
    <Table<BasicField>
      rowKey={(name) => name}
      columns={columns}
      dataSource={BASIC_FIELDS}
      pagination={false}
      tableLayout="fixed"
      rowClassName={(name) => (name === selected ? 'is-selected' : '')}
      onRow={(name) => ({
        onClick: (event) => {
          if (
            event.currentTarget.contains(event.target as Node) &&
            !(event.target as HTMLElement).closest('button, a')
          )
            onEdit(name);
        }
      })}
    />
  );
}

function BrandingSuccess({ profile, host, onReturn }: ImageScope & { onReturn: () => void }) {
  const { t } = useTranslation();
  return (
    <PagePanel className="branding-success">
      <CircleCheck size={36} aria-hidden />
      <h2 role="status">{interfaceCopy('网站外观已应用')}</h2>
      <p>{interfaceCopy('{{v0}}的页面已更新，其他登录域名保持不变。', { v0: host.displayName })}</p>
      <dl className="platform-fields">
        <div>
          <dt>{t('loginHostsPage.listTitle')}</dt>
          <dd>{host.hostname}</dd>
        </div>
        <div>
          <dt>{t('brandingPage.productShortName')}</dt>
          <dd>{profile.productShortName}</dd>
        </div>
        <div>
          <dt>{t('brandingPage.themeColor')}</dt>
          <dd>{profile.themeColor}</dd>
        </div>
      </dl>
      <Button type="primary" onClick={onReturn}>
        {interfaceCopy('返回网站外观')}
      </Button>
    </PagePanel>
  );
}

function BrandingLinksModal({
  links,
  onClose,
  onApply
}: {
  links: BrandingLinks;
  onClose: () => void;
  onApply: (values: BrandingLinks) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [form] = Form.useForm<BrandingLinks>();
  return (
    <Modal
      open
      overlaySize="prompt"
      title={
        <div className="platform-detail-heading">
          <Palette size={20} aria-hidden />
          <strong>{interfaceCopy('帮助与条款链接')}</strong>
        </div>
      }
      okText={interfaceCopy('完成')}
      cancelText={t('brandingPage.cancel')}
      cancelButtonProps={{ color: 'primary', variant: 'filled' }}
      okButtonProps={{ htmlType: 'submit', form: id }}
      onCancel={onClose}
    >
      <p>{interfaceCopy('使用包含协议的完整网页地址。')}</p>
      <Form<BrandingLinks>
        className="branding-links-form"
        form={form}
        id={id}
        initialValues={links}
        onFinish={onApply}
        labelAlign="left"
        labelCol={{ sm: 7 }}
        colon={false}
      >
        {(['supportUrl', 'privacyUrl', 'termsUrl'] as const).map((name) => (
          <Form.Item
            className="branding-link-field"
            key={name}
            name={name}
            label={t(`brandingPage.${name}`)}
            validateFirst
            rules={urlRules(t)}
          >
            <Input maxLength={300} placeholder="https://" />
          </Form.Item>
        ))}
      </Form>
    </Modal>
  );
}

function DiscardBrandingModal({
  host,
  open,
  onDiscard,
  onCancel,
  saving
}: {
  host: LoginHost;
  open: boolean;
  onDiscard: () => void;
  onCancel: () => void;
  saving?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <LoginHostConfirm
      open={open}
      title={interfaceCopy('有未保存的更改')}
      okText={t('brandingPage.discardLeave')}
      cancelText={t('brandingPage.keepEditing')}
      okButtonProps={{ disabled: saving }}
      onOk={onDiscard}
      onCancel={onCancel}
    >
      <p>{interfaceCopy('离开后，尚未保存的网站外观更改将丢失。')}</p>
      <dl className="platform-fields branding-confirm-meta">
        <div>
          <dt>{t('loginHostsPage.listTitle')}</dt>
          <dd>{host.hostname}</dd>
        </div>
      </dl>
    </LoginHostConfirm>
  );
}

function isEditor(view: string | null): view is BrandingTab {
  return view === 'basic' || view === 'copy' || view === 'assets';
}

function BrandingLeaveGuard({
  approved,
  host,
  saving
}: {
  approved?: () => boolean;
  host: LoginHost;
  saving: boolean;
}) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (approved?.()) return false;
    if (currentLocation.pathname !== nextLocation.pathname) return true;
    const next = new URLSearchParams(nextLocation.search);
    if (new URLSearchParams(currentLocation.search).get('hostId') !== next.get('hostId'))
      return true;
    if (next.get('view') === 'saved' && nextLocation.state?.brandingHostId === host.id)
      return false;
    return !isEditor(next.get('view'));
  });
  return blocker.state === 'blocked' ? (
    <DiscardBrandingModal
      open
      host={host}
      onDiscard={blocker.proceed}
      onCancel={blocker.reset}
      saving={saving}
    />
  ) : null;
}

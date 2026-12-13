import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  Form,
  Image,
  Modal,
  Popconfirm,
  InlineTabs,
  Select,
  QueryState
} from '@keeco/components/basic';
import { ProForm, ProFormSelect, ProFormText } from '@keeco/components/advanced/ProControls';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, Upload as UploadIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useLocation, useSearchParams } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { ApiError } from '@keeco/shared/api';
import {
  brandingApi,
  profileToUpdateRequest,
  useManagedBrandingAsset,
  useBranding,
  type BrandingAssetSlot,
  type BrandingProfile,
  type UpdateBrandingProfileRequest
} from '@keeco/shared/branding';
import { useLoginHosts } from '@keeco/shared/hooks';
import type { LoginHost } from '@keeco/shared/api';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { rebaseAdminHref } from '../../routing';
import { ManagementRouteButton } from '../ManagementRouteButton';
import {
  BrandingAssetCropUpload,
  type BrandingAssetCropUploadProps,
  type BrandingCropLabels
} from '@keeco/components/advanced/BrandingAssetCropUpload';
import './BrandingPage.css';

interface BrandingFormValues extends Omit<UpdateBrandingProfileRequest, 'loginStoryLines'> {
  loginStoryText: string;
}

interface AssetDefinition {
  slot: BrandingAssetSlot;
  title: string;
  accept: string;
  maxBytes: number;
  darkPreview?: boolean;
}

export default function BrandingPage() {
  const { t } = useTranslation();
  const hosts = useLoginHosts();
  const [params, setParams] = useSearchParams();
  const requested = params.get('hostId');
  const list = hosts.data?.items ?? [];
  const host = requested
    ? list.find((item) => item.id === requested)
    : (list.find((item) => item.isDefault) ?? list[0]);
  const { pathname } = useLocation();
  const loginHostsHref = rebaseAdminHref('/center/login-hosts', pathname);
  return (
    <ProPageContainer surface="admin" className="branding-page">
      <div className="branding-page-stack">
        <PageHeader
          title={t('brandingPage.title')}
          description="按登录域名设置产品名称、标志、主题色和登录页文案。"
          actions={
            <ManagementRouteButton variant="outlined" to={loginHostsHref}>
              {t('brandingPage.manageHosts')}
            </ManagementRouteButton>
          }
        />
        <PagePanel
          title={host ? host.hostname : list.length ? t('brandingPage.chooseHost') : '登录域名'}
          description={host?.displayName}
          extra={
            (list.length > 1 || !host) &&
            list.length > 0 && (
              <Select
                id="branding-host"
                aria-label={t('brandingPage.editHost')}
                className="branding-host-select"
                value={host?.id}
                placeholder={t('brandingPage.chooseHost')}
                options={list.map((item) => ({
                  value: item.id,
                  label:
                    item.hostname + (item.isDefault ? ' · ' + t('loginHostsPage.defaultHost') : '')
                }))}
                onChange={(id) =>
                  setParams((previous) => {
                    const next = new URLSearchParams(previous);
                    next.set('hostId', id);
                    return next;
                  })
                }
              />
            )
          }
        >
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
                  <HostBrandingEditor key={host.id} host={host} />
                ) : (
                  <StatusNotice as="p" tone="error" role="alert">
                    {t('brandingPage.hostMissing')}
                  </StatusNotice>
                )}
              </>
            )}
          </QueryState>
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}

function HostBrandingEditor({ host }: { host: LoginHost }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const hostId = host.id;
  const [tab, setTab] = useState('basic');
  const [form] = Form.useForm<BrandingFormValues>();
  const queryClient = useQueryClient();
  const { reload: reloadPublicBranding } = useBranding();
  const [busySlot, setBusySlot] = useState<BrandingAssetSlot | null>(null);
  const [dirty, setDirty] = useState(false);
  const themeColor = Form.useWatch('themeColor', form);
  const shortName = Form.useWatch('productShortName', form);
  const loginTitle = Form.useWatch('loginCardSubtitle', form);
  const adminTitle = Form.useWatch('adminTitle', form);
  const appTitle = Form.useWatch('appTitle', form);
  const brandingQueryKey = ['branding', 'management', hostId ?? 'default'] as const;

  const assetDefinitions: AssetDefinition[] = useMemo(
    () => [
      {
        slot: 'logo',
        title: t('brandingPage.assetLogoTitle'),
        accept: 'image/png,image/jpeg,image/webp',
        maxBytes: 2 << 20
      },
      {
        slot: 'logo_dark',
        title: t('brandingPage.assetLogoDarkTitle'),
        accept: 'image/png,image/jpeg,image/webp',
        maxBytes: 2 << 20,
        darkPreview: true
      },
      {
        slot: 'logo_mark',
        title: t('brandingPage.assetMarkTitle'),
        accept: 'image/png,image/jpeg,image/webp',
        maxBytes: 2 << 20
      },
      {
        slot: 'favicon',
        title: t('brandingPage.assetFaviconTitle'),
        accept: 'image/png,image/x-icon,image/vnd.microsoft.icon',
        maxBytes: 512 << 10
      }
    ],
    [t]
  );

  const query = useQuery<BrandingProfile, ApiError>({
    queryKey: brandingQueryKey,
    queryFn: () => brandingApi.manageProfile(hostId)
  });
  const updateMutation = useMutation<BrandingProfile, ApiError, UpdateBrandingProfileRequest>({
    mutationFn: (body) => brandingApi.updateProfile(body, hostId)
  });

  useEffect(() => {
    if (!query.data || dirty) return;
    form.setFieldsValue(profileToForm(query.data));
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

  const drafts = useManagementDraft(dirty, updateMutation.isPending, true);

  const saveProfile = async () => {
    try {
      const values = await form.validateFields();
      // loginStoryText has no bound field on this page anymore; keep the stored
      // value pass-through so existing story lines survive unrelated saves.
      const merged = { ...form.getFieldsValue(true), ...values };
      const profile = await updateMutation.mutateAsync(formToRequest(merged));
      queryClient.setQueryData(brandingQueryKey, profile);
      await reloadPublicBranding();
      form.setFieldsValue(profileToForm(profile));
      setDirty(false);
      message.success(t('brandingPage.saveSuccess'));
    } catch (reason) {
      if (isFormValidationError(reason)) {
        const name = reason.errorFields[0]?.name[0];
        if (name) {
          setTab(BASIC_FIELDS.includes(name) ? 'basic' : 'copy');
          requestAnimationFrame(() => form.scrollToField(name, { focus: true }));
        }
        return;
      }
      message.error(brandingErrorMessage(reason, 'save', t));
    }
  };

  const restoreSaved = () => {
    if (!query.data) return;
    form.setFieldsValue(profileToForm(query.data));
    setDirty(false);
  };

  const uploadAsset = async (definition: AssetDefinition, file: File) => {
    if (file.size > definition.maxBytes) {
      message.error(t('brandingPage.uploadTooLarge'));
      return;
    }
    setBusySlot(definition.slot);
    try {
      const asset = await brandingApi.uploadAsset(definition.slot, file, hostId);
      queryClient.setQueryData<BrandingProfile>(brandingQueryKey, (current) =>
        current ? { ...current, assets: { ...current.assets, [definition.slot]: asset } } : current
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
    } catch (reason) {
      message.error(brandingErrorMessage(reason, 'reset', t));
      throw reason;
    } finally {
      setBusySlot(null);
    }
  };

  return (
    <>
      {dirty && <BrandingLeaveGuard approved={drafts?.approved} />}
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
            <div className="branding-editor">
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
              <ProForm<BrandingFormValues>
                form={form}
                submitter={false}
                layout="vertical"
                requiredMark
                className="branding-form"
                disabled={updateMutation.isPending}
                onValuesChange={() => {
                  const draft = form.getFieldsValue(true);
                  const saved = profileToForm(profile);
                  setDirty(
                    Object.entries(saved).some(
                      ([key, value]) => draft[key as keyof BrandingFormValues] !== value
                    )
                  );
                }}
              >
                <InlineTabs
                  activeKey={tab}
                  onChange={setTab}
                  items={[
                    {
                      key: 'basic',
                      label: t('brandingPage.basicTab'),
                      forceRender: true,
                      children: (
                        <div className="branding-basic">
                          <div className="branding-fields branding-fields-basic">
                            <ProFormText
                              name="companyName"
                              label={t('brandingPage.companyName')}
                              rules={[
                                { required: true, message: t('brandingPage.companyNameRequired') }
                              ]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="companyShortName"
                              label={t('brandingPage.companyShortName')}
                              rules={[
                                {
                                  required: true,
                                  message: t('brandingPage.companyShortNameRequired')
                                }
                              ]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="productName"
                              label={t('brandingPage.productName')}
                              rules={[
                                { required: true, message: t('brandingPage.productNameRequired') }
                              ]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="productShortName"
                              label={t('brandingPage.productShortName')}
                              rules={[
                                {
                                  required: true,
                                  message: t('brandingPage.productShortNameRequired')
                                }
                              ]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormSelect
                              name="defaultLocale"
                              label={t('brandingPage.defaultLocale')}
                              rules={[{ required: true }]}
                              options={LOCALE_OPTIONS}
                              fieldProps={{ allowClear: false }}
                            />
                            <ProFormText
                              name="themeColor"
                              label={t('brandingPage.themeColor')}
                              rules={[
                                { required: true },
                                {
                                  pattern: /^#[0-9A-Fa-f]{6}$/,
                                  message: t('brandingPage.themeColorInvalid')
                                }
                              ]}
                              fieldProps={{
                                allowClear: false,
                                placeholder: '#3264D6', // token-exempt: 主题色输入示例值，不是样式声明
                                prefix: (
                                  <span
                                    aria-hidden="true"
                                    className="branding-color-dot"
                                    style={
                                      /^#[0-9A-Fa-f]{6}$/.test(themeColor ?? '')
                                        ? { background: themeColor }
                                        : undefined
                                    }
                                  />
                                )
                              }}
                            />
                          </div>
                          <section className="branding-preview-panel">
                            <h3>{t('brandingPage.brandPreview')}</h3>
                            <div className="branding-brand-line">
                              <ManagedImage host={host} profile={profile} slot="logo_mark" />
                              <strong>{shortName}</strong>
                              <span>{t('brandingPage.platformAdmin')}</span>
                            </div>
                            <span>{t('brandingPage.themeColor')}</span>
                            <div className="branding-color-preview">
                              <i
                                style={{
                                  backgroundColor: /^#[0-9a-f]{6}$/i.test(themeColor ?? '')
                                    ? themeColor
                                    : undefined
                                }}
                              />
                              {themeColor}
                            </div>
                            <small>
                              {t(dirty ? 'brandingPage.draftPreview' : 'brandingPage.savedPreview')}
                            </small>
                          </section>
                        </div>
                      )
                    },
                    {
                      key: 'copy',
                      label: t('brandingPage.copyTab'),
                      forceRender: true,
                      children: (
                        <>
                          <div className="branding-fields branding-fields-copy">
                            <ProFormText
                              name="loginCardSubtitle"
                              label={t('brandingPage.loginSubtitle')}
                              rules={[
                                { required: true, message: t('brandingPage.loginSubtitleRequired') }
                              ]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="adminTitle"
                              label={t('brandingPage.adminTitle')}
                              rules={[{ required: true }]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="appTitle"
                              label={t('brandingPage.appTitle')}
                              rules={[{ required: true }]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />

                            <ProFormText
                              name="copyrightText"
                              label={t('brandingPage.copyright')}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="icpNumber"
                              label={t('brandingPage.icp')}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="supportEmail"
                              label={t('brandingPage.supportEmail')}
                              rules={[{ type: 'email' }]}
                              fieldProps={{ allowClear: false, maxLength: 120 }}
                            />
                            <ProFormText
                              name="supportUrl"
                              label={t('brandingPage.supportUrl')}
                              rules={urlRules(t)}
                              fieldProps={{
                                allowClear: false,
                                placeholder: 'https://',
                                maxLength: 300
                              }}
                            />
                            <ProFormText
                              name="privacyUrl"
                              label={t('brandingPage.privacyUrl')}
                              rules={urlRules(t)}
                              fieldProps={{
                                allowClear: false,
                                placeholder: 'https://',
                                maxLength: 300
                              }}
                            />
                            <ProFormText
                              name="termsUrl"
                              label={t('brandingPage.termsUrl')}
                              rules={urlRules(t)}
                              fieldProps={{
                                allowClear: false,
                                placeholder: 'https://',
                                maxLength: 300
                              }}
                            />
                          </div>
                          <p className="branding-copy-status">
                            {t('brandingPage.copyPreview')} ·{' '}
                            {t(dirty ? 'brandingPage.draftPreview' : 'brandingPage.savedPreview')}
                          </p>
                          <div className="branding-copy-previews">
                            {[
                              [t('brandingPage.loginPreview'), loginTitle],
                              [t('brandingPage.adminPreview'), adminTitle],
                              [t('brandingPage.appPreview'), appTitle]
                            ].map(([label, title], index) => (
                              <section key={label} className="branding-preview-panel">
                                <h3>{label}</h3>
                                <div className="branding-copy-line">
                                  <ManagedImage
                                    host={host}
                                    profile={profile}
                                    slot={index === 0 ? 'logo_mark' : 'favicon'}
                                  />
                                  {title}
                                </div>
                              </section>
                            ))}
                          </div>
                        </>
                      )
                    },
                    {
                      key: 'assets',
                      label: t('brandingPage.assetTab'),
                      children: (
                        <>
                          <p>{t('brandingPage.assetScope', { hostname: host.hostname })}</p>
                          <div className="branding-assets-grid">
                            {assetDefinitions.map((definition) => {
                              const customAsset = profile.assets[definition.slot];
                              return (
                                <section key={definition.slot} className="branding-asset-card">
                                  <header>
                                    <h3>{definition.title}</h3>
                                    <span>
                                      {t(
                                        customAsset
                                          ? 'brandingPage.customAsset'
                                          : 'brandingPage.defaultAsset'
                                      )}
                                    </span>
                                  </header>
                                  <BrandAssetThumb
                                    host={host}
                                    profile={profile}
                                    definition={definition}
                                    customAsset={Boolean(customAsset)}
                                    busy={busySlot === definition.slot}
                                    disabled={busySlot !== null}
                                    labels={{
                                      title: t('brandingPage.cropTitle', {
                                        title: definition.title
                                      }),
                                      ok: t('brandingPage.cropConfirm'),
                                      cancel: t('brandingPage.cancel'),
                                      reset: t('brandingPage.cropReset')
                                    }}
                                    onUpload={(file) => {
                                      void uploadAsset(definition, file as File);
                                      return false;
                                    }}
                                    resetAction={
                                      customAsset ? (
                                        <Popconfirm
                                          title={t('brandingPage.resetConfirmTitle')}
                                          description={t('brandingPage.resetConfirmDescription')}
                                          okText={t('brandingPage.resetImage')}
                                          cancelText={t('brandingPage.cancel')}
                                          okButtonProps={{ danger: true }}
                                          onConfirm={() => resetAsset(definition.slot)}
                                        >
                                          <Button
                                            type="text"
                                            loading={busySlot === definition.slot}
                                            disabled={busySlot !== null}
                                          >
                                            {t('brandingPage.resetImage')}
                                          </Button>
                                        </Popconfirm>
                                      ) : null
                                    }
                                  />
                                </section>
                              );
                            })}
                          </div>
                        </>
                      )
                    }
                  ]}
                />
              </ProForm>
              <footer className="branding-footer">
                <StatusNotice as="span" tone="info" role="status">
                  {t(dirty ? 'brandingPage.dirty' : 'brandingPage.clean')}
                </StatusNotice>
                <Button
                  variant="outlined"
                  disabled={!dirty || updateMutation.isPending}
                  onClick={restoreSaved}
                >
                  {t('brandingPage.restoreSaved')}
                </Button>
                <Button
                  type="primary"
                  loading={updateMutation.isPending}
                  disabled={!dirty}
                  onClick={() => void saveProfile()}
                >
                  {t('brandingPage.saveApply')}
                </Button>
              </footer>
            </div>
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
  'themeColor',
  'defaultLocale'
];

type ImageScope = { host: LoginHost; profile: BrandingProfile };

function ManagedImage({ host, profile, slot }: ImageScope & { slot: BrandingAssetSlot }) {
  const { src, error, retry } = useManagedBrandingAsset(host.id, slot, profile.assets[slot]);
  const { t } = useTranslation();
  return src ? (
    <img alt="" src={src} />
  ) : error ? (
    <Button type="text" onClick={retry}>
      {t('brandingPage.retryImage')}
    </Button>
  ) : null;
}

function BrandAssetThumb({
  definition,
  host,
  profile,
  customAsset,
  busy,
  disabled,
  labels,
  onUpload,
  resetAction
}: ImageScope & {
  definition: AssetDefinition;
  customAsset: boolean;
  busy: boolean;
  disabled: boolean;
  labels: BrandingCropLabels;
  onUpload: NonNullable<BrandingAssetCropUploadProps['beforeUpload']>;
  resetAction: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [previewOpen, setPreviewOpen] = useState(false);
  const { src, error, loading, retry } = useManagedBrandingAsset(
    host.id,
    definition.slot,
    profile.assets[definition.slot]
  );
  return (
    <>
      <div
        className={`branding-asset-thumb${definition.darkPreview ? ' is-dark' : ''}`}
        aria-busy={loading}
        data-slot={definition.slot}
      >
        {src && (
          <Image
            src={src}
            alt={t('brandingPage.previewAlt', { title: definition.title })}
            preview={{ open: previewOpen, onOpenChange: setPreviewOpen, mask: null }}
          />
        )}
        {error && <Button onClick={retry}>{t('brandingPage.retryImage')}</Button>}
      </div>
      <small>
        {definition.slot === 'favicon'
          ? 'PNG / ICO · ≤ 512 KB · ≤ 512 × 512 px'
          : 'PNG / JPEG / WebP · ≤ 2 MB · ≤ 4096 × 4096 px'}
      </small>
      <div className="branding-asset-actions">
        <Button
          type="text"
          disabled={!src}
          icon={<Eye size={16} />}
          onClick={() => setPreviewOpen(true)}
        >
          {t('brandingPage.assetHoverPreview')}
        </Button>
        {resetAction}
        <BrandingAssetCropUpload
          slot={definition.slot}
          accept={definition.accept}
          labels={labels}
          disabled={disabled}
          beforeUpload={onUpload}
        >
          <Button
            variant="outlined"
            icon={<UploadIcon size={16} />}
            loading={busy}
            disabled={disabled}
          >
            {t(customAsset ? 'brandingPage.replace' : 'brandingPage.assetHoverUpload')}
          </Button>
        </BrandingAssetCropUpload>
      </div>
    </>
  );
}

function profileToForm(profile: BrandingProfile): BrandingFormValues {
  const request = profileToUpdateRequest(profile);
  const { loginStoryLines, ...rest } = request;
  return {
    ...rest,
    loginStoryText: loginStoryLines.join('\n')
  };
}

function formToRequest(values: BrandingFormValues): UpdateBrandingProfileRequest {
  const { loginStoryText, ...rest } = values;
  return {
    ...rest,
    loginStoryLines: storyLinesFromText(loginStoryText)
  };
}

function storyLinesFromText(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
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

function BrandingLeaveGuard({ approved }: { approved?: () => boolean }) {
  const { t } = useTranslation();
  const blocker = useBlocker(() => !approved?.());
  return (
    <Modal
      open={blocker.state === 'blocked'}
      title={t('brandingPage.unsavedLeave')}
      okText={t('brandingPage.discardLeave')}
      cancelText={t('brandingPage.keepEditing')}
      okButtonProps={{ danger: true }}
      onOk={() => {
        if (blocker.state === 'blocked') blocker.proceed();
      }}
      onCancel={() => {
        if (blocker.state === 'blocked') blocker.reset();
      }}
    />
  );
}

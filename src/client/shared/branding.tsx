import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import {
  apiBaseUrl,
  apiErrorFromResponse,
  apiQuery,
  apiRemove,
  apiRequest,
  apiResponse,
  apiUpdate
} from './api/client';
import { ApiError } from './api/errors';
import { hostCapability } from './host/hostCapabilities';
import { withRequestDeadline } from './api/requestDeadline';
import brandLogoUrl from './assets/keeco-logo.png';
import brandLogoDarkUrl from './assets/keeco-logo-dark.png';
import logoMarkUrl from './assets/logo-mark.png';

export type BrandingAssetSlot = 'logo' | 'logo_dark' | 'logo_mark' | 'favicon' | 'login_background';

export interface BrandingAsset {
  slot: BrandingAssetSlot;
  url?: string;
  contentType: string;
  byteSize: number;
  revision: number;
  updatedAt?: string;
}

export interface BrandingProfile {
  profileKey: string;
  companyName: string;
  companyShortName: string;
  productName: string;
  productShortName: string;
  loginCardSubtitle: string;
  loginStoryLines: string[];
  adminTitle: string;
  appTitle: string;
  defaultLocale: string;
  themeColor: string;
  copyrightText: string;
  supportEmail: string;
  supportUrl: string;
  privacyUrl: string;
  termsUrl: string;
  icpNumber: string;
  revision: number;
  assets: Partial<Record<BrandingAssetSlot, BrandingAsset>>;
  updatedAt?: string;
}

export type UpdateBrandingProfileRequest = Omit<
  BrandingProfile,
  'profileKey' | 'revision' | 'assets' | 'updatedAt'
>;

export const defaultBrandingProfile: BrandingProfile = {
  profileKey: 'platform-default',
  companyName: 'KeeCo',
  companyShortName: 'KeeCo',
  productName: 'KeeCo',
  productShortName: 'KeeCo',
  loginCardSubtitle: '使用你的账号继续',
  loginStoryLines: [
    '每一程，都从一束微光启航',
    '我们循光相遇，在彼此眼中认出方向',
    '从一句回应开始，到一路并肩守望',
    '智能记住每次选择，也听见未说的愿望',
    '散落的经验，在一次次同行中汇成回响',
    '一个人的灵感，渐渐点亮众人的星芒',
    '记忆开始沉淀，智慧由此生长',
    '我们一步步向前，终将抵达更远的地方',
    '当今天终于成为曾经向往的模样',
    '新的故事，又从下一束微光启航'
  ],
  adminTitle: 'KeeCo 管理台',
  appTitle: 'KeeCo',
  defaultLocale: 'zh-CN',
  themeColor: '#3264D6',
  copyrightText: '© 2026 KeeCo',
  supportEmail: '',
  supportUrl: '',
  privacyUrl: '',
  termsUrl: '',
  icpNumber: '',
  revision: 1,
  assets: {}
};

export const brandingApi = {
  publicProfile: () =>
    hostCapability('mobileRuntime')
      ? Promise.resolve(defaultBrandingProfile)
      : apiQuery<BrandingProfile>('/api/public/v1/branding', {
          unauthenticated: true,
          // Revalidate the public ETag so “save and apply” is visible immediately
          // without throwing away the browser's cached response body.
          cache: 'no-cache'
        }),
  manageProfile: (hostId?: string) =>
    apiQuery<BrandingProfile>('/api/center/v1/branding', {
      query: hostId ? { hostId } : undefined
    }),
  updateProfile: (body: UpdateBrandingProfileRequest, hostId?: string) =>
    apiUpdate<BrandingProfile>('/api/center/v1/branding/update', body, {
      query: hostId ? { hostId } : undefined
    }),
  uploadAsset: (slot: BrandingAssetSlot, file: File, hostId?: string) =>
    uploadBrandingAsset(slot, file, hostId),
  resetAsset: (slot: BrandingAssetSlot, hostId?: string) =>
    apiRemove<void>('/api/center/v1/branding/assets/delete', {
      query: { ...(hostId ? { hostId } : undefined), slot: slot }
    })
};

interface BrandingContextValue {
  profile: BrandingProfile;
  loading: boolean;
  error: ApiError | null;
  reload: () => Promise<BrandingProfile>;
}

const BrandingContext = createContext<BrandingContextValue>({
  profile: defaultBrandingProfile,
  loading: false,
  error: null,
  reload: async () => defaultBrandingProfile
});

const brandingUpdatedEvent = 'keeco:branding-updated';

function publishBrandingProfile(profile: BrandingProfile) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<BrandingProfile>(brandingUpdatedEvent, { detail: profile }));
}

export function BrandingProvider({ app, children }: { app: 'admin' | 'app'; children: ReactNode }) {
  const [profile, setProfile] = useState(defaultBrandingProfile);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const reload = useCallback(async () => {
    try {
      const response = await brandingApi.publicProfile();
      const next = normalizeBrandingProfile(response);
      setProfile(next);
      setError(null);
      publishBrandingProfile(next);
      return next;
    } catch (reason) {
      const apiError =
        reason instanceof ApiError ? reason : new ApiError(0, '品牌配置暂不可用，已使用默认品牌');
      setError(apiError);
      setProfile(defaultBrandingProfile);
      return defaultBrandingProfile;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const applyPublished = (event: Event) => {
      const detail = (event as CustomEvent<BrandingProfile>).detail;
      if (!detail || typeof detail !== 'object') return;
      setProfile(normalizeBrandingProfile(detail));
      setError(null);
    };
    window.addEventListener(brandingUpdatedEvent, applyPublished);
    return () => window.removeEventListener(brandingUpdatedEvent, applyPublished);
  }, []);

  useEffect(() => {
    applyBrandingToDocument(profile, app);
  }, [app, profile]);

  const value = useMemo(
    () => ({ profile, loading, error, reload }),
    [error, loading, profile, reload]
  );
  return <BrandingContext.Provider value={value}>{children}</BrandingContext.Provider>;
}

export function useBranding() {
  return useContext(BrandingContext);
}

const brandingImageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/x-icon'];

/** A browser img cannot send the credential audience required for management reads. */
export function useManagedBrandingAsset(
  hostId: string | undefined,
  slot: BrandingAssetSlot,
  asset?: BrandingProfile['assets'][BrandingAssetSlot]
) {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((previous) => previous + 1), []);
  const revision = asset?.revision;
  const updatedAt = asset?.updatedAt;
  const request = useMemo(
    () => (revision === undefined ? null : { hostId, slot, revision, updatedAt, attempt }),
    [hostId, slot, revision, updatedAt, attempt]
  );
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    src: string;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void withRequestDeadline(controller.signal, 30000, async (signal) => {
      const response = await apiResponse('/api/center/v1/branding/assets', {
        query: { hostId: request.hostId, slot: request.slot },
        headers: { Accept: brandingImageTypes.join(', ') },
        signal
      });
      if (!response.ok) throw await apiErrorFromResponse(response);
      if (!brandingImageTypes.includes(response.headers.get('content-type') ?? '')) {
        throw new ApiError(502, '品牌图片格式无效');
      }
      return response.blob();
    })
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setResult({ request, src: objectUrl, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({
          request,
          src: '',
          error: error instanceof ApiError ? error.message : '品牌图片读取失败'
        });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [request]);

  if (!request) return { src: defaultBrandingAsset(slot), loading: false, error: null, retry };
  // Host switches clear the old preview in the same render, before effect cleanup.
  if (result?.request !== request) return { src: '', loading: true, error: null, retry };
  return { src: result.src, loading: false, error: result.error, retry };
}

export function resolveBrandingAsset(
  profile: BrandingProfile,
  slot: BrandingAssetSlot,
  fallback?: string
): string {
  const asset = profile.assets[slot];
  // The current API returns asset metadata; legacy profiles can also carry a
  // URL. Include the update time as well: deleting and re-uploading an asset
  // restarts its slot revision and must not reuse an earlier cache entry.
  const value =
    asset?.url ??
    (asset
      ? `/api/public/v1/branding/assets?${new URLSearchParams({
          slot,
          v: `${asset.revision}${asset.updatedAt ? `-${asset.updatedAt}` : ''}`
        })}`
      : undefined);
  if (!value) return fallback ?? defaultBrandingAsset(slot);
  if (/^(?:https?:|data:|blob:)/.test(value)) return value;
  return `${apiBaseUrl()}${value}`;
}

export function defaultBrandingAsset(slot: BrandingAssetSlot): string {
  if (slot === 'logo_dark') return brandLogoDarkUrl;
  if (slot === 'logo_mark') return logoMarkUrl;
  if (slot === 'favicon') return import.meta.env.VITE_DEFAULT_FAVICON_URL;
  if (slot === 'login_background') return '';
  return brandLogoUrl;
}

export function profileToUpdateRequest(profile: BrandingProfile): UpdateBrandingProfileRequest {
  return {
    companyName: profile.companyName,
    companyShortName: profile.companyShortName,
    productName: profile.productName,
    productShortName: profile.productShortName,
    loginCardSubtitle: profile.loginCardSubtitle,
    loginStoryLines: profile.loginStoryLines,
    adminTitle: profile.adminTitle,
    appTitle: profile.appTitle,
    defaultLocale: profile.defaultLocale,
    themeColor: profile.themeColor,
    copyrightText: profile.copyrightText,
    supportEmail: profile.supportEmail,
    supportUrl: profile.supportUrl,
    privacyUrl: profile.privacyUrl,
    termsUrl: profile.termsUrl,
    icpNumber: profile.icpNumber
  };
}

function normalizeBrandingProfile(value: BrandingProfile): BrandingProfile {
  return {
    ...defaultBrandingProfile,
    ...value,
    loginStoryLines:
      Array.isArray(value.loginStoryLines) && value.loginStoryLines.length > 0
        ? value.loginStoryLines.filter(
            (line): line is string => typeof line === 'string' && Boolean(line.trim())
          )
        : defaultBrandingProfile.loginStoryLines,
    assets: value.assets && typeof value.assets === 'object' ? value.assets : {}
  };
}

function applyBrandingToDocument(profile: BrandingProfile, app: 'admin' | 'app') {
  if (typeof document === 'undefined') return;
  document.title = app === 'admin' ? profile.adminTitle : profile.appTitle;
  document.documentElement.style.setProperty('--keeco-brand-theme-color', profile.themeColor);
  upsertMetaThemeColor(profile.themeColor);
  upsertIcon('icon', resolveBrandingAsset(profile, 'favicon'));
  upsertIcon('apple-touch-icon', resolveBrandingAsset(profile, 'logo_mark'));
}

function upsertMetaThemeColor(color: string) {
  let element = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!element) {
    element = document.createElement('meta');
    element.name = 'theme-color';
    document.head.appendChild(element);
  }
  element.content = color;
}

function upsertIcon(rel: 'icon' | 'apple-touch-icon', href: string) {
  const [existing, ...duplicates] = document.querySelectorAll<HTMLLinkElement>(
    `link[rel~="${rel}"]`
  );
  const element = existing ?? document.createElement('link');
  for (const duplicate of duplicates) duplicate.remove();
  element.rel = rel;
  if (element.getAttribute('href') !== href) element.href = href;
  // Uploaded icons can change format and dimensions. Keep a single candidate
  // without hints inherited from a previous icon or a legacy HTML entry.
  element.removeAttribute('type');
  element.removeAttribute('sizes');
  if (!element.isConnected) document.head.appendChild(element);
}

async function uploadBrandingAsset(
  slot: BrandingAssetSlot,
  file: File,
  hostId?: string
): Promise<BrandingAsset> {
  const prepared = await prepareBrandingUploadFile(slot, file);
  return apiRequest<BrandingAsset>('/api/center/v1/branding/assets/upsert', {
    method: 'POST',
    query: { hostId, slot },
    headers: { 'Content-Type': prepared.type || 'application/octet-stream' },
    rawBody: prepared
  });
}

const FAVICON_MAX_EDGE = 512;
const MARK_MAX_EDGE = 512;
const LOGO_MAX_EDGE = 2048;
const BACKGROUND_MAX_EDGE = 3840;

function maxEdgeForSlot(slot: BrandingAssetSlot): number {
  switch (slot) {
    case 'favicon':
      return FAVICON_MAX_EDGE;
    case 'logo_mark':
      return MARK_MAX_EDGE;
    case 'login_background':
      return BACKGROUND_MAX_EDGE;
    case 'logo':
    case 'logo_dark':
      return LOGO_MAX_EDGE;
  }
}

async function prepareBrandingUploadFile(slot: BrandingAssetSlot, file: File): Promise<File> {
  if (typeof createImageBitmap !== 'function') return file;
  const limit = maxEdgeForSlot(slot);
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const maxEdge = Math.max(bitmap.width, bitmap.height);
      if (maxEdge <= limit) return file;
      const scale = limit / maxEdge;
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const blob = await rasterizeBitmap(bitmap, width, height);
      if (!blob) return file;
      return new File([blob], normalizeRasterFileName(file.name), {
        type: 'image/png',
        lastModified: Date.now()
      });
    } finally {
      bitmap.close();
    }
  } catch {
    return file;
  }
}

async function rasterizeBitmap(
  bitmap: ImageBitmap,
  width: number,
  height: number
): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, width, height);
    return canvas.convertToBlob({ type: 'image/png' });
  }
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(bitmap, 0, 0, width, height);
  return await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

function normalizeRasterFileName(name: string): string {
  const base = name.replace(/\.[^.]+$/, '').trim() || 'branding-asset';
  return `${base}.png`;
}

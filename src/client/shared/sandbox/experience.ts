import type { AgentExperienceSurface, AgentExperienceSurfaceKind } from '../api/types';
import { interfaceCopy } from '../interfaceCopy';

/** Live workspace runtime states (non-terminal). */
export type UnifiedWorkspaceRuntimeState =
  'starting' | 'queued' | 'blocked' | 'suspended' | 'degraded' | 'failed' | 'running';

/**
 * Observation presentation states. Live set matches workspace; terminal
 * `succeeded` is the completion semantic and must never render as running.
 */
export type UnifiedObservationStatus = UnifiedWorkspaceRuntimeState | 'succeeded';

export type ExperienceSurfaceKind = AgentExperienceSurfaceKind;

export type ExperiencePresentationMode =
  | 'chat_panel'
  | 'embedded_frame'
  | 'top_level_frame'
  | 'api_contract'
  | 'files_browser'
  | 'terminal_session'
  | 'logs_stream'
  | 'metrics_panel';

export interface ResolvedExperienceSurface {
  id: string;
  kind: ExperienceSurfaceKind;
  title: string;
  /** ServiceRoute identity from ExperienceSpec; never a product SPA constant. */
  serviceName: string;
  /** Normalized service-relative path (leading slash, no absolute URL). */
  servicePath: string;
  presentation: ExperiencePresentationMode;
}

export interface ExperienceResolution {
  installationId: string;
  workspacePath: string;
  primary: ResolvedExperienceSurface;
  surfaces: ResolvedExperienceSurface[];
  active: ResolvedExperienceSurface;
}

export type ExperienceResolutionErrorCode =
  | 'installation_required'
  | 'empty_surfaces'
  | 'no_closed_surface'
  | 'preferred_surface_missing'
  | 'invalid_service_path'
  | 'missing_service_route'
  | 'launch_target_required'
  | 'absolute_surface_path_forbidden';

export type ExperienceResolutionResult =
  | { ok: true; value: ExperienceResolution }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string };

export type ServiceRouteTargetResult =
  | { ok: true; value: { stableUrl: string; embeddedUrl: string } }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string };

export type ServiceRouteStreamTargetResult =
  | {
      ok: true;
      value: {
        stableUrl: string;
        /** Same-origin relative ServiceRoute path; never a placeholder host. */
        streamPath: string;
        protocol: 'websocket';
      };
    }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string };

export type ExperienceFramePolicy = {
  sandbox: string;
  /**
   * iframe `allow` attribute syntax (Feature Policy allowlist).
   * Not the HTTP Permissions-Policy header grammar (`feature=()`).
   */
  iframeAllow: string;
  referrerPolicy: 'no-referrer';
};

/** Hardened iframe policy: never combine allow-scripts with allow-same-origin. */
export const WORKSPACE_EMBEDDED_FRAME_POLICY: ExperienceFramePolicy = {
  sandbox: 'allow-scripts allow-forms allow-popups allow-downloads',
  iframeAllow: "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'",
  referrerPolicy: 'no-referrer'
};

/**
 * Edge CSP / Permissions-Policy contracts. Enforced by deploy/edge — not by
 * JS constants alone.
 *
 * img-src must allow data: (Office slide/theme SVG previews) and blob:
 * (composer attachment thumbs). Without an explicit img-src, default-src
 * 'self' blocks those URLs and the preview renders as a broken image.
 */
export const WORKSPACE_EDGE_CSP_FRAME_SRC = "'self'";
export const WORKSPACE_EDGE_CSP_IMG_SRC = "'self' data: blob:";
// The product SPA offers voice capture; embedded workspaces keep microphone 'none'.
export const WORKSPACE_EDGE_PERMISSIONS_POLICY =
  'camera=(), microphone=(self), geolocation=(), payment=()';

const surfaceRank = new Map<ExperienceSurfaceKind, number>([
  ['workspace', 0],
  ['chat', 1],
  ['files', 2],
  ['terminal', 3],
  ['api', 4],
  ['logs', 5],
  ['metrics', 6]
]);

const closedKinds = new Set<ExperienceSurfaceKind>([
  'chat',
  'workspace',
  'api',
  'files',
  'terminal',
  'logs',
  'metrics'
]);

const presentationByKind = new Map<ExperienceSurfaceKind, ExperiencePresentationMode>([
  ['chat', 'chat_panel'],
  ['workspace', 'embedded_frame'],
  ['api', 'api_contract'],
  ['files', 'files_browser'],
  ['terminal', 'terminal_session'],
  ['logs', 'logs_stream'],
  ['metrics', 'metrics_panel']
]);

export function appWorkspacePath(installationId: string, surfaceId?: string): string {
  const id = installationId.trim();
  if (!id) {
    throw new Error(interfaceCopy('缺少工作区安装标识。'));
  }
  const base = `/workspace?installation=${encodeURIComponent(id)}`;
  const surface = surfaceId?.trim();
  return surface ? `${base}&surface=${encodeURIComponent(surface)}` : base;
}

/** Fail-closed ExperienceSpec resolution; never rewrites product SPA paths. */
export function resolveExperienceSurfaces(
  installationId: string,
  surfaces: AgentExperienceSurface[],
  preferredSurfaceId?: string
): ExperienceResolution {
  const result = tryResolveExperienceSurfaces(installationId, surfaces, preferredSurfaceId);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.value;
}

export function tryResolveExperienceSurfaces(
  installationId: string,
  surfaces: AgentExperienceSurface[],
  preferredSurfaceId?: string
): ExperienceResolutionResult {
  const id = installationId.trim();
  if (!id) {
    return {
      ok: false,
      code: 'installation_required',
      message: interfaceCopy('缺少工作区安装标识。')
    };
  }
  if (!Array.isArray(surfaces) || surfaces.length === 0) {
    return {
      ok: false,
      code: 'empty_surfaces',
      message: interfaceCopy('工作区没有可展示的页面。')
    };
  }

  const closed: ResolvedExperienceSurface[] = [];
  for (const surface of surfaces) {
    const normalized = normalizeSurface(surface);
    if (!normalized.ok) {
      if (normalized.code === 'no_closed_surface') {
        continue;
      }
      return normalized;
    }
    closed.push(normalized.value);
  }
  closed.sort(
    (left, right) =>
      (surfaceRank.get(left.kind) ?? 99) - (surfaceRank.get(right.kind) ?? 99) ||
      left.id.localeCompare(right.id)
  );
  if (closed.length === 0) {
    return {
      ok: false,
      code: 'no_closed_surface',
      message: interfaceCopy('工作区配置中没有可展示的页面。')
    };
  }

  const primary = closed[0];
  const preferred = preferredSurfaceId?.trim();
  let active = primary;
  if (preferred) {
    const matched = closed.find((item) => item.id === preferred);
    if (!matched) {
      return {
        ok: false,
        code: 'preferred_surface_missing',
        message: interfaceCopy('所选页面“{{v0}}”不在这个智能体的页面配置中。', { v0: preferred })
      };
    }
    active = matched;
  }

  return {
    ok: true,
    value: {
      installationId: id,
      workspacePath: appWorkspacePath(id, active.id),
      primary,
      surfaces: closed,
      active
    }
  };
}

export function mapObservationUnifiedStatus(
  status: string | undefined | null
): UnifiedObservationStatus {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'blocked':
      return 'blocked';
    case 'suspended':
      return 'suspended';
    case 'degraded':
      return 'degraded';
    case 'failed':
      return 'failed';
    case 'running':
      return 'running';
    case 'succeeded':
      return 'succeeded';
    case 'starting':
    default:
      return 'starting';
  }
}

/**
 * Compose a ServiceRoute launch target (backend-authorized) with a
 * service-relative ExperienceSpec path. Absolute http(s) surface paths are
 * rejected — surfaces cannot inject arbitrary URLs.
 */
export function resolveServiceRouteTarget(input: {
  launchTargetUrl: string;
  surface: ResolvedExperienceSurface;
}): { stableUrl: string; embeddedUrl: string } {
  const result = tryResolveServiceRouteTarget(input);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.value;
}

export function tryResolveServiceRouteTarget(input: {
  launchTargetUrl: string;
  surface: ResolvedExperienceSurface;
}): ServiceRouteTargetResult {
  const stableUrl = input.launchTargetUrl.trim();
  if (!stableUrl) {
    return {
      ok: false,
      code: 'launch_target_required',
      message: interfaceCopy('缺少工作区服务地址。')
    };
  }
  const root = assertAuthorizedLaunchRoot(stableUrl);
  if (!root.ok) {
    return root;
  }
  if (!input.surface.serviceName.trim()) {
    return {
      ok: false,
      code: 'missing_service_route',
      message: interfaceCopy('工作区服务标识缺失。')
    };
  }
  const pathResult = normalizeServiceRelativePath(input.surface.servicePath);
  if (!pathResult.ok) {
    return pathResult;
  }
  if (pathResult.value === '/') {
    return {
      ok: true,
      value: {
        stableUrl,
        embeddedUrl: root.value
      }
    };
  }
  const joined = joinUnderAuthorizedRouteRoot(root.value, pathResult.value);
  if (!joined.ok) {
    return joined;
  }
  return {
    ok: true,
    value: {
      stableUrl,
      embeddedUrl: joined.value
    }
  };
}

/**
 * Compose an authorized streaming ServiceRoute target. Returns a same-origin
 * relative streamPath under the launch route root. Browser code must call
 * resolveBrowserWebSocketUrl with the page origin — never invent hosts here.
 */
export function tryResolveServiceRouteStreamTarget(input: {
  launchTargetUrl: string;
  surface: ResolvedExperienceSurface;
  streamPath?: string;
}): ServiceRouteStreamTargetResult {
  const httpTarget = tryResolveServiceRouteTarget({
    launchTargetUrl: input.launchTargetUrl,
    surface: {
      ...input.surface,
      servicePath: input.streamPath?.trim() || input.surface.servicePath
    }
  });
  if (!httpTarget.ok) {
    return httpTarget;
  }
  const streamPath = httpTarget.value.embeddedUrl;
  if (!streamPath.startsWith('/') || streamPath.startsWith('//')) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务路径必须是相对路径。')
    };
  }
  return {
    ok: true,
    value: {
      stableUrl: httpTarget.value.stableUrl,
      streamPath,
      protocol: 'websocket'
    }
  };
}

export function resolveServiceRouteStreamTarget(input: {
  launchTargetUrl: string;
  surface: ResolvedExperienceSurface;
  streamPath?: string;
}): { stableUrl: string; streamPath: string; protocol: 'websocket' } {
  const result = tryResolveServiceRouteStreamTarget(input);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.value;
}

/**
 * Browser-boundary WebSocket URL construction from an authorized relative
 * ServiceRoute path and the real page origin. Rejects absolute/network paths.
 */
export function resolveBrowserWebSocketUrl(streamPath: string, pageOrigin: string): string | null {
  const path = streamPath.trim();
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  if (path.includes('?') || path.includes('#') || path.includes('\\')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  let origin: URL;
  try {
    origin = new URL(pageOrigin);
  } catch {
    return null;
  }
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return null;
  if (origin.username || origin.password) return null;
  const wsProtocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${origin.host}${path}`;
}

export function presentationContractFor(
  kind: ExperienceSurfaceKind
): ExperiencePresentationMode | null {
  return presentationByKind.get(kind) ?? null;
}

type NormalizeResult =
  | { ok: true; value: ResolvedExperienceSurface }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string };

function normalizeSurface(surface: AgentExperienceSurface): NormalizeResult {
  if (!surface || typeof surface !== 'object') {
    return {
      ok: false,
      code: 'no_closed_surface',
      message: interfaceCopy('工作区页面定义无效。')
    };
  }
  const id = typeof surface.id === 'string' ? surface.id.trim() : '';
  const kind = surface.kind;
  const title = typeof surface.title === 'string' ? surface.title.trim() : '';
  const serviceName = typeof surface.serviceName === 'string' ? surface.serviceName.trim() : '';
  const rawPath = typeof surface.path === 'string' ? surface.path : '';

  if (!id || !title || !closedKinds.has(kind)) {
    return {
      ok: false,
      code: 'no_closed_surface',
      message: interfaceCopy('这个工作区页面类型不受支持。')
    };
  }
  // Platform-native chat surfaces are rendered by the employee shell and do
  // not need a network ServiceRoute. Every other surface still fails closed.
  if (!serviceName && kind !== 'chat') {
    return {
      ok: false,
      code: 'missing_service_route',
      message: interfaceCopy('工作区页面缺少服务标识（{{v0}}）。', { v0: id })
    };
  }
  const pathResult = normalizeServiceRelativePath(rawPath);
  if (!pathResult.ok) {
    return pathResult;
  }
  const presentation = presentationByKind.get(kind);
  if (!presentation) {
    return {
      ok: false,
      code: 'no_closed_surface',
      message: interfaceCopy('工作区页面类型“{{v0}}”没有可用的展示方式。', { v0: kind })
    };
  }
  return {
    ok: true,
    value: {
      id,
      kind,
      title,
      serviceName,
      servicePath: pathResult.value,
      presentation
    }
  };
}

function normalizeServiceRelativePath(
  raw: string
):
  | { ok: true; value: string }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: '/' };
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.startsWith('//') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return {
      ok: false,
      code: 'absolute_surface_path_forbidden',
      message: interfaceCopy('工作区页面路径必须是站内相对路径，不能使用完整网址。')
    };
  }
  if (
    trimmed.includes('\\') ||
    /%2e/i.test(trimmed) ||
    /%2f/i.test(trimmed) ||
    /%5c/i.test(trimmed)
  ) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区页面路径不安全。')
    };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区页面路径编码无效。')
    };
  }
  if (
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.includes('?') ||
    decoded.includes('#') ||
    decoded.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区页面路径不安全。')
    };
  }
  const withSlash = decoded.startsWith('/') ? decoded : `/${decoded}`;
  const segments = withSlash
    .split('/')
    .filter((segment, index) => index === 0 || segment.length > 0);
  const normalized = segments.join('/') || '/';
  return { ok: true, value: normalized === '' ? '/' : normalized };
}

function assertAuthorizedLaunchRoot(
  launchTargetUrl: string
):
  | { ok: true; value: string }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string } {
  const trimmed = launchTargetUrl.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'launch_target_required',
      message: interfaceCopy('缺少工作区服务地址。')
    };
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.startsWith('//') ||
    !trimmed.startsWith('/')
  ) {
    return {
      ok: false,
      code: 'absolute_surface_path_forbidden',
      message: interfaceCopy('工作区服务地址必须是同源相对路径。')
    };
  }
  if (
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务地址不能包含查询参数、片段或分隔符。')
    };
  }
  if (/%2e/i.test(trimmed) || /%2f/i.test(trimmed) || /%5c/i.test(trimmed)) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务地址包含编码后的分隔符。')
    };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务地址编码无效。')
    };
  }
  if (
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.includes('?') ||
    decoded.includes('#') ||
    decoded.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务地址不安全。')
    };
  }
  return normalizeUrlPathname(decoded);
}

function joinUnderAuthorizedRouteRoot(
  authorizedRootPath: string,
  servicePath: string
):
  | { ok: true; value: string }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string } {
  const rootPath = normalizeUrlPathname(authorizedRootPath);
  if (!rootPath.ok) {
    return rootPath;
  }
  const childPath = servicePath === '/' ? '' : servicePath;
  const joinedPathname = childPath
    ? `${rootPath.value.replace(/\/$/, '')}${childPath.startsWith('/') ? childPath : `/${childPath}`}`
    : rootPath.value;
  const joined = normalizeUrlPathname(joinedPathname);
  if (!joined.ok) {
    return joined;
  }
  const rootPrefix = rootPath.value.endsWith('/') ? rootPath.value : `${rootPath.value}/`;
  const candidate = joined.value.endsWith('/') ? joined.value : `${joined.value}/`;
  if (joined.value !== rootPath.value && !candidate.startsWith(rootPrefix)) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务地址超出了授权范围。')
    };
  }
  return { ok: true, value: joined.value };
}

function normalizeUrlPathname(
  pathname: string
):
  | { ok: true; value: string }
  | { ok: false; code: ExperienceResolutionErrorCode; message: string } {
  if (!pathname.startsWith('/') || pathname.includes('\\') || pathname.includes('\0')) {
    return {
      ok: false,
      code: 'invalid_service_path',
      message: interfaceCopy('工作区服务路径不安全。')
    };
  }
  const segments: string[] = [];
  for (const segment of pathname.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      return {
        ok: false,
        code: 'invalid_service_path',
        message: interfaceCopy('工作区服务路径包含相对目录。')
      };
    }
    if (/%2e/i.test(segment) || /%2f/i.test(segment) || /%5c/i.test(segment)) {
      return {
        ok: false,
        code: 'invalid_service_path',
        message: interfaceCopy('工作区服务路径包含编码后的分隔符。')
      };
    }
    segments.push(segment);
  }
  return { ok: true, value: `/${segments.join('/')}` };
}

import {
  tryResolveServiceRouteTarget,
  type ResolvedExperienceSurface
} from '@keeco/shared/sandbox/experience';
import { getActiveTenantScope, type PlatformJsonValue } from '@keeco/shared/api';

export type ArtifactWorkspaceResolution =
  { ok: true; stableUrl: string; embeddedUrl: string } | { ok: false; message: string };

export function resolveArtifactWorkspace(
  payload: PlatformJsonValue,
  surface: ResolvedExperienceSurface
): ArtifactWorkspaceResolution | null {
  if (!payload || Array.isArray(payload) || typeof payload !== 'object') return null;
  const sandboxId = payload.sandboxId;
  const serviceName = payload.serviceName;
  if (sandboxId === undefined && serviceName === undefined) return null;
  if (
    typeof sandboxId !== 'string' ||
    !/^[A-Za-z0-9]{12}$/.test(sandboxId) ||
    typeof serviceName !== 'string' ||
    !/^[a-z][a-z0-9-]{0,62}$/.test(serviceName) ||
    payload.ready !== true ||
    serviceName !== surface.serviceName
  ) {
    return {
      ok: false,
      message: 'AgentExecution 返回的 Sandbox/ServiceRoute 身份不完整或与 ExperienceSpec 不一致。'
    };
  }
  const routes = payload.routes;
  if (
    !Array.isArray(routes) ||
    !routes.some(
      (route) =>
        route &&
        !Array.isArray(route) &&
        typeof route === 'object' &&
        route.serviceName === serviceName &&
        route.state === 'active'
    )
  ) {
    return { ok: false, message: 'AgentExecution 尚未提供同代且处于 active 状态的 ServiceRoute。' };
  }
  const tenantScope = getActiveTenantScope();
  const scopeQuery = tenantScope ? `?tid=${encodeURIComponent(tenantScope)}` : '';
  const stableUrl = `/api/self/v1/workspace/sandboxes/${encodeURIComponent(sandboxId)}/services/${encodeURIComponent(serviceName)}/${scopeQuery}`;
  const target = tryResolveServiceRouteTarget({ launchTargetUrl: stableUrl, surface });
  if (!target.ok) return { ok: false, message: target.message };
  return { ok: true, ...target.value };
}

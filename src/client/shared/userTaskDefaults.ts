import { useSyncExternalStore } from 'react';
import type { UserTaskDefaultsView } from '@keeco/shared/api';
import type { ToolApprovalMode } from '@keeco/contracts';

export type CollaborationPermissionMode = ToolApprovalMode;
export type CollaborationThinkingMode = 'low' | 'standard' | 'high';
export type CollaborationSpeedMode = 'fast' | 'balanced' | 'stable';

export interface UserTaskDefaults {
  modelId: string;
  permission: CollaborationPermissionMode;
  thinking: CollaborationThinkingMode;
  speed: CollaborationSpeedMode;
  pluginIds: string[];
}

export const userTaskDefaultsStorageKey = 'keeco.app.task-preferences';
const legacyStorageKey = 'tlaic.app.collaboration-defaults';
export const DEFAULT_AGENT_MODEL_ID = 'auto';

export const defaultUserTaskDefaults: UserTaskDefaults = {
  modelId: DEFAULT_AGENT_MODEL_ID,
  permission: 'on_risk',
  thinking: 'standard',
  speed: 'balanced',
  pluginIds: []
};

export const collaborationThinkingLabels: Record<CollaborationThinkingMode, string> = {
  low: '低',
  standard: '标准',
  high: '高'
};

export const collaborationSpeedLabels: Record<CollaborationSpeedMode, string> = {
  fast: '快速',
  balanced: '平衡',
  stable: '稳定'
};

const permissionModes = new Set<CollaborationPermissionMode>([
  'always_ask',
  'on_demand',
  'on_risk',
  'full_access'
]);
const thinkingModes = new Set<CollaborationThinkingMode>(['low', 'standard', 'high']);
const speedModes = new Set<CollaborationSpeedMode>(['fast', 'balanced', 'stable']);

// Values persisted by older builds used zh-CN labels; migrate them once so
// existing user choices survive the switch to wire-canonical storage.
const legacyPermission: Record<string, CollaborationPermissionMode> = {
  请求批准: 'always_ask',
  帮我批准: 'on_demand',
  完全访问: 'full_access'
};
const legacyThinking: Record<string, CollaborationThinkingMode> = {
  低: 'low',
  标准: 'standard',
  高: 'high'
};
const legacySpeed: Record<string, CollaborationSpeedMode> = {
  快速: 'fast',
  平衡: 'balanced',
  稳定: 'stable'
};

const listeners = new Set<() => void>();
let snapshot: UserTaskDefaults = defaultUserTaskDefaults;
let volatileSnapshot = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function normalizeUserTaskDefaults(value: unknown): UserTaskDefaults {
  if (!isRecord(value)) return defaultUserTaskDefaults;
  const modelId =
    typeof value.modelId === 'string' && value.modelId.trim()
      ? value.modelId
      : defaultUserTaskDefaults.modelId;
  const rawPermission = String(value.permission ?? '');
  const rawThinking = String(value.thinking ?? '');
  const rawSpeed = String(value.speed ?? '');
  const permission = permissionModes.has(rawPermission as CollaborationPermissionMode)
    ? (rawPermission as CollaborationPermissionMode)
    : (legacyPermission[rawPermission] ?? defaultUserTaskDefaults.permission);
  const thinking = thinkingModes.has(rawThinking as CollaborationThinkingMode)
    ? (rawThinking as CollaborationThinkingMode)
    : (legacyThinking[rawThinking] ?? defaultUserTaskDefaults.thinking);
  const speed = speedModes.has(rawSpeed as CollaborationSpeedMode)
    ? (rawSpeed as CollaborationSpeedMode)
    : (legacySpeed[rawSpeed] ?? defaultUserTaskDefaults.speed);
  const pluginIds = Array.isArray(value.pluginIds)
    ? [
        ...new Set(
          value.pluginIds
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        )
      ].sort()
    : [];
  return { modelId, permission, thinking, speed, pluginIds };
}

function sameDefaults(left: UserTaskDefaults, right: UserTaskDefaults) {
  return (
    left.modelId === right.modelId &&
    left.permission === right.permission &&
    left.thinking === right.thinking &&
    left.speed === right.speed &&
    left.pluginIds.length === right.pluginIds.length &&
    left.pluginIds.every((value, index) => value === right.pluginIds[index])
  );
}

export function sameUserTaskDefaults(left: UserTaskDefaults, right: UserTaskDefaults) {
  return sameDefaults(left, right);
}

function readStoredDefaults(): UserTaskDefaults {
  try {
    const raw =
      window.localStorage.getItem(userTaskDefaultsStorageKey) ??
      window.localStorage.getItem(legacyStorageKey);
    if (!raw) return defaultUserTaskDefaults;
    return normalizeUserTaskDefaults({ ...JSON.parse(raw), modelId: 'auto' });
  } catch {
    return defaultUserTaskDefaults;
  }
}

export function readUserTaskDefaults() {
  if (volatileSnapshot) return snapshot;
  const next = readStoredDefaults();
  if (sameDefaults(snapshot, next)) return snapshot;
  snapshot = next;
  return snapshot;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const storageChanged = (event: StorageEvent) => {
    if (
      event.key !== null &&
      event.key !== userTaskDefaultsStorageKey &&
      event.key !== legacyStorageKey
    )
      return;
    volatileSnapshot = false;
    listener();
  };
  window.addEventListener('storage', storageChanged);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', storageChanged);
  };
}

function emit() {
  listeners.forEach((listener) => listener());
}

interface TaskDefaultsWriteOptions {
  requireStorage?: boolean;
}

export function writeUserTaskDefaults(next: UserTaskDefaults, options?: TaskDefaultsWriteOptions) {
  const normalized = normalizeUserTaskDefaults(next);
  try {
    window.localStorage.setItem(userTaskDefaultsStorageKey, JSON.stringify(normalized));
    volatileSnapshot = false;
  } catch {
    if (options?.requireStorage) return false;
    // Preserve live behavior, but let the settings UI report that this was not saved.
    volatileSnapshot = true;
  }
  snapshot = normalized;
  emit();
  return !volatileSnapshot;
}

export function updateUserTaskDefaults(
  patch: Partial<UserTaskDefaults>,
  options?: TaskDefaultsWriteOptions
) {
  return writeUserTaskDefaults({ ...readUserTaskDefaults(), ...patch }, options);
}

export function userTaskDefaultsToWire(defaults: UserTaskDefaults): UserTaskDefaultsView {
  return {
    modelPreference: defaults.modelId,
    permissionMode: defaults.permission,
    thinkingEffort: defaults.thinking,
    speedPreference: defaults.speed,
    pluginIds: defaults.pluginIds
  };
}

export function userTaskDefaultsFromWire(value: UserTaskDefaultsView): UserTaskDefaults {
  return normalizeUserTaskDefaults({
    modelId: value.modelPreference,
    permission: value.permissionMode,
    thinking: value.thinkingEffort,
    speed: value.speedPreference,
    pluginIds: value.pluginIds
  });
}

export function useUserTaskDefaults() {
  const defaults = useSyncExternalStore(
    subscribe,
    readUserTaskDefaults,
    () => defaultUserTaskDefaults
  );
  return [defaults, updateUserTaskDefaults] as const;
}

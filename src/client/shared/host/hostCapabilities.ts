import { hasMobileNativeCarrier } from '../api/mobileNativeTransport';
import type { AuthUser } from '../auth/AuthContext';
import { isLocalOwner } from '../auth/subject';

export type HostProfile = 'web' | 'desktop' | 'mobile';

export type HostCapability =
  | 'mobileRuntime'
  | 'codeEditor'
  | 'workflowCanvas'
  | 'fileEditing'
  | 'hostProcesses'
  | 'localFolders'
  | 'resourceChangeFeed'
  | 'managedPlugins'
  | 'memoryLibraries'
  | 'modelOperations'
  | 'taskPermissions'
  | 'fullSettings'
  | 'accountMenu'
  | 'applicationDownloads'
  | 'keeApplication'
  | 'loginDevices'
  | 'peerHosting'
  | 'automationTasks'
  | 'systemReminders'
  | 'realtimeCollaboration'
  | 'deviceActions'
  | 'localIdentity';

/** What each host offers. Availability only: operations still require live backend authorization. */
export const HOST_CAPABILITIES = {
  web: {
    mobileRuntime: false,
    codeEditor: true,
    workflowCanvas: true,
    fileEditing: true,
    hostProcesses: true,
    localFolders: true,
    resourceChangeFeed: true,
    managedPlugins: true,
    memoryLibraries: true,
    modelOperations: true,
    taskPermissions: true,
    fullSettings: true,
    accountMenu: true,
    applicationDownloads: true,
    keeApplication: true,
    loginDevices: true,
    peerHosting: true,
    automationTasks: true,
    systemReminders: false,
    realtimeCollaboration: true,
    deviceActions: false,
    localIdentity: false
  },
  desktop: {
    mobileRuntime: false,
    codeEditor: true,
    workflowCanvas: true,
    fileEditing: true,
    hostProcesses: true,
    localFolders: true,
    resourceChangeFeed: true,
    managedPlugins: true,
    memoryLibraries: true,
    modelOperations: true,
    taskPermissions: true,
    fullSettings: true,
    accountMenu: true,
    applicationDownloads: true,
    keeApplication: true,
    loginDevices: true,
    peerHosting: true,
    automationTasks: true,
    systemReminders: true,
    realtimeCollaboration: true,
    deviceActions: false,
    localIdentity: true
  },
  mobile: {
    mobileRuntime: true,
    codeEditor: false,
    workflowCanvas: false,
    fileEditing: false,
    hostProcesses: false,
    localFolders: false,
    resourceChangeFeed: false,
    managedPlugins: false,
    memoryLibraries: false,
    modelOperations: false,
    taskPermissions: false,
    fullSettings: false,
    accountMenu: false,
    applicationDownloads: false,
    keeApplication: false,
    loginDevices: false,
    peerHosting: false,
    automationTasks: false,
    systemReminders: false,
    realtimeCollaboration: false,
    deviceActions: true,
    localIdentity: true
  }
} as const satisfies Record<HostProfile, Record<HostCapability, boolean>>;

type Table = typeof HOST_CAPABILITIES;

/** Capabilities the Web and desktop hosts answer alike, so the principal is not needed. */
export type PrincipalFreeCapability = {
  [C in HostCapability]: Table['web'][C] extends Table['desktop'][C] ? C : never;
}[HostCapability];

export function resolveHostProfile(probes: {
  nativeCarrier: boolean;
  localOwner: boolean;
}): HostProfile {
  if (probes.nativeCarrier) return 'mobile';
  return probes.localOwner ? 'desktop' : 'web';
}

export function currentHostProfile(principal: AuthUser | null | undefined): HostProfile {
  return resolveHostProfile({
    nativeCarrier: hasMobileNativeCarrier(),
    localOwner: isLocalOwner(principal)
  });
}

export function hostCapability(capability: PrincipalFreeCapability): boolean;
export function hostCapability(
  capability: HostCapability,
  principal: AuthUser | null | undefined
): boolean;
export function hostCapability(capability: HostCapability, principal?: AuthUser | null): boolean {
  return HOST_CAPABILITIES[currentHostProfile(principal)][capability];
}

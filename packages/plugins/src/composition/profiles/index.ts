import type { CompositionEntry } from '@keeco/plugin-platform/composition/portable';
import { profileEntries, workerEntryIds } from './contributions.js';
import {
  desktopPluginProfile,
  mobilePluginProfile,
  webPluginProfile
} from '../system-profiles.generated.js';

/**
 * Cordis Loader entry lists. `name` is the package specifier an ecosystem row
 * will use; `id` identifies an instance, independently of the plugin's name.
 * Cordis resolves declared service dependencies. Only trusted modules registered
 * by the application may resolve.
 */
export type { CompositionEntry };

export const platformProfile = [
  { id: 'keeco-monitor', name: '@keeco/monitor' },
  { id: 'keeco-agent-context', name: '@keeco/agent-context' },
  { id: 'keeco-foundation', name: '@keeco/foundation' },
  ...profileEntries('platform')
] as const satisfies readonly CompositionEntry[];

const creatorProfile = profileEntries('creator');
const optimizerProfile = profileEntries('optimizer');

const outsidePlatform = (entry: CompositionEntry) =>
  !platformProfile.some((base) => base.id === entry.id);

export const apiProfile = [
  ...webPluginProfile.filter(outsidePlatform),
  { id: 'keeco-plugin-resources', name: '@keeco/plugin-platform/resources' },
  ...profileEntries('api.resources'),
  { id: 'keeco-benchmark-registry', name: '@keeco/evaluation/registry' },
  { id: 'keeco-evaluation', name: '@keeco/evaluation' },
  ...profileEntries('evaluation.benchmark'),
  ...creatorProfile,
  ...profileEntries('api.authoring'),
  ...optimizerProfile,
  { id: 'keeco-document', name: '@keeco/document' },
  { id: 'keeco-genui', name: '@keeco/genui' },
  { id: 'keeco-intent-router', name: '@keeco/intent-router' },
  { id: 'keeco-budget', name: '@keeco/execution-plane/budget' },
  { id: 'keeco-credentials', name: '@keeco/credentials' },
  ...profileEntries('api.connections'),
  { id: 'keeco-channel-registry', name: '@keeco/channels/registry' },
  { id: 'keeco-channels', name: '@keeco/channels' },
  { id: 'keeco-account-identity', name: '@keeco/identity/account-identity' },
  { id: 'keeco-team-spaces', name: '@keeco/identity/team-spaces' },
  // 2026-10-30 身份、设备与连接器的插件设计：统一主体、授权端口与新连接面。
  { id: 'keeco-identity-principal', name: '@keeco/identity/principal' },
  { id: 'keeco-identity-authorization', name: '@keeco/identity/authorization' },
  { id: 'keeco-connector-run-authority', name: '@keeco/execution-plane/connector-run-authority' },
  ...profileEntries('connections.runtime'),
  ...profileEntries('api.executors'),
  { id: 'keeco-native-agent-tools', name: '@keeco/execution-plane/native-tools' },
  { id: 'keeco-sandbox', name: '@keeco/execution-plane/sandbox' },
  { id: 'keeco-execution-binding', name: '@keeco/execution-binding' },
  { id: 'keeco-agent-driver', name: '@keeco/execution-plane/agent-driver' },
  { id: 'keeco-agent-runs', name: '@keeco/execution-plane/agent-runs' },
  // P14/F06: the second graph run service over the same ledger — both
  // entrypoints (apps/api app.ts and the worker) mount it beside the loop
  // service; run-state partitioning is enforced by canServeRun, not by the
  // profile order.
  { id: 'keeco-workflow-runs', name: '@keeco/execution-plane/workflow-runs' },
  ...profileEntries('api.services'),
  { id: 'keeco-tags', name: '@keeco/tags' },
  ...profileEntries('api.readers'),
  { id: 'keeco-gateway-governed-keys', name: '@keeco/model-gateway/governed-keys' },
  { id: 'keeco-protocol-a2a', name: '@keeco/protocol-a2a' }
] as const satisfies readonly CompositionEntry[];

/** Per-call Office scope. It does not carry the worker's other rows. */
export const officeScopeProfile = [
  ...profileEntries('call')
] as const satisfies readonly CompositionEntry[];

export const workerProfile = [
  ...profileEntries('worker'),
  ...officeScopeProfile
] as const satisfies readonly CompositionEntry[];

/** Execution worker capabilities mounted in their existing isolated scopes. */
export const workerCapabilityProfile = [
  platformProfile[1],
  ...apiProfile.filter((entry) =>
    [
      ...workerEntryIds,
      'keeco-benchmark-registry',
      'keeco-evaluation',
      'keeco-document',
      'keeco-budget',
      'keeco-credentials',
      'keeco-identity-authorization',
      'keeco-connector-run-authority',
      'keeco-native-agent-tools',
      'keeco-agent-driver',
      'keeco-agent-runs',
      'keeco-workflow-runs'
    ].includes(entry.id)
  )
] as const satisfies readonly CompositionEntry[];

/**
 * The host checks these exact peer versions before any bundle is mounted
 * (P10: the local kernel identity — same names/versions as
 * `harnessHostPeers` in @keeco/harness). Publications sealed under the old
 * upstream names do not silently re-validate; they must be re-published.
 */
export const cordisHost = {
  '@keeco/cordis': '0.1.0',
  '@keeco/cordis-plugin-loader': '0.1.0'
} as const;

export const platformBundle = {
  id: '@keeco/platform',
  version: '0.1.0',
  entries: platformProfile,
  peers: cordisHost
} as const;

export const apiBundle = {
  id: '@keeco/api',
  version: '0.1.0',
  entries: apiProfile,
  peers: cordisHost
} as const;

export const workerBundle = {
  id: '@keeco/worker',
  version: '0.1.0',
  entries: workerProfile,
  peers: cordisHost
} as const;

export const workerCapabilityBundle = {
  id: '@keeco/worker-capabilities',
  version: '0.1.0',
  entries: workerCapabilityProfile,
  peers: cordisHost
} as const;

export const officeScopeBundle = {
  id: '@keeco/office-scope',
  version: '0.1.0',
  entries: officeScopeProfile,
  peers: cordisHost
} as const;

/**
 * Personal-local data slice (edge-cloud stage A, interfaces.md §7). The
 * sessions rows are A1; the model-catalog row joins with the A2 slice (the
 * composition factory disables it until then). The composition plugin itself
 * lives in ../personal-local.ts.
 */
export const personalLocalProfile = [
  ...creatorProfile,
  ...optimizerProfile,
  ...profileEntries('local.services'),
  { id: 'keeco-tags', name: '@keeco/tags' },
  ...desktopPluginProfile.filter(
    (entry) => outsidePlatform(entry) && !officeScopeProfile.some((scope) => scope.id === entry.id)
  ),
  ...profileEntries('local.tools'),
  ...profileEntries('local.extensions'),
  { id: 'keeco-credentials', name: '@keeco/credentials' },
  ...profileEntries('local.connections'),
  { id: 'personal-local-storage', name: '@keeco/storage-sqlite' },
  { id: 'keeco-plugin-resources', name: '@keeco/plugin-platform/resources' },
  ...profileEntries('local.resources'),
  { id: 'personal-local-sessions', name: '@keeco/personal-local-sessions' },
  { id: 'personal-local-model-catalog', name: '@keeco/personal-local-model-catalog' },
  // 2026-10-30 身份、设备与连接器的插件设计：本机所有者主体与新连接面
  //（无云端主体行；CLI 认证方式只在本地宿主登记）。
  { id: 'keeco-identity-local-owner-principal', name: '@keeco/identity/local-owner-principal' },
  { id: 'keeco-identity-authorization', name: '@keeco/identity/authorization' },
  { id: 'keeco-connector-run-authority', name: '@keeco/execution-plane/connector-run-authority' },
  ...profileEntries('connections.runtime'),
  ...profileEntries('local.auth')
] as const satisfies readonly CompositionEntry[];

export const personalLocalBundle = {
  id: '@keeco/personal-local',
  version: '0.1.0',
  entries: personalLocalProfile,
  peers: cordisHost
} as const;

/** Native hosts select the same business entries; host facilities remain separate adapters. */
export const mobileProfile = [
  ...mobilePluginProfile,
  ...profileEntries('mobile')
] as const satisfies readonly CompositionEntry[];

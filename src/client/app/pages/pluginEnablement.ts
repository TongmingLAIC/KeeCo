import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { withPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import type { ManagedPluginSnapshot } from '@keeco/shared/pluginUI/catalogManagement';
import {
  confirmModelServiceRemoval,
  reviewModelServiceEndpoints
} from '../model-services/modelServiceReview';

/** The installation fields required to show and change the enable switch. */
export type PluginInstallControl = {
  codeApproved?: boolean;
  installation: {
    id: string;
    observedState: string;
    controlVersion?: number;
  };
  control?: { phase: string };
  revision: {
    digest: string;
    packageKey: string;
    components?: { kind: string; descriptor?: Record<string, unknown> }[];
    hostRequirement?: string;
  };
};

export function pluginInstallActive(state: string) {
  return state === 'active' || state === 'partially_active';
}

export function pluginControlFailed(phase?: string) {
  return phase === 'activation_failed' || phase === 'release_failed';
}

/** One row per package: the running installation, otherwise the one that can be enabled. */
export function preferredInstall<T extends PluginInstallControl>(rows: T[]): T | undefined {
  const live = rows.filter((row) => row.installation.observedState !== 'tombstoned');
  return (
    live.find((row) => pluginInstallActive(row.installation.observedState)) ??
    live.find((row) => row.installation.observedState === 'installed_disabled') ??
    live[0]
  );
}

export function describeInstall<T extends PluginInstallControl>(
  row: T,
  hostRequirement?: string
): T {
  if (!hostRequirement || row.revision.hostRequirement) return row;
  return { ...row, revision: { ...row.revision, hostRequirement } };
}

export function canTogglePlugin(row: PluginInstallControl) {
  const version = row.installation.controlVersion;
  if (!Number.isInteger(version) || !version || version < 1) return false;
  if (row.control && row.control.phase !== 'idle') return false;
  const active = pluginInstallActive(row.installation.observedState);
  if (active) return true;
  return !row.revision.hostRequirement && row.installation.observedState === 'installed_disabled';
}

export async function loadStandardInstall(id: string) {
  const rows = await apiGet<(ManagedPluginSnapshot & PluginInstallControl)[]>(
    '/api/v1/standard-plugins/installations'
  );
  return rows.find((row) => row.installation.id === id);
}

export async function setPluginEnabled(row: PluginInstallControl, enabled: boolean) {
  const components = row.revision.components ?? [];
  const approveCode =
    enabled &&
    !row.codeApproved &&
    components.some((component) =>
      ['bundle-host', 'client-module', 'model-service'].includes(component.kind)
    );
  if (
    approveCode &&
    components.some(({ kind }) => kind === 'model-service') &&
    !(await reviewModelServiceEndpoints(components))
  )
    return;
  if (!enabled && !(await confirmModelServiceRemoval(components))) return;
  const digest = /^sha256:[a-f0-9]{64}$/.test(row.revision.digest)
    ? row.revision.digest
    : undefined;
  const change = () =>
    apiCommand(
      `/api/v1/standard-plugins/installations/${row.installation.id}/${enabled ? 'enable' : 'disable'}`,
      {
        expectedControlVersion: row.installation.controlVersion,
        ...(approveCode && digest ? { approvedDigest: digest } : {})
      }
    );
  if (enabled) await change();
  else
    await withPluginDeactivation(
      {
        installationId: row.installation.id,
        packageKey: row.revision.packageKey
      },
      change
    );
}

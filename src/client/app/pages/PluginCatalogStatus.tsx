import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { pluginStatusLabels } from '@keeco/shared/pluginUI/pluginStatusLabels';
import { CircleArrowUp } from 'lucide-react';
import type { PluginPackage } from './pluginLibraryPresentation';

export type CatalogInstallation = {
  managedRevisionDigest?: string;
  installation: { observedState: string };
  revision: { digest: string };
};

export function catalogStatus(
  rows: CatalogInstallation[],
  pkg: Pick<
    PluginPackage,
    'digest' | 'builtin' | 'hostRequirement' | 'platformState' | 'runtimeControl'
  >
) {
  if (pkg.platformState) return pkg.platformState;
  if (pkg.runtimeControl)
    return {
      enabled: 'active',
      disabled: 'installed_disabled',
      changing: 'activating',
      failed: 'failed',
      unavailable: 'unavailable'
    }[pkg.runtimeControl.status];
  if (pkg.hostRequirement) return pkg.hostRequirement;
  if (!rows.length) return 'not-installed';
  const states = new Set(
    rows
      .filter((row) => row.revision.digest === pkg.digest)
      .map((row) => row.installation.observedState)
  );
  if (!states.size) {
    const managed = rows.find((row) => row.managedRevisionDigest === pkg.digest);
    if (!managed) return 'other-version';
    const state = managed.installation.observedState;
    return ['failed', 'releasing', 'activating'].includes(state) ? state : 'pending';
  }
  // Client component state is independent of the embedded server.
  if (pkg.builtin === 'memory') return 'installed';
  if (states.size > 1) return 'mixed';
  return [...states][0]!;
}

export function catalogStatusLabel(state: string) {
  if (state === 'enterprise-grant-required') return copy('企业未授权');
  if (state === 'cordis-loaded') return copy('已加载');
  if (state === 'cordis-not-loaded') return copy('未加载');
  if (state === 'cordis-other-host') return copy('其他宿主提供');
  if (state === 'desktop-host') return copy('当前环境未提供');
  if (state === 'connected') return copy('已连接');
  if (state === 'not-connected') return copy('未连接');
  if (state === 'installed_disabled') return copy('已停用');
  if (state === 'other-version') return copy('已安装其他版本');
  if (state === 'update-available') return copy('有更新');
  if (state === 'mixed') return copy('多个安装状态');
  return pluginStatusLabels[state] ?? copy('待确认');
}

export function PluginCatalogStatus({
  state,
  label
}: {
  state: string;
  label?: string | undefined;
}) {
  return (
    <span className="plugin-catalog-status" data-state={state}>
      {state === 'update-available' && <CircleArrowUp size={14} aria-hidden />}
      {label ?? catalogStatusLabel(state)}
    </span>
  );
}

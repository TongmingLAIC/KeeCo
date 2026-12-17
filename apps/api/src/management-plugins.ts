import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '@keeco/config';
import type {
  ConsoleInstallation,
  ConsoleInstaller,
  ManagementConsole,
  ManagementConsoles,
  ManagementGrant,
  ManagementScope
} from '@keeco/identity';
import { isEntityId, newEntityId } from '@keeco/ids';
import type { StorageEngine } from '@keeco/storage/driver';
import { gt, valid } from 'semver';
import {
  consoleProduct,
  consoleReleaseKey,
  openConsoleReleases,
  type ConsoleReleaseKey,
  type ConsoleRelease,
  type ConsoleReleases
} from './console-releases.js';

function installedPin(row?: Record<string, unknown>) {
  if (
    !row ||
    Number(row.enabled) !== 1 ||
    row.phase !== 'idle' ||
    typeof row.command_key !== 'string'
  )
    return;
  // Earlier runtime controls without a pinned release do not authorize any UI.
  try {
    const { installationId, version, digest } = JSON.parse(row.command_key);
    if (
      isEntityId(installationId) &&
      typeof version === 'string' &&
      valid(version) &&
      typeof digest === 'string' &&
      /^sha256:[a-f0-9]{64}$/.test(digest)
    )
      return { installationId, version, digest };
  } catch {
    return;
  }
}

function consolePolicy(
  engine: StorageEngine,
  operators: readonly string[] | 'builtin',
  releases: ConsoleReleases,
  key: ConsoleReleaseKey,
  versions: readonly ConsoleRelease[]
): ManagementConsole {
  const product = consoleProduct(key);
  const latest = versions[0];
  const verified = new Map(versions.map((release) => [release.digest, release.version]));
  const platform = product.installationScope === 'deployment';
  const pluginKey = 'keeco.' + key;
  const scopeKey = (tenantId: string) => (platform ? 'deployment' : 'enterprise/' + tenantId);
  const administers = (grant: ManagementGrant) =>
    grant.roles.includes('tenant_admin') && grant.permissions.includes('plugin.manage');
  const applies = (grant: ManagementGrant) =>
    platform
      ? grant.tenantId === '' && !grant.kind
      : !!grant.tenantId &&
        (grant.kind === 'organization' ||
          ((grant.kind === 'personal' || grant.kind === 'team') && administers(grant)));
  const installer: ConsoleInstaller = {
    canManage(grant, subjectId) {
      return (
        applies(grant) &&
        (platform
          ? operators !== 'builtin' &&
            operators.includes(subjectId) &&
            grant.roles.includes('system_admin')
          : administers(grant))
      );
    },
    async change({ tenantId, installed, expectedRevision, digest, subjectId, fence }) {
      if ((tenantId === '') !== platform) return false;
      const target =
        installed && latest && digest === latest.digest
          ? await releases.get(key, digest)
          : undefined;
      if (installed && !target) return false;
      const scope = scopeKey(tenantId);
      return engine.transact(async (tx) => {
        await tx.query(
          `INSERT INTO runtime_plugin_controls(scope_key,plugin_key,revision,enabled,phase)
           VALUES(?,?,0,0,'idle') ON CONFLICT(scope_key,plugin_key) DO NOTHING`,
          [scope, pluginKey]
        );
        const current = (
          await tx.query(
            "SELECT enabled,phase,command_key FROM runtime_plugin_controls WHERE scope_key=? AND plugin_key=? AND revision=? AND phase='idle'",
            [scope, pluginKey, expectedRevision]
          )
        ).rows[0];
        const prior = installedPin(current);
        if (!current || (target ? prior && !gt(target.version, prior.version) : !prior))
          return false;
        const installationId = newEntityId();
        const pin = target
          ? JSON.stringify({ installationId, digest: target.digest, version: target.version })
          : null;
        const result = await tx.query(
          `UPDATE runtime_plugin_controls SET enabled=?,command_key=?,revision=revision+1
           WHERE scope_key=? AND plugin_key=? AND revision=? AND phase='idle'`,
          [Number(installed), pin, scope, pluginKey, expectedRevision]
        );
        if (result.changes !== 1) return false;
        const at = await tx.now();
        await fence(tx, at);
        await tx.query(
          `INSERT INTO runtime_plugin_control_events(id,scope_key,plugin_key,revision,account_id,enabled,created_at,phase)
           VALUES (?,?,?,?,?,?,?,'idle')`,
          [installationId, scope, pluginKey, expectedRevision + 1, subjectId, Number(installed), at]
        );
        return true;
      });
    }
  };
  return {
    catalog: { ...product, ...(latest && { digest: latest.digest }) },
    ...(operators !== 'builtin' && { installer }),
    async authorize(grants, subjectId) {
      const applicable = grants.filter(applies);
      const active = new Map<ManagementGrant, NonNullable<ManagementScope['console']>>();
      const installations = new Map<ManagementGrant, ConsoleInstallation>();
      if (!applicable.length) return { active, installations, state: 'not-installed' };
      if (operators === 'builtin') {
        // The signed image supplies the installation, never the user's management grants.
        if (versions.length === 1 && latest && isEntityId(latest.installationId)) {
          const { installationId, digest } = latest;
          for (const grant of applicable)
            active.set(grant, { key, installationId, digest, revision: 1 });
        }
        return { active, state: active.size ? 'active' : 'not-installed' };
      }
      const keys = applicable.map((grant) => scopeKey(grant.tenantId));
      const { rows } = await engine.query(
        `SELECT scope_key,enabled,revision,phase,command_key FROM runtime_plugin_controls
         WHERE plugin_key=? AND scope_key IN (${keys.map(() => '?').join(',')})`,
        [pluginKey, ...keys]
      );
      const controls = new Map(rows.map((row) => [row['scope_key'], row]));
      for (const grant of applicable) {
        const { tenantId } = grant;
        const row = controls.get(scopeKey(tenantId));
        const revision = Number(row?.['revision'] ?? 0);
        const pin = installedPin(row);
        const available = pin && verified.get(pin.digest) === pin.version;
        if (available)
          active.set(grant, {
            key,
            digest: pin.digest,
            installationId: pin.installationId,
            revision
          });
        if ((latest || pin) && installer.canManage(grant, subjectId))
          installations.set(grant, {
            tenantId,
            ...(grant.kind && { kind: grant.kind }),
            installed: !!pin,
            revision,
            ...(pin && {
              version: pin.version,
              digest: pin.digest,
              ...(!available && { unavailable: true as const }),
              upgradeAvailable: !!latest && gt(latest.version, pin.version)
            })
          });
      }
      return { active, installations, state: active.size ? 'active' : 'not-installed' };
    }
  };
}

export function managementPlugins(engine: StorageEngine, config: AppConfig['consolePlugins']) {
  const builtin = config && 'builtin' in config && config.builtin;
  const external = config && 'directory' in config ? config : undefined;
  const directory = fileURLToPath(new URL('../../../dist/console-plugins/', import.meta.url));
  const releases = openConsoleReleases(
    builtin ? { directory, publicKey: join(directory, 'publisher.pem') } : external
  );
  const consoles: ManagementConsoles = async () => {
    const all = await releases.list();
    // Recovery must not require the removed or untrusted package to run.
    return consoleReleaseKey.options.map((key) =>
      consolePolicy(
        engine,
        builtin ? 'builtin' : (external?.operators ?? []),
        releases,
        key,
        all.filter((release) => release.key === key)
      )
    );
  };
  return { consoles, releases };
}

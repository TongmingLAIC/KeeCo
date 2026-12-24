import { loadConfig, configPath } from '@keeco/config';
import { acquireRuntimeAdmission, assertTrialEntrypoint, createPool } from '@keeco/storage';
import { HarnessBootstrap, createInstallationLifecycleSurface } from '@keeco/execution-plane';
import { PluginPlatformService, archiveFromEntries } from '@keeco/plugin-platform';
import { join } from 'node:path';
import { pluginTool } from './lib/plugin-tools.mjs';
const { textPackageFiles, textPackageRegistration } = await pluginTool('trial.normalization');

/** Trusted deployment operator, not an HTTP session impersonation. Holds the
 * same exclusive deployment lock; only the compiled pure first-party package
 * can be staged. API startup mounts the persisted effective head afterwards. */
async function main() {
  const args = process.argv.slice(2);
  const config = await loadConfig(configPath(args));
  assertTrialEntrypoint(config, 'api');
  if (config.runtime.deploymentMode !== 'single-process-trial')
    throw new Error('Trial config required');
  const i = args.indexOf('--idempotency-key');
  const key = args[i + 1];
  if (i < 0 || !key || key.startsWith('--') || key.length > 200)
    throw new Error('Stable installation key required');
  const admission = await acquireRuntimeAdmission(config.database, true, () => process.exit(1));
  const pool = createPool(config.database, () => {});
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'trial-deployment' });
  const lifecycle = createInstallationLifecycleSurface({
    pool,
    bootstrap,
    role: 'api',
    actor: 'trial-deployment',
    packageStoreRoot: join(config.artifacts.directory, 'harness-packages')
  });
  const platform = new PluginPlatformService(lifecycle.store);
  try {
    const pkg = await platform.registerPackage({
      ...textPackageRegistration,
      dependencies: [],
      tenantId: config.runtime.tenantId
    });
    const content = await lifecycle.service.installPackageContent(
      {
        name: textPackageRegistration.manifest.name,
        version: textPackageRegistration.version,
        trust: textPackageRegistration.trust
      },
      archiveFromEntries(textPackageFiles)
    );
    await lifecycle.store.sealContentDigest(config.runtime.tenantId, pkg.id, content.contentDigest);
    const installation = (
      await platform.install({
        tenantId: config.runtime.tenantId,
        packageId: pkg.id,
        scopeKind: 'tenant',
        idempotencyKey: key
      })
    ).installation;
    const outcome = await lifecycle.service.enable({
      installationId: installation.id,
      tenantId: config.runtime.tenantId,
      expectedControlVersion: 1,
      idempotencyKey: `${key}:enable`
    });
    if (outcome.kind !== 'applied') throw new Error('Plugin did not stage an effective head');
    console.log(
      JSON.stringify({
        phase: 'staged-for-api-startup',
        tenantId: installation.tenantId,
        installationId: installation.id,
        publicationId: outcome.effectivePublicationId
      })
    );
  } finally {
    try {
      await platform.close();
      await bootstrap.close();
    } finally {
      try {
        await pool.end();
      } finally {
        await admission.release();
      }
    }
  }
}
main().catch((error) => {
  console.error(error.fact?.code ?? error.code ?? error.name ?? 'staging_failed');
  console.error(
    'Plugin staging stopped; check migration, installation identity and saved effective configuration.'
  );
  process.exitCode = 1;
});

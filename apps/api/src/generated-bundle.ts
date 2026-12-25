import type { StandardPluginService } from '@keeco/plugin-platform';
import { inc, maxSatisfying } from 'semver';
import type { GeneratedBundleInput } from '@keeco/plugin-platform/composition/portable';
import type { PluginBrowserHost } from './plugin-browser-host.js';

export async function installGeneratedBundle(
  service: StandardPluginService,
  browser: PluginBrowserHost,
  input: GeneratedBundleInput
) {
  const { actor, supply } = input;
  await input.assertCurrent();
  const revisions = (await service.listRevisions(actor)).filter(
    (rev) => rev.packageKey === supply.packageKey
  );
  input.validateExisting?.(revisions);
  // Native package coordinates are immutable. Refuse before importing or disabling
  // the current installation, so a regenerated bundle cannot break a working version.
  if (
    supply.originalVersion &&
    supply.components.some((component) => component.kind === 'bundle-host') &&
    revisions.some(
      (row) => row.originalVersion === supply.originalVersion && row.digest !== supply.digest
    )
  ) {
    const latest = maxSatisfying(
      revisions.flatMap((row) => row.originalVersion ?? []),
      '*',
      {
        includePrerelease: true
      }
    );
    const nextVersion = inc(latest ?? supply.originalVersion, 'patch');
    return {
      status: 'version_conflict' as const,
      packageKey: supply.packageKey,
      version: supply.originalVersion,
      nextVersion,
      message: `Plugin version ${supply.originalVersion} already has different content. Compile a new version, for example ${nextVersion}, then install its receipt.`
    };
  }
  const revision =
    revisions.find((row) => row.digest === supply.digest) ??
    (await service.importPackage(
      actor,
      supply,
      input.producer + '-import.' + input.receipt,
      revisions[0]?.digest ?? null,
      undefined,
      { channel: 'generated', source: input.producer }
    ));
  await input.assertCurrent();
  const existing = (await service.listInstallations(actor)).find(
    ({ installation, revision: rev }) =>
      rev.packageKey === supply.packageKey &&
      installation.scopeKind === 'user' &&
      installation.scopeId === actor.subjectId &&
      installation.observedState !== 'tombstoned'
  );
  // Upgrades preserve the installation ID. A receipt for an older revision cannot roll it back.
  if (existing && existing.revision.sequence > revision.sequence)
    throw Error('plugin_revision_superseded');
  let installation =
    existing?.installation ??
    (await service.install(actor, {
      packageId: revision.packageId,
      scopeKind: 'user',
      scopeId: actor.subjectId,
      idempotencyKey: input.producer + '-install.' + input.receipt
    }));
  if (installation.observedState === 'tombstoned') throw Error('plugin_installation_revoked');
  if (input.origin) await browser.bindOrigin(actor, installation.id, revision.digest, input.origin);
  let activate =
    installation.controlVersion === 1 && installation.observedState === 'installed_disabled';
  if (installation.packageId !== revision.packageId) {
    await input.assertCurrent();
    installation = await service.upgrade(
      actor,
      installation.id,
      installation.controlVersion,
      revision.packageId
    );
    activate = existing?.installation.desiredState === 'enabled';
  }
  if (activate) {
    await input.assertCurrent();
    installation = await service.enable(
      actor,
      installation.id,
      installation.controlVersion,
      revision.digest
    );
  }
  await input.assertCurrent();
  return {
    packageId: revision.packageId,
    packageKey: revision.packageKey,
    installationId: installation.id,
    artifactDigest: revision.digest,
    state: installation.observedState
  };
}

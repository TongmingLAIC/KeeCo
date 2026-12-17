import { pluginClientModuleSchema } from '@keeco/contracts';
import type { ManagementScope, ManagementSessionService } from '@keeco/identity';
import { consoleReleaseKey, type ConsoleReleases } from './console-releases.js';

const consoleAssetPrefix = '/api/v1/plugins/client-assets/consoles/';
const generation = (pin: NonNullable<ManagementScope['console']>) =>
  pin.digest + ':' + pin.revision;

async function scopeRelease(scope: ManagementScope, releases: ConsoleReleases) {
  const pin = scope.console;
  return pin && releases.get(consoleReleaseKey.parse(pin.key), pin.digest);
}

export async function consoleAsset(
  scopes: () => Promise<ManagementScope[]>,
  releases: ConsoleReleases,
  params: { installationId: string; generation: string }
) {
  const match = async () =>
    (await scopes()).find(
      ({ console: pin }) =>
        pin && pin.installationId === params.installationId && generation(pin) === params.generation
    );
  const scope = await match();
  const release = scope && (await scopeRelease(scope, releases));
  // A revocation or upgrade during package IO must also stop this response.
  return release && (await match()) ? release.script : undefined;
}

export async function activeConsole(scope: ManagementScope, releases: ConsoleReleases) {
  const release = await scopeRelease(scope, releases);
  const { console: pin, ...rest } = scope;
  if (!pin || !release) return null;
  const id = pin.installationId;
  const current = generation(pin);
  const clientModule = pluginClientModuleSchema.parse({
    installationId: id,
    moduleId: release.moduleId,
    version: release.version,
    format: release.format,
    entry: release.entry,
    generation: current,
    external: release.external,
    dependencies: [],
    assets: [
      {
        kind: 'script',
        path: release.entry,
        url: consoleAssetPrefix + id + '/' + encodeURIComponent(current) + '/client.js',
        integrity: release.scriptIntegrity
      }
    ]
  });
  return { ...rest, clientModule, menu: release.menu };
}

export async function consoleCatalog(
  {
    scopes,
    consoleInstallations,
    consoles
  }: Awaited<ReturnType<ManagementSessionService['status']>>,
  releases: ConsoleReleases
) {
  const verified = new Map((await releases.list()).map((release) => [release.digest, release]));
  const available = scopes.flatMap(({ console: pin, ...scope }) => {
    const release = pin && verified.get(pin.digest);
    return release && release.key === pin.key ? [{ ...scope, menu: release.menu }] : [];
  });
  const offers = consoles.flatMap(({ key, installationScope, digest, state }) => {
    const release = digest && verified.get(digest);
    if (!state || !release || release.key !== key) return [];
    const { name, packageKey, icon, version, summary } = release;
    return [
      {
        key,
        packageKey,
        version,
        name,
        summary,
        icon,
        digest,
        installationScope,
        platformState: state,
        publisher: 'KeeCo',
        purpose: 'platform',
        origin: 'community',
        section: 'apps'
      }
    ];
  });
  return {
    scopes: available,
    consoleInstallations,
    platformConsoleInstalled: available.some((scope) => !scope.tenantId),
    consolePlugins: offers
  };
}

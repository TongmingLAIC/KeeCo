import {
  parseResourceIcon,
  releasePluginReferences,
  releaseIconReferences,
  releasePluginDeclaration,
  type PluginReference
} from '@keeco/contracts';
import { decodeBase64Text } from '@keeco/contracts/base64';
import type { EntryOptions } from '@keeco/harness';
import type { StandardPackageSupply } from '@keeco/plugin-platform';
import { hostBundles } from './host-bundles.generated.js';
import { platformProfile } from './profiles/index.js';

export interface HostBundle {
  readonly supply: StandardPackageSupply;
  readonly entries: readonly EntryOptions[];
  readonly platforms: readonly string[];
}

/** The manifest name of a host platform; Node names its two desktop systems differently. */
export function hostOperatingSystem(platform: string): string {
  return platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform;
}

/** The runtime family a host platform selects. Desktop operating systems share one entry,
 * mobile systems another; any other identity names its family directly. */
export function runtimeHostFamily(platform: string): string {
  const target = hostOperatingSystem(platform);
  return ['ios', 'android', 'mobile'].includes(target)
    ? 'mobile'
    : ['windows', 'macos', 'linux'].includes(target)
      ? 'desktop'
      : target;
}

/** Runtime families select an entry; the manifest separately admits each OS.
 * Older mobile hosts without an OS identity may use only declarations shared by both OSes. */
export function supportsHostPlatform(bundle: HostBundle, platform: string): boolean {
  const target = hostOperatingSystem(platform);
  const mobile = ['ios', 'android', 'mobile'].includes(target);
  if (bundle.platforms.length && !bundle.platforms.includes(runtimeHostFamily(platform)))
    return false;
  const declaration = releasePluginDeclaration(bundle.supply);
  const platforms = declaration?.specVersion === '1.1' ? declaration.platforms : undefined;
  if (target === 'mobile')
    return Boolean(platforms?.includes('ios') && platforms.includes('android'));
  if (!platforms) return !mobile;
  if (target === 'desktop')
    return ['windows', 'macos', 'linux'].every((value) => platforms.some((item) => item === value));
  return platforms.some((value) => value === target);
}

export type SerializedHostBundle = Omit<HostBundle, 'supply'> & {
  supply: Omit<StandardPackageSupply, 'files'> & {
    files: (Omit<StandardPackageSupply['files'][number], 'content'> & {
      content: number[] | string;
    })[];
  };
};

/** Compiled from each shipped keeco.yaml and its npm package and Cordis entries.
 * Native mobile and Node consume the same bytes and Profile output. */
export async function readHostBundle(
  name: keyof typeof hostBundles,
  options?: { deferFileDecoding?: boolean }
): Promise<HostBundle> {
  if (!Object.hasOwn(hostBundles, name)) throw new Error('Unknown host Bundle');
  return decodeBundle(hostBundles[name], options?.deferFileDecoding);
}

function decodeBundle(bundle: SerializedHostBundle, deferFileDecoding = false): HostBundle {
  // Base64 strings are immutable. Clone the metadata and any legacy byte arrays
  // without copying the full encoded bundle into a second string buffer.
  const { files, ...supply } = bundle.supply;
  const record = structuredClone({ ...bundle, supply });
  return {
    ...record,
    supply: {
      ...record.supply,
      files: files.map(({ content: source, ...file }) => {
        const content = typeof source === 'string' ? source : source.slice();
        const decode = () =>
          typeof content === 'string' ? decodeBase64Text(content) : Uint8Array.from(content);
        if (!deferFileDecoding) return { ...file, content: decode() };
        // Discovery needs paths and declarations. Import and verification still
        // read the exact bytes from this bundle's private snapshot.
        let bytes: Uint8Array | undefined;
        return {
          ...file,
          get content() {
            return (bytes ??= decode());
          }
        };
      })
    }
  };
}

/** These shipped products are mounted by the process. Account installations never own their lifecycle. */
export function readPlatformCatalogBundles() {
  return Object.values(hostBundles)
    .filter(
      ({ entries }) =>
        entries.length > 0 &&
        entries.every((entry) =>
          platformProfile.some((root) => root.id === entry.id && root.name === entry.name)
        )
    )
    .map((bundle) => decodeBundle(bundle, true));
}

/** Project the root image from the sealed bundle without decoding its executable files. */
const moduleIcons = new Map<string, string>();
const moduleReferences = new Map<string, PluginReference[]>();
for (const { supply } of Object.values(hostBundles)) {
  const references = releasePluginReferences(supply).root;
  if (references) moduleReferences.set(supply.packageKey, references);
  const icon = parseResourceIcon(releaseIconReferences(supply).root);
  if (!icon) continue;
  if ('src' in icon) moduleIcons.set(supply.packageKey, icon.src);
  else {
    const file = supply.files.find((file) => file.path === icon.path);
    if (typeof file?.content === 'string')
      moduleIcons.set(supply.packageKey, 'data:' + icon.mediaType + ';base64,' + file.content);
  }
}

export function shippedBundleIcon(moduleName: string) {
  return moduleIcons.get(moduleName);
}

export function shippedBundleReferences(moduleName: string) {
  return moduleReferences.get(moduleName);
}

export function shippedDeclaration(name: keyof typeof hostBundles) {
  const declaration = releasePluginDeclaration(hostBundles[name].supply);
  if (declaration?.specVersion !== '1.1') throw Error('Missing shipped Bundle contract: ' + name);
  return declaration;
}

/** Host policy definitions are projected from the same immutable declarations as the catalog. */
export function shippedPermissionDefinitions(host: 'desktop' | 'web' | 'mobile') {
  return Object.fromEntries(
    Object.entries(hostBundles).flatMap(([key, bundle]) => {
      const declaration = releasePluginDeclaration(bundle.supply);
      if (declaration?.specVersion !== '1.1') return [];
      const definitions = (declaration.permissions ?? [])
        .filter((p) => !p.hosts || p.hosts.includes(host))
        .map((p) => ({
          id: p.id,
          capability: p.id,
          title: p.title,
          description: p.description,
          domain: p.group,
          sideEffect: p.effect,
          schema: declaration.capabilities.find((c) => c.id === p.id)?.input ?? {
            type: 'object',
            properties: {}
          },
          registered: true
        }));
      return definitions.length ? [[key, definitions] as const] : [];
    })
  );
}

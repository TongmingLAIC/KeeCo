import { packageIconSource, parsePluginPackageMetadata, parseResourceIcon } from '@keeco/contracts';
import type { ManifestResource } from '@keeco/imports/manifest';
import type { ManifestAssembly, ManifestFile } from './manifest-assembly.js';
import { contentDigest, iconMediaTypes, packageInventoryDigest } from './formats/bytes.js';
import { parseStandardManifest } from './standard/manifest.js';
import { standardMemberComponents } from './standard/supply.js';

/** A Model declaration carries its icon inline; the host never reads package files to draw it. */
function modelServiceIcon(value: unknown, files: readonly ManifestFile[]) {
  const icon = parseResourceIcon(value);
  const src = icon && 'path' in icon ? packageIconSource(files)(icon) : undefined;
  return src ? { icon: src } : {};
}

export interface ManifestInstallMember {
  key: string;
  owner: string | null;
  kind: ManifestResource['kind'];
  name: string;
  namespace?: string;
  path?: string;
  hostEntry?: string;
  uses?: ManifestResource['spec']['uses'];
}
export interface ManifestInstallIndex {
  root: string;
  at?: boolean;
  members: ManifestInstallMember[];
  dependencies: NonNullable<ManifestResource['spec']['dependencies']>;
}

export function manifestInstallIndex(assembly: ManifestAssembly): ManifestInstallIndex {
  return {
    root: assembly.root,
    ...(assembly.resource.spec.at === true ? { at: true } : {}),
    dependencies: assembly.resource.spec.dependencies ?? {},
    members: [...assembly.parts].map(([key, { resource, owner }]) => ({
      key,
      owner,
      kind: resource.kind,
      name: resource.metadata.name,
      ...(resource.metadata.namespace ? { namespace: resource.metadata.namespace } : {}),
      ...(resource.spec.path ? { path: resource.spec.path } : {}),
      ...(resource.spec.hostEntry ? { hostEntry: resource.spec.hostEntry } : {}),
      ...(resource.spec.uses ? { uses: resource.spec.uses } : {})
    }))
  };
}

/** Preserve the author's entire composition and bytes in a single immutable release. */
export function composedManifestSupply(
  files: ManifestFile[],
  assembly: ManifestAssembly,
  directories: string[],
  catalog: Record<string, unknown>
) {
  const { resource } = assembly;
  const npmBytes = files.find((f) => f.path === 'package.json');
  const npm =
    npmBytes && parsePluginPackageMetadata(JSON.parse(new TextDecoder().decode(npmBytes.content)));
  const pluginFile = files.find((file) => file.path === 'plugin.json');
  const publication =
    resource.spec.agentPlugins ??
    (pluginFile && !npm?.runtime ? parseStandardManifest(pluginFile.content).manifest : undefined);
  const packageKey =
    npm?.packageKey ??
    (typeof publication?.name === 'string'
      ? publication.name
      : (npm?.name ?? resource.metadata.name));
  const version =
    resource.metadata.version ??
    npm?.version ??
    (typeof publication?.version === 'string' ? publication.version : null);
  const manifestIndex = manifestInstallIndex(assembly);
  const paths = files.map((f) => f.path).sort();
  const dirs = new Set(directories);
  for (const path of paths) {
    const segments = path.split('/');
    while (segments.length > 1) {
      segments.pop();
      dirs.add(segments.join('/'));
    }
  }
  const orderedDirs = [...dirs].sort();
  const mediaTypes = iconMediaTypes(catalog);
  const assets = files.map((file) => ({
    path: file.path,
    content: Uint8Array.from(file.content),
    digest: contentDigest(file.content),
    mediaType:
      mediaTypes.get(file.path) ??
      (file.path.endsWith('.json') ? 'application/json' : 'application/octet-stream')
  }));
  const components: {
    id: string;
    kind: 'manifest-member' | 'agent-skill' | 'mcp-server' | 'model-service';
    name: string;
    assetPaths: string[];
    descriptor: Record<string, unknown>;
  }[] = [];
  for (const [key, part] of assembly.parts) {
    const { asset, resource: member, display } = part;
    // Only hand a component to an existing execution owner when its entire contract is supported.
    if (!part.uses.length && !member.spec.platforms?.length && !resource.spec.platforms?.length) {
      const skill =
        asset.kind === 'Skill' &&
        !member.spec.hostEntry &&
        asset.path === 'skills/' + asset.skill.name + '/SKILL.md'
          ? asset.skill
          : undefined;
      const server = asset.kind === 'Mcp' && asset.path === 'mcp.json' ? asset.server : undefined;
      if (skill || server) {
        const [component] = standardMemberComponents(
          catalog,
          skill ? [skill] : [],
          server ? [server] : [],
          paths,
          orderedDirs
        );
        components.push({
          ...component!,
          id: key,
          descriptor: { ...component!.descriptor, display }
        });
        continue;
      }
    }
    if (asset.kind === 'Model') {
      const modules = Object.keys(asset.adapterModules);
      components.push({
        id: key,
        kind: 'model-service',
        name: member.metadata.title ?? member.metadata.name,
        assetPaths: ['keeco.yaml', ...modules],
        descriptor: {
          display,
          declaration: {
            id: key,
            ...(modules.length && { adapterModules: asset.adapterModules }),
            metadata: { ...member.metadata, ...modelServiceIcon(member.metadata.icon, files) },
            spec: member.spec
          }
        }
      });
      continue;
    }
    components.push({
      id: key,
      kind: 'manifest-member',
      name: member.metadata.title ?? member.metadata.name,
      assetPaths: member.spec.path ? [member.spec.path, 'keeco.yaml'] : ['keeco.yaml'],
      descriptor: {
        resourceKind: member.kind,
        display,
        owner: part.owner,
        ...(member.spec.path ? { path: member.spec.path } : {})
      }
    });
  }
  return {
    format: 'keeco-manifest' as const,
    packageKey,
    originalVersion: version,
    originalManifest: catalog,
    manifestIndex,
    files: assets,
    directories: orderedDirs,
    components,
    diagnostics: [],
    digest: packageInventoryDigest(assets, orderedDirs)
  };
}

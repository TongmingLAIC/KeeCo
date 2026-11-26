import {
  ASSET_I18N_NAMESPACE,
  componentAssetLocalization,
  documentAssetLocalization,
  documentResourceIcons,
  documentPluginReferences,
  localizedAsset,
  type AssetLocalization
} from '@keeco/contracts';
import { isManifestResourceName, type ManifestResource } from '@keeco/imports/manifest';
import { contentDigest } from './formats/bytes.js';
import { isObject, type StandardPluginPackage } from './standard/types.js';

export function agentPluginResourceNames(names: string[]) {
  const ids = new Map(names.filter(isManifestResourceName).map((name) => [name, name]));
  const used = new Set(ids.values());
  for (const name of [...names].sort()) {
    if (ids.has(name)) continue;
    const base = 'resource-' + contentDigest(name).slice(7, 31);
    let id = base;
    for (let suffix = 1; used.has(id); suffix++) id = base + '-' + suffix;
    used.add(id);
    ids.set(name, id);
  }
  return ids;
}

function metadata(
  id: string,
  display: AssetLocalization,
  icon: unknown
): ManifestResource['metadata'] {
  const text = localizedAsset(display, display.i18n?.defaultLocale ?? 'und');
  const i18n = Object.entries(display.i18n?.translations ?? {}).flatMap(([locale, fields]) => {
    const labels = {
      ...(fields.name ? { title: fields.name } : {}),
      ...(fields.description ? { description: fields.description } : {})
    };
    return Object.keys(labels).length ? [[locale, labels]] : [];
  });
  const tags = Object.entries(display.i18n?.translations ?? {}).flatMap(([locale, messages]) => {
    const labels = Object.keys(messages)
      .filter((key) => /^tags\.\d+$/.test(key))
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
      .map((key) => messages[key]!);
    return labels.length || messages['tags.count'] === '0' ? [[locale, labels]] : [];
  });
  return {
    name: id,
    ...(text.name && text.name !== id && text.name.length <= 256 ? { title: text.name } : {}),
    ...(text.description.trim() && text.description.length <= 4096
      ? { description: text.description }
      : {}),
    ...(i18n.length ? { i18n: Object.fromEntries(i18n) } : {}),
    ...(tags.length ? { tags: Object.fromEntries(tags) } : {}),
    ...(typeof icon === 'string' ? { icon } : {})
  };
}

/** Presentation is projected per protocol component; the original publication envelope stays opaque. */
export function agentPluginResourceDocuments(pkg: StandardPluginPackage) {
  const manifest = pkg.originalManifest;
  const extension = isObject(manifest.extensions) && manifest.extensions[ASSET_I18N_NAMESPACE];
  const namespaces =
    isObject(extension) && isObject(extension.namespaces) ? extension.namespaces : {};
  function namespaceFor(component: string): { namespace?: string } {
    const value = namespaces[component];
    if (value === undefined) return {};
    if (typeof value !== 'string') throw Error('Invalid resource namespace for ' + component);
    return { namespace: value };
  }
  const rootNamespace = namespaceFor('root');
  const icons = documentResourceIcons(manifest) ?? {};
  const references = documentPluginReferences(manifest) ?? {};
  const apiVersion = 'keeco.dev/v1alpha1' as const;
  const root = agentPluginResourceNames([pkg.name]).get(pkg.name)!;
  const children = (['Skill', 'Mcp'] as const).flatMap((kind) => {
    const members = kind === 'Skill' ? pkg.skills : pkg.servers;
    const ids = agentPluginResourceNames(members.map((member) => member.name));
    return members.map((member) => {
      const name = member.name;
      const id = ids.get(name)!;
      const component = (kind === 'Skill' ? 'skill:' : 'mcp:') + name;
      const display = componentAssetLocalization(
        manifest,
        kind === 'Skill' ? 'skills' : 'servers',
        name,
        'metadata' in member ? member.metadata : { name }
      );
      return {
        apiVersion,
        kind,
        metadata: {
          ...metadata(id, display, icons[component]),
          ...namespaceFor(component),
          ...(references[component] ? { references: references[component] } : {})
        },
        spec: {
          path: 'path' in member ? member.path : 'mcp.json',
          ...(name !== id ? { sourceName: name } : {})
        }
      };
    });
  });
  const contains = Object.fromEntries(
    (['Skill', 'Mcp'] as const).flatMap((kind) => {
      const group = children.filter((member) => member.kind === kind);
      if (!group.length) return [];
      const refs = group.every(({ metadata }) => metadata.namespace === rootNamespace.namespace)
        ? group.map(({ metadata }) => metadata.name)
        : Object.fromEntries(
            group.map(({ metadata }) => [
              metadata.name,
              { namespace: metadata.namespace ?? 'default' }
            ])
          );
      return [[kind === 'Skill' ? 'skills' : 'mcps', refs]];
    })
  );
  const { $schema: _schema, ...publication } = manifest;
  return [
    {
      apiVersion,
      kind: 'Plugin' as const,
      metadata: {
        ...metadata(root, documentAssetLocalization(manifest), icons.root),
        ...rootNamespace,
        ...(references.root ? { references: references.root } : {})
      },
      spec: { agentPlugins: publication, ...(children.length ? { contains } : {}) }
    },
    ...children
  ];
}

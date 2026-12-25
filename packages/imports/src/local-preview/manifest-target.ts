import { composedManifestSupply, manifestInstallIndex } from './manifest-install.js';
import { stringify } from 'yaml';
import { trustedServiceComponent } from './standard/trusted-service.js';
import type { AgentPluginBundle } from './standard/types.js';
import {
  ASSET_I18N_NAMESPACE,
  assetLocale,
  canonicalPluginContract,
  documentAssetLocalization,
  normalizeAssetI18n,
  localizedAsset,
  localizedAssetField,
  parsePluginPackageMetadata,
  parseResourceIcon,
  pluginCatalogTagPairs,
  pluginDeclarationSchema,
  type PluginDocumentDeclaration,
  type PluginReference
} from '@keeco/contracts';
import {
  assembleManifestPackage,
  generatedManifestPatch as targetPatch,
  type ManifestFile,
  type ManifestAssembly
} from './manifest-assembly.js';
import { toBundlePackageSupply } from './bundle.js';
import { isLocaleTagLists, manifestResourceKey } from '@keeco/imports/manifest';
import { parseAgentPluginPackage } from './standard/package.js';
import { agentPluginResourceDocuments } from './agent-plugin-manifest.js';
import { parseStandaloneSkillPackage } from './standard/standalone.js';
import { toStandardPackageSupply } from './standard/supply.js';
import { isObject, MCP_SCHEMA, PLUGIN_SCHEMA } from './standard/types.js';

export class UnsupportedManifestTarget extends Error {}
function jsonFile(path: string, document: unknown): ManifestFile {
  return { path, content: new TextEncoder().encode(JSON.stringify(document)) };
}

/** Project each resource's presentation into its own catalog dictionary. */
function catalogManifest(
  document: Record<string, unknown>,
  assembly: ManifestAssembly,
  pathPrefix = ''
) {
  const namespaces: Record<string, string> = {};
  const icons: Record<string, string> = {};
  const references: Record<string, PluginReference[]> = {};
  // Detail-page documents are presentation, so they travel with references
  // instead of entering the sealed capability declaration.
  const documentation: Record<string, PluginDocumentDeclaration[]> = {};
  const existing = documentAssetLocalization(document).i18n;
  const locales = new Map<string, Record<string, string>>();
  const taggedBases = new Set<string>();
  const sourceLocale = existing?.defaultLocale ?? 'und';
  for (const [key, { resource, display }] of assembly.parts) {
    const { metadata, kind } = resource;
    if (key !== assembly.root && kind !== 'Skill' && kind !== 'Mcp') continue;
    const protocolName = resource.spec.sourceName ?? metadata.name;
    if (metadata.namespace) {
      if (key === assembly.root) namespaces.root = metadata.namespace;
      if (kind === 'Skill') namespaces['skill:' + protocolName] = metadata.namespace;
      if (kind === 'Mcp') namespaces['mcp:' + protocolName] = metadata.namespace;
    }
    if (metadata.references) {
      if (key === assembly.root) references.root = metadata.references;
      if (kind === 'Skill') references['skill:' + protocolName] = metadata.references;
      if (kind === 'Mcp') references['mcp:' + protocolName] = metadata.references;
    }
    if (key === assembly.root && display.documentation?.length)
      documentation.root = display.documentation;
    const icon = parseResourceIcon(metadata.icon);
    if (icon) {
      const ref = 'src' in icon ? icon.src : pathPrefix + icon.path;
      if (key === assembly.root) icons.root = ref;
      if (kind === 'Skill') icons['skill:' + protocolName] = ref;
      if (kind === 'Mcp') icons['mcp:' + protocolName] = ref;
    }
    const prefix =
      kind === 'Skill'
        ? 'skills.' + protocolName + '.'
        : kind === 'Mcp'
          ? 'servers.' + protocolName + '.'
          : '';
    const bases = new Set([prefix, ...(key === assembly.root ? [''] : [])]);
    function add(locale: string, field: string, value: string | undefined) {
      if (!value) return;
      const labels = locales.get(locale) ?? {};
      for (const base of bases) labels[base + field] = value;
      locales.set(locale, labels);
    }
    const translations = display.i18n?.translations ?? {};
    // The authored fallback can differ from an explicit translation in the package's source locale.
    for (const locale of new Set(['und', sourceLocale])) {
      add(locale, 'name', metadata.title);
      add(locale, 'description', metadata.description);
      for (const [field, value] of Object.entries(translations.und ?? {}))
        add(locale, field, value);
    }
    for (const [locale, fields] of Object.entries(translations)) {
      if (locale !== 'und')
        for (const [field, value] of Object.entries(fields)) add(locale, field, value);
    }
    if (metadata.tags) for (const base of bases) taggedBases.add(base);
  }
  const extensions = isObject(document.extensions) ? document.extensions : {};
  const prior = extensions[ASSET_I18N_NAMESPACE];
  const own = isObject(prior) ? prior : {};
  const next = { ...own };
  if (Object.keys(namespaces).length) next.namespaces = namespaces;
  else delete next.namespaces;
  if (Object.keys(icons).length) next.icons = icons;
  if (Object.keys(references).length) next.references = references;
  else if (assembly.resource.spec.agentPlugins) delete next.references;
  if (Object.keys(documentation).length) next.documentation = documentation;
  else if (assembly.resource.spec.agentPlugins) delete next.documentation;
  if (!sameValue(own, next))
    document = {
      ...document,
      extensions: { ...extensions, [ASSET_I18N_NAMESPACE]: next }
    };
  if (!locales.size && !taggedBases.size) return document;
  // Replace positional tags only for resources that explicitly supplied a tag set.
  const original = existing?.translations ?? {};
  const previous =
    sourceLocale === 'und'
      ? original
      : {
          ...original,
          und: { ...original[sourceLocale], ...original.und }
        };
  for (const [locale, messages] of Object.entries(previous)) {
    const preserved = Object.entries(messages).filter(([field]) => {
      const tag = /^(.*\.)?tags\.(?:\d+|count)$/.exec(field);
      return !tag || !taggedBases.has(tag[1] ?? '');
    });
    locales.set(locale, { ...Object.fromEntries(preserved), ...locales.get(locale) });
  }
  const i18n = normalizeAssetI18n({
    defaultLocale: 'und',
    translations: Object.fromEntries(locales)
  });
  // Reimporting the published dictionary must retain the original manifest bytes and digest.
  if (next.i18n && sameValue(next.i18n, i18n)) return document;
  return {
    ...document,
    extensions: { ...extensions, [ASSET_I18N_NAMESPACE]: { ...next, i18n } }
  };
}

/** Materialize only representations the installed host can enforce without discarding an edge or permission. */
export function manifestPackageSupply(
  files: ManifestFile[],
  assembly = assembleManifestPackage(files),
  directories: string[] = []
) {
  const root = assembly.resource;
  const members = [...assembly.parts.values()];
  const composed = () => {
    if (root.spec.requires || root.spec.client)
      throw new UnsupportedManifestTarget('Runtime requirements need an executable Bundle');
    return composedManifestSupply(
      files,
      assembly,
      directories,
      catalogManifest(
        {
          name: root.metadata.name,
          description: root.metadata.description ?? root.metadata.name
        },
        assembly
      )
    );
  };
  if (
    Object.keys(root.spec.dependencies ?? {}).length ||
    members.some(
      (p) =>
        p.uses.length ||
        p.asset.kind === 'Workflow' ||
        p.asset.kind === 'Model' ||
        (p.asset.kind === 'Agent' && (p.owner !== null || !p.asset.contract)) ||
        (p.asset.kind === 'Plugin' && p.owner !== null)
    )
  ) {
    return composed();
  }
  const skills = members.flatMap(({ asset, resource }) =>
    asset.kind === 'Skill' ? [{ name: asset.skill.name, hostEntry: resource.spec.hostEntry }] : []
  );
  const skillNames = skills.map((s) => s.name);
  const mcpServers = members.flatMap(({ asset }) => (asset.kind === 'Mcp' ? [asset.server] : []));
  if (
    new Set(skillNames).size !== skillNames.length ||
    new Set(mcpServers.map((server) => server.name)).size !== mcpServers.length
  )
    return composed();
  if (root.kind === 'Skill' && root.spec.path === 'SKILL.md') {
    const standalone = parseStandaloneSkillPackage(files);
    const manifest = catalogManifest(
      {
        ...standalone.originalManifest,
        ...(root.metadata.version ? { version: root.metadata.version } : {})
      },
      assembly,
      'skills/' + root.metadata.name + '/'
    );
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files: standalone.files.map((file) =>
        file.path === 'plugin.json' ? jsonFile('plugin.json', manifest) : file
      )
    });
    if (!parsed.ok) throw Error(parsed.error);
    return toStandardPackageSupply(parsed.pkg);
  }
  const pkgFile = files.find((f) => f.path === 'package.json');
  const npm =
    pkgFile && JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pkgFile.content));
  if (npm && root.metadata.version && npm.version !== root.metadata.version) {
    npm.version = root.metadata.version;
    files = files.map((file) => (file.path === 'package.json' ? jsonFile(file.path, npm) : file));
  }
  const metadata = pkgFile && parsePluginPackageMetadata(npm);
  if (
    members.some(({ resource }) => resource.spec.hostEntry) &&
    (!metadata?.name || (!metadata.runtime?.bundle && !root.spec.patches) || root.spec.agentPlugins)
  )
    throw Error('A host-provided Skill requires a native Bundle');
  if (root.spec.targets?.dsh && (!metadata?.name || !metadata.version || root.spec.agentPlugins))
    throw Error('A DSH target belongs to a named and versioned native Bundle');
  // An Agent Plugins distribution may also ship ordinary npm metadata for its host-owned code.
  const publication = root.spec.agentPlugins;
  if (
    !metadata ||
    (!metadata.runtime &&
      !npm.dsh &&
      (publication || !assembly.patches.length || files.some((f) => f.path === 'plugin.json')))
  ) {
    const part = assembly.parts.get(assembly.root)!;
    if (
      assembly.patches.length ||
      ('contract' in part.asset &&
        part.asset.contract &&
        (part.asset.contract.capabilities.length ||
          part.asset.contract.identities.length ||
          part.asset.contract.connections?.length ||
          root.spec.requires ||
          root.spec.client ||
          root.spec.permissions ||
          root.spec.publicActions ||
          root.spec.operationGroups))
    )
      throw Error('Cordis 插件需要在 package.json 中提供模块入口、包名和发行版本。');
    const target = new Map(
      files.filter((f) => !publication || f.path !== 'keeco.yaml').map((f) => [f.path, f])
    );
    for (const { asset } of members)
      if (asset.kind === 'Skill') {
        const prefix = asset.path.slice(0, asset.path.lastIndexOf('/') + 1);
        if (asset.path !== prefix + 'SKILL.md') throw Error('Skill.path 必须指向 SKILL.md');
        const canonical = 'skills/' + asset.skill.name + '/';
        if (prefix === canonical) continue;
        for (const f of files)
          if (f.path.startsWith(prefix)) {
            // A plugin can put SKILL.md at its root. Keep the other skills and the
            // package descriptors out of this skill, including on reimport.
            if (
              !prefix &&
              (f.path.startsWith('skills/') ||
                ['plugin.json', 'mcp.json', 'package.json', 'keeco.yaml'].includes(f.path))
            )
              continue;
            const path = canonical + f.path.slice(prefix.length);
            const existing = target.get(path);
            if (existing) {
              // A reimport can already contain the compiler's canonical copy.
              if (
                existing.content.length !== f.content.length ||
                !existing.content.every((byte, i) => byte === f.content[i])
              )
                throw Error('技能目标文件重名：' + path);
              continue;
            }
            target.set(path, { ...f, path });
          }
      }
    const pluginFile = target.get('plugin.json');
    const manifest = publication
      ? { ...publication, $schema: PLUGIN_SCHEMA }
      : pluginFile
        ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pluginFile.content))
        : {
            $schema: PLUGIN_SCHEMA,
            name: root.metadata.name,
            description: root.metadata.description ?? root.metadata.name,
            ...(metadata?.version ? { version: metadata.version } : {})
          };
    if (!isObject(manifest)) throw Error('Invalid plugin.json');
    if (root.metadata.version) manifest.version = root.metadata.version;
    let localized = manifest;
    if (publication) {
      const baseline = parseAgentPluginPackage({
        market: 'agent-plugins',
        files: [
          ...[...target.values()].filter((f) => f.path !== 'plugin.json'),
          jsonFile('plugin.json', manifest)
        ],
        directories
      });
      if (!baseline.ok) throw Error(baseline.error);
      const docs = agentPluginResourceDocuments(baseline.pkg);
      if (docs[0]?.metadata.name !== root.metadata.name)
        throw Error('Agent Plugins publication name differs from the root resource');
      if (
        docs.some(
          (doc) =>
            !sameValue(
              doc.metadata,
              assembly.parts.get(
                manifestResourceKey(doc.kind, doc.metadata.name, doc.metadata.namespace)
              )?.resource.metadata ?? null
            )
        )
      )
        localized = catalogManifest(
          docs[0]?.metadata.description === root.metadata.description
            ? manifest
            : { ...manifest, description: root.metadata.description ?? '' },
          assembly
        );
      if (
        pluginFile &&
        !sameValue(
          {
            ...JSON.parse(new TextDecoder().decode(pluginFile.content)),
            ...(root.metadata.version ? { version: root.metadata.version } : {})
          },
          localized
        )
      )
        throw Error('plugin.json conflicts with the Agent Plugins publication');
    } else localized = catalogManifest(manifest, assembly);
    if (!pluginFile || localized !== manifest || root.metadata.version)
      target.set('plugin.json', jsonFile('plugin.json', localized));
    if (!target.has('mcp.json') && mcpServers.length)
      target.set(
        'mcp.json',
        jsonFile('mcp.json', {
          $schema: MCP_SCHEMA,
          mcpServers: Object.fromEntries(mcpServers.map((s) => [s.name, s.config]))
        })
      );
    const parsed = parseAgentPluginPackage({
      market: 'agent-plugins',
      files: [...target.values()],
      directories
    });
    if (!parsed.ok) throw Error(parsed.error);
    const names = (items: string[]) => JSON.stringify(items.sort());
    if (
      parsed.pkg.name !== (publication?.name ?? root.metadata.name) ||
      names(parsed.pkg.skills.map((s) => s.name)) !== names(skillNames) ||
      names(parsed.pkg.servers.map((s) => s.name)) !== names(mcpServers.map((s) => s.name))
    )
      throw Error('现有 Agent Plugins 清单与 keeco.yaml 声明的成员不一致。');
    for (const { asset } of members)
      if (
        asset.kind === 'Mcp' &&
        !sameValue(
          asset.server.config,
          parsed.pkg.servers.find((s) => s.name === asset.server.name)?.config
        )
      )
        throw Error('MCP 目标配置与 ' + asset.path + ' 不一致。');
    const supply = toStandardPackageSupply(parsed.pkg);
    if (
      supply.components.some(
        (c) =>
          c.kind !== 'agent-skill' &&
          c.kind !== 'mcp-server' &&
          !(publication && c.kind === 'trusted-service')
      )
    )
      throw Error('目标包包含 keeco.yaml 未声明的组件。');
    return supply;
  }
  if (publication) throw Error('Agent Plugins publication requires a content target');
  if (metadata.format === 'dsh')
    throw new UnsupportedManifestTarget('请先构建并审阅 KeeCo 宿主目标。');
  if (!metadata.name || !metadata.version) throw Error('package.json 缺少发行名称或版本。');
  const rootPart = assembly.parts.get(assembly.root)!;
  if (!('contract' in rootPart.asset) || !rootPart.asset.contract)
    throw Error('带 npm 宿主模块的发行物需要 Plugin 或声明原生操作的 Agent 根资源。');
  const { identities, ...contract } = rootPart.asset.contract;
  if (identities.length) return composed();
  // The native declaration can carry paired zh-CN/en labels. The catalog carries full locale lists.
  const tags = root.metadata.tags;
  let pairedTags = contract.tags;
  if (tags && isLocaleTagLists(tags)) {
    const zh = tags['zh-CN'];
    pairedTags =
      zh && tags.en?.length === zh.length
        ? pluginCatalogTagPairs.safeParse(
            zh.map((label, i) => ({ 'zh-CN': label, en: tags.en![i] }))
          ).data
        : undefined;
  }
  const standardSkills = skills.filter((s) => !s.hostEntry).map((s) => s.name);
  const declaration = pluginDeclarationSchema.parse({
    specVersion: '1.1',
    ...contract,
    ...(contract.translations
      ? {
          translations: Object.fromEntries(
            Object.keys(contract.translations).map((locale) => {
              const text = localizedAsset(rootPart.display, locale);
              const developer = localizedAssetField(rootPart.display, 'developer', locale);
              const source = localizedAssetField(rootPart.display, 'source', locale);
              return [
                assetLocale(locale),
                {
                  displayName: text.name,
                  summary: text.description || contract.summary,
                  ...(developer ? { developer } : {}),
                  ...(source ? { source } : {})
                }
              ];
            })
          )
        }
      : {}),
    tags: pairedTags,
    ...(standardSkills.length ? { skills: standardSkills } : {}),
    ...(mcpServers.length ? { mcps: mcpServers.map((s) => s.name) } : {})
  });
  // The legacy host reads fixed skill/MCP locations. Never bind a different asset with the same name.
  for (const { asset } of members) {
    if (asset.kind === 'Skill' && asset.path !== 'skills/' + asset.skill.name + '/SKILL.md')
      throw Error('Bundle 1.1 技能需要标准 skills/<name>/SKILL.md 路径。');
    if (asset.kind === 'Mcp' && asset.path !== 'mcp.json')
      throw Error('Bundle 1.1 MCP 需要根目录的 mcp.json。');
  }
  const external = (metadata.runtime?.bundle?.patch ?? []).filter((path) => path !== targetPatch);
  const runtime = metadata.runtime;
  const requires = root.spec.client?.requires;
  if (requires && runtime?.client?.requires && !sameValue(requires, runtime.client.requires))
    throw Error('keeco.runtime.client.requires conflicts with keeco.yaml');
  const client =
    requires && !runtime?.client?.requires
      ? { platform: 'web', ...runtime?.client, requires }
      : undefined;
  if (client && assembly.externalDeclaration) {
    npm.keeco.runtime.client = client;
    files = files.map((file) => (file.path === 'package.json' ? jsonFile(file.path, npm) : file));
  }
  const catalog = catalogManifest(npm, assembly);
  if (assembly.externalDeclaration) {
    // The immutable native contract remains authoritative. Both sources must agree before publication.
    if (!sameValue(declaration, assembly.externalDeclaration))
      throw Error('原生 patch 与 keeco.yaml 声明不一致。');
    return toBundlePackageSupply(files, catalog);
  }
  if (files.some((f) => f.path === targetPatch))
    throw Error('生成的 Cordis patch 与包内文件重名。');
  const patched = {
    ...catalog,
    ...(Array.isArray(npm.files) ? { files: [...new Set([...npm.files, targetPatch])] } : {}),
    keeco: {
      ...npm.keeco,
      runtime: {
        ...runtime,
        ...(client ? { client } : {}),
        schemaVersion: 1,
        bundle: { ...runtime?.bundle, patch: [...external, targetPatch] }
      }
    }
  };
  const targetFiles = files.map((f) =>
    f.path === 'package.json' ? jsonFile('package.json', patched) : f
  );
  targetFiles.push(
    jsonFile(targetPatch, [{ keeco: declaration }, ...(external.length ? [] : assembly.patches)])
  );
  return toBundlePackageSupply(targetFiles);
}

function sameValue(a: unknown, b: unknown): boolean {
  return canonicalPluginContract(a) === canonicalPluginContract(b);
}

export function importManifestPackage(
  files: ManifestFile[],
  directories: string[] = [],
  options: { generateBundlePatch?: boolean } = {}
) {
  const assembly: ManifestAssembly = assembleManifestPackage(files, { ...options, directories });
  const supply = manifestPackageSupply(files, assembly, directories);
  return {
    rootKind: assembly.resource.kind,
    supply: supply.files.some((file) => file.path === 'keeco.yaml')
      ? { ...supply, manifestIndex: manifestInstallIndex(assembly) }
      : supply
  };
}

/** Emit a standalone Agent Plugins distribution, including its directory inventory. */
export function manifestToAgentPlugin(files: ManifestFile[], directories: string[] = []) {
  const { supply } = importManifestPackage(files, directories);
  if (supply.format !== 'agent-plugins')
    throw new UnsupportedManifestTarget('Agent Plugins cannot represent this native Bundle');
  return {
    files: supply.files.filter((file) => file.path !== 'keeco.yaml'),
    directories: supply.directories
  };
}

/** Convert supplied bytes only. Refuse partial discovery instead of silently publishing fewer components. */
export function agentPluginToManifest(bundle: AgentPluginBundle) {
  if (
    bundle.files.some((f) => f.path === 'keeco.yaml') ||
    bundle.directories?.includes('keeco.yaml')
  )
    throw Error('keeco.yaml already exists in the source package');
  const parsed = parseAgentPluginPackage(bundle);
  if (!parsed.ok) throw Error(parsed.error);
  const issue = parsed.pkg.diagnostics.find(
    (d) => d.layer === 'component' || d.layer === 'resource'
  );
  if (issue) throw Error(issue.path + ': ' + issue.message);
  trustedServiceComponent(parsed.pkg);
  const docs = agentPluginResourceDocuments(parsed.pkg);
  const yaml = docs
    .map((doc) => stringify(doc, { lineWidth: 0, aliasDuplicateObjects: false }))
    .join('---\n');
  const files = [
    ...parsed.pkg.files.filter((f) => f.path !== 'plugin.json'),
    { path: 'keeco.yaml', content: new TextEncoder().encode(yaml) }
  ];
  manifestToAgentPlugin(files, parsed.pkg.directories);
  return { files, directories: parsed.pkg.directories };
}

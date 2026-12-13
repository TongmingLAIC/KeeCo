import { isDeepStrictEqual } from 'node:util';
import { keecoCreationKinds, parseResourceIcon } from '@keeco/contracts';
import {
  manifestMemberKey,
  type ManifestResource,
  type ResourceGroup
} from '@keeco/imports/manifest';
import { generatedManifestPatch } from '@keeco/imports/manifest-assembly';
import type { KeeCoCreationMemberTarget } from '@keeco/contracts';
import { creationFileChanges, type inspectCreationCandidate } from './keeco-creation-candidate.js';

type Package = ReturnType<typeof inspectCreationCandidate>;
const packageFiles = new Set(['package.json', 'plugin.json', 'mcp.json', generatedManifestPatch]);

export function requireCreationMemberTarget(source: Package, target: KeeCoCreationMemberTarget) {
  const key = target.mode === 'create' ? target.parentKey : target.memberKey;
  const part = source.assembly.parts.get(key);
  if (source.kind !== 'Plugin' || !part) throw Error('请在当前插件包中选择成员。');
  if (target.mode === 'create') {
    if (part.resource.kind !== 'Plugin' && part.resource.kind !== 'Agent')
      throw Error('请选择可包含成员的插件或智能体。');
    return target.kind;
  }
  const kind = keecoCreationKinds.find((value) => value === part.resource.kind);
  if (key === source.key || !kind) throw Error('请选择包内的插件、技能、智能体或工作流。');
  return kind;
}

function withoutRelations(resource: ManifestResource, added: ReadonlySet<string>) {
  const spec = { ...resource.spec };
  for (const field of ['contains', 'uses'] as const) {
    const groups = Object.entries(spec[field] ?? {}).flatMap(([group, refs]) => {
      const kept = Object.entries(refs).filter(
        ([alias, ref]) =>
          ref.dependency ||
          !added.has(
            manifestMemberKey(group as ResourceGroup, alias, ref, resource.metadata.namespace)
          )
      );
      return kept.length ? [[group, Object.fromEntries(kept)]] : [];
    });
    if (groups.length) spec[field] = Object.fromEntries(groups);
    else delete spec[field];
  }
  return { ...resource, spec };
}

function comparable(resource: ManifestResource, root: boolean) {
  if (!root) return resource;
  const metadata = { ...resource.metadata };
  delete metadata.version;
  return { ...resource, metadata };
}

function belongsTo(resource: ManifestResource, path: string) {
  if (resource.kind === 'Model') return false;
  const declared = resource.spec.path;
  const icon = parseResourceIcon(resource.metadata.icon);
  const group = {
    Plugin: 'plugins',
    Agent: 'agents',
    Workflow: 'workflows',
    Skill: 'skills',
    Mcp: 'mcps'
  }[resource.kind];
  const namespace = resource.metadata.namespace;
  const directory =
    [
      group,
      ...(namespace && namespace !== 'default' ? [namespace] : []),
      resource.metadata.name
    ].join('/') + '/';
  return (
    path === declared ||
    (icon && 'path' in icon && icon.path === path) ||
    path.startsWith(directory) ||
    (resource.kind === 'Skill' &&
      declared?.includes('/') &&
      path.startsWith(declared.slice(0, declared.lastIndexOf('/') + 1)))
  );
}

/** Localized changes keep package-wide publication metadata and sibling definitions under the root review. */
export function validateCreationMemberChange(
  source: Package,
  next: Package,
  target: KeeCoCreationMemberTarget
) {
  requireCreationMemberTarget(source, target);
  if (next.key !== source.key || next.supply.packageKey !== source.supply.packageKey)
    throw Error('成员操作须保留整包标识。');
  const before = source.assembly.parts;
  const after = next.assembly.parts;
  const added = new Set([...after.keys()].filter((key) => !before.has(key)));
  let memberKey: string;
  if (target.mode === 'create') {
    const direct = [...added].filter((key) => !added.has(after.get(key)!.owner ?? ''));
    if (
      direct.length !== 1 ||
      after.get(direct[0]!)?.owner !== target.parentKey ||
      after.get(direct[0]!)?.resource.kind !== target.kind
    )
      throw Error('请在选定位置添加一个指定类型的成员及其子成员。');
    memberKey = direct[0]!;
  } else {
    if (added.size) throw Error('改进成员须保留现有包内结构。');
    memberKey = target.memberKey;
  }
  const editable = target.mode === 'create' ? added : new Set([memberKey]);
  let definitionChanged = false;
  for (const [key, original] of before) {
    const current = after.get(key);
    if (!current || original.owner !== current.owner)
      throw Error('成员操作须保留现有成员及其归属。');
    if (editable.has(key)) {
      definitionChanged = !isDeepStrictEqual(original.resource, current.resource);
      continue;
    }
    const parent = target.mode === 'create' && target.parentKey === key;
    const left = parent ? withoutRelations(original.resource, new Set()) : original.resource;
    const right = parent ? withoutRelations(current.resource, added) : current.resource;
    if (
      !isDeepStrictEqual(
        comparable(left, key === source.key),
        comparable(right, key === source.key)
      )
    )
      throw Error('改动了范围之外的资源声明：' + key);
  }
  let contentsChanged = false;
  for (const change of creationFileChanges(source.files, next.files)) {
    if (change.path === 'keeco.yaml') continue;
    if (packageFiles.has(change.path))
      throw Error('共享发布文件须通过改进整包处理：' + change.path);
    const owners = [...before, ...after].filter(([, part]) =>
      belongsTo(part.resource, change.path)
    );
    const original = before.get(memberKey)?.resource;
    if (
      !owners.length ||
      owners.some(([key]) => !editable.has(key)) ||
      (change.before !== null && (!original || !belongsTo(original, change.path)))
    )
      throw Error('改动了目标成员范围之外的文件：' + change.path);
    contentsChanged = true;
  }
  if (target.mode === 'optimize' && !definitionChanged && !contentsChanged)
    throw Error('候选没有改动所选成员。');
  return memberKey;
}

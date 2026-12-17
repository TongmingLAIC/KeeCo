import type { SkillManifestView, TenantSkillView } from '@keeco/shared/api';

export const skillOrigins = {
  authored: '自建',
  builtin: '随产品提供',
  imported: '导入',
  unrecorded: '来源未记录'
};

export const skillStates = {
  ready: '可用',
  needs_resolution: '待完善',
  not_created: '未完成',
  revoked: '已停用',
  archived: '已归档'
};

export const skillStatusColor: Record<string, string> = {
  ready: 'success',
  needs_resolution: 'warning',
  not_created: 'default',
  revoked: 'error',
  archived: 'default'
};

export function skillRevisionStatus(skill: TenantSkillView) {
  if (skill.latestRevisionRevoked) return 'revoked';
  return skill.latestRevisionStatus ?? 'not_created';
}

export function skillCatalogStatus(skill: TenantSkillView) {
  return skill.status === 'archived' ? 'archived' : skillRevisionStatus(skill);
}

export function skillSourceOwner(skill: TenantSkillView) {
  if (skill.origin === 'builtin') return 'KeeCo';
  return skill.createdByCurrentUser ? '我' : '';
}

interface SkillFile {
  path: string;
  label: string;
  markdown: boolean;
  digest?: string;
  inline?: string;
}

export function skillFiles(manifest: SkillManifestView): SkillFile[] {
  const schemas = [
    ['schemas/input.json', '输入约定', manifest.inputSchemaDigest],
    ['schemas/output.json', '输出约定', manifest.outputSchemaDigest]
  ] as const;
  const entry = manifest.entry ?? 'SKILL.md';
  const labels = { instruction: '指令', reference: '参考资料', code: '脚本' };
  const files: SkillFile[] = [];
  if (manifest.instructionTemplate !== undefined) {
    files.push({
      path: entry,
      label: '指令',
      markdown: true,
      inline: manifest.instructionTemplate
    });
  }
  const order = { instruction: 0, reference: 1, code: 2 };
  for (const asset of (manifest.assets ?? []).toSorted((a, b) => order[a.kind] - order[b.kind])) {
    if (schemas.some(([path, , digest]) => asset.path === path && asset.contentDigest === digest))
      continue;
    files.push({
      path: asset.path,
      label: labels[asset.kind],
      markdown:
        asset.kind === 'instruction' ||
        (asset.kind === 'reference' && asset.mediaType === 'text/markdown'),
      digest: asset.contentDigest
    });
  }
  for (const [path, label, digest] of schemas) {
    // Legacy manifests may use the conventional schema path for a different
    // reference. Keep both the reference and the declared schema readable.
    const collision = files.some((file) => file.path === path);
    files.push({ path: collision ? label : path, label, digest, markdown: false });
  }
  return files;
}

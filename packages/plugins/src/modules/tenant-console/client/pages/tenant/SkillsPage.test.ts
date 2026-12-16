import { describe, expect, it } from 'vitest';
import type { TenantSkillView } from '@keeco/shared/api';
import { skillCatalogStatus, skillFiles, skillRevisionStatus } from './skillCatalog';

describe('SkillsPage 不可变 Revision 状态', () => {
  it('只把就绪且未撤销的最新 Revision 视为可执行', () => {
    expect(skillRevisionStatus(skill({ latestRevisionStatus: 'ready' }))).toBe('ready');
    expect(
      skillRevisionStatus(skill({ latestRevisionStatus: 'ready', latestRevisionRevoked: true }))
    ).toBe('revoked');
  });

  it('对待解析或尚未创建 Revision 的项目保持显式非可执行状态', () => {
    expect(skillRevisionStatus(skill({ latestRevisionStatus: 'needs_resolution' }))).toBe(
      'needs_resolution'
    );
    expect(skillRevisionStatus(skill({ latestRevisionStatus: undefined }))).toBe('not_created');
  });
});

describe('技能目录与文件', () => {
  it('归档技能保留正文版本，但目录不显示可用', () => {
    expect(skillCatalogStatus(skill({ status: 'archived', latestRevisionStatus: 'ready' }))).toBe(
      'archived'
    );
  });
  it('旧版内联正文、相同摘要的输入和输出均可分别选取', () => {
    const files = skillFiles({
      schemaVersion: 'skill-manifest.tlaic.io/v1',
      instructionTemplate: '正文',
      inputSchemaDigest: 'same',
      outputSchemaDigest: 'same',
      operations: []
    });
    expect(files.map((f) => [f.path, f.inline ?? f.digest])).toEqual([
      ['SKILL.md', '正文'],
      ['schemas/input.json', 'same'],
      ['schemas/output.json', 'same']
    ]);
  });
  it('入口排在首位，同路径参考文件不能遮盖修订声明的 Schema', () => {
    const asset = { kind: 'reference' as const, mediaType: 'application/json', sizeBytes: 12 };
    const files = skillFiles({
      schemaVersion: 'skill-manifest.tlaic.io/v2',
      entry: 'SKILL.md',
      assets: [
        { ...asset, path: 'schemas/input.json', contentDigest: 'reference' },
        { ...asset, path: 'schemas/output.json', contentDigest: 'output' },
        {
          ...asset,
          kind: 'instruction',
          mediaType: 'text/markdown',
          path: 'SKILL.md',
          contentDigest: 'body'
        }
      ],
      inputSchemaDigest: 'input',
      outputSchemaDigest: 'output',
      operations: []
    });
    expect(files.map((f) => [f.label, f.digest])).toEqual([
      ['指令', 'body'],
      ['参考资料', 'reference'],
      ['输入约定', 'input'],
      ['输出约定', 'output']
    ]);
  });
});

function skill(overrides: Partial<TenantSkillView>): TenantSkillView {
  return {
    id: 'skill-skill-1',
    tenantId: 'tenant-1',
    name: '摘要技能',
    description: '闭合技能清单',
    status: 'active',
    latestRevisionId: 'skill-revision-1',
    latestRevisionNumber: 1,
    latestRevisionDigest: `sha256:${'b'.repeat(64)}`,
    latestRevisionStatus: 'ready',
    latestRevisionRevoked: false,
    createdAt: '2026-07-29T08:00:00Z',
    updatedAt: '2026-07-29T08:00:00Z',
    ...overrides
  };
}

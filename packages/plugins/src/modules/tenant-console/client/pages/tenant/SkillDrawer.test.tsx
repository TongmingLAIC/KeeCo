import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { tenantSkillsApi } from '@keeco/plugins/skills/client/api/endpoints';
import type { TenantSkillView } from '@keeco/shared/api';
import { ApiError } from '@keeco/shared/api/errors';
import { createReadCache } from '@keeco/shared/hooks/querySupport';
import SkillDetail from './SkillDrawer';

afterEach(() => {
  vi.restoreAllMocks();
});

it('keeps denied skill content and edit controls hidden through a failed retry', async () => {
  const skill: TenantSkillView = {
    id: 'skill',
    tenantId: 'tenant',
    name: '项目周报',
    description: '内部汇总',
    status: 'active',
    canManage: true,
    latestRevisionNumber: 0,
    latestRevisionRevoked: false,
    createdAt: '2026-07-29T08:00:00Z',
    updatedAt: '2026-07-29T08:00:00Z'
  };
  vi.spyOn(tenantSkillsApi, 'getSkill')
    .mockResolvedValueOnce(skill)
    .mockRejectedValueOnce(new ApiError(403, 'Forbidden'))
    .mockRejectedValueOnce(new ApiError(503, 'Unavailable'))
    .mockResolvedValue({ ...skill, name: '新版周报', description: '公开汇总', canManage: false });
  const client = new QueryClient({
    queryCache: createReadCache(),
    defaultOptions: { queries: { retry: false, gcTime: 0 } }
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SkillDetail skillId={skill.id} onBack={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findByText(skill.description);
  expect(screen.getByRole('button', { name: '编辑正文' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  for (const title of ['暂无查看权限', '依赖服务暂不可用']) {
    await screen.findByText(title);
    expect(screen.queryByText(skill.description)).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑正文' })).toBeNull();
    expect(screen.getByRole('button', { name: '返回技能列表' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
  }
  await screen.findByText('公开汇总');
  expect(screen.queryByRole('button', { name: '编辑正文' })).toBeNull();
});

it('dates when the skill was created in the related info panel', async () => {
  const skill: TenantSkillView = {
    id: 'skill',
    tenantId: 'tenant',
    name: '项目周报',
    description: '内部汇总',
    status: 'active',
    canManage: true,
    latestRevisionNumber: 1,
    latestRevisionId: 'rev-1',
    latestRevisionRevoked: false,
    createdAt: '2026-07-01T08:00:00Z',
    updatedAt: '2026-07-29T08:00:00Z'
  };
  vi.spyOn(tenantSkillsApi, 'getSkill').mockResolvedValue(skill);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SkillDetail skillId={skill.id} onBack={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The related info panel names the creator and update time; the skill read
  // also returns createdAt, which the panel must not drop.
  expect(await screen.findByText('创建时间')).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-07-01T08:00:00Z"]')).not.toBeNull();
});

it('dates the skill in the related info panel while editing the content', async () => {
  const skill: TenantSkillView = {
    id: 'skill',
    tenantId: 'tenant',
    name: '项目周报',
    description: '内部汇总',
    status: 'active',
    canManage: true,
    latestRevisionNumber: 1,
    latestRevisionId: 'rev-1',
    latestRevisionRevoked: false,
    createdAt: '2026-07-01T08:00:00Z',
    updatedAt: '2026-07-29T08:00:00Z'
  };
  vi.spyOn(tenantSkillsApi, 'getSkill').mockResolvedValue(skill);
  vi.spyOn(tenantSkillsApi, 'getSkillRevision').mockResolvedValue({
    id: 'rev-1',
    tenantId: skill.tenantId,
    skillId: skill.id,
    revisionNumber: 1,
    status: 'ready' as const,
    revoked: false,
    createdAt: skill.createdAt,
    manifest: {
      schemaVersion: 'skill-manifest.tlaic.io/v1' as const,
      name: skill.name,
      entry: 'SKILL.md',
      instructionTemplate: '内部汇总',
      inputSchemaDigest: 'input',
      outputSchemaDigest: 'output',
      operations: []
    }
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/?edit=content']}>
        <SkillDetail skillId={skill.id} onBack={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // Editing swaps the panel to the content editor, but the same related info
  // panel must still date the skill it is editing.
  expect(await screen.findByText('创建时间')).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-07-01T08:00:00Z"]')).not.toBeNull();
  expect(screen.getByText('更新时间')).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-07-29T08:00:00Z"]')).not.toBeNull();
});

it('查看历史正文后返回最新版本时清除旧文件选择和编辑参数', async () => {
  const timestamp = '2026-07-29T08:00:00Z';
  const skill: TenantSkillView = {
    id: 'skill',
    tenantId: 'tenant',
    name: '发布清单核对',
    description: '核对发布条件',
    status: 'active',
    canManage: true,
    latestRevisionNumber: 2,
    latestRevisionId: 'new',
    latestRevisionRevoked: false,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  vi.spyOn(tenantSkillsApi, 'getSkill').mockResolvedValue(skill);
  vi.spyOn(tenantSkillsApi, 'listSkillRevisions').mockResolvedValue({
    data: [
      { id: 'old', revisionNumber: 1 },
      { id: 'new', revisionNumber: 2 }
    ]
  });
  vi.spyOn(tenantSkillsApi, 'getSkillRevision').mockImplementation(async (id) => ({
    id,
    tenantId: skill.tenantId,
    skillId: skill.id,
    revisionNumber: id === 'old' ? 1 : 2,
    status: 'ready' as const,
    revoked: false,
    createdAt: timestamp,
    manifest: {
      schemaVersion: 'skill-manifest.tlaic.io/v1' as const,
      name: skill.name,
      entry: id === 'old' ? 'previous.md' : 'SKILL.md',
      instructionTemplate: id === 'old' ? '核对旧清单' : '核对新清单',
      inputSchemaDigest: 'input',
      outputSchemaDigest: 'output',
      operations: []
    }
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/?revision=old&file=previous.md&edit=content']}>
        <SkillDetail skillId={skill.id} onBack={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  expect(await screen.findByText('核对旧清单')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '编辑正文' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看最新版本' }));
  expect(await screen.findByText('核对新清单')).toBeTruthy();
  expect(screen.getByRole('button', { name: '编辑正文' })).toBeTruthy();
});

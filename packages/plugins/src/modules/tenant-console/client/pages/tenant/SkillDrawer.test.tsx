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
  expect(screen.getByRole('button', { name: '编辑内容' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  for (const title of ['暂无查看权限', '依赖服务暂不可用']) {
    await screen.findByText(title);
    expect(screen.queryByText(skill.description)).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑内容' })).toBeNull();
    expect(screen.getByRole('button', { name: '返回技能列表' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
  }
  await screen.findByText('公开汇总');
  expect(screen.queryByRole('button', { name: '编辑内容' })).toBeNull();
});

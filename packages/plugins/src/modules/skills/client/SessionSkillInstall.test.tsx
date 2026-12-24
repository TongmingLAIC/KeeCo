import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import type { SkillHubDetail, SkillHubSearchItem } from '@keeco/shared/api/types/skillHub';
import { skillHubApi } from './api/skillHub';
import { SessionSkillInstall, type SkillInstallStart } from './SessionSkillInstall';

vi.mock('./api/skillHub', () => ({
  skillHubApi: {
    detail: vi.fn(),
    listSources: vi.fn(),
    previewPublic: vi.fn(),
    search: vi.fn(),
    searchRepositories: vi.fn()
  }
}));

const detail: SkillHubDetail = {
  sourceKey: 'community',
  remoteAssetId: 'asset-one',
  name: '周报写作',
  description: '按要点写周报',
  lastModifiedAt: '2026-12-01T08:30:00+08:00',
  versions: [
    {
      version: '1.2.0',
      changelog: '支持按周自动生成',
      publishedAt: '2026-12-01T08:30:00+08:00',
      packageAvailable: true
    }
  ],
  fetchedAt: '2026-12-02T00:00:00+08:00',
  stale: false,
  installed: null
};

function mount(start: SkillInstallStart = { sourceKey: 'community', remoteAssetId: 'asset-one' }) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionSkillInstall start={start} scope="session-one" onClose={vi.fn()} />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('explains package incompatibility without offering installation on macOS', async () => {
  vi.mocked(skillHubApi.previewPublic).mockRejectedValue(
    new ApiError(422, 'Incompatible platform', {
      error: {
        code: 'hub_incompatible_platform',
        platform: {
          target: { operatingSystem: 'darwin', clientType: 'desktop' },
          compatibility: { operatingSystems: ['linux', 'win32'], clientTypes: [] }
        }
      }
    })
  );
  mount({
    packageUrl:
      'https://linkee.ac.cn/api/skills/package?id=01a1e91c-84a8-7043-ae13-4ea6693db1e3&version=1.0.2'
  });
  expect(await screen.findByText(/不支持 macOS，仅支持 Linux \/ Windows/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /确认安装/ })).toBeNull();
});

it('shows when the upstream skill was last updated', async () => {
  vi.mocked(skillHubApi.detail).mockResolvedValue({ data: detail });
  mount();
  // The detail header already shows the description; the upstream modification
  // time is separate state a user needs before choosing a version.
  expect(await screen.findByText(/更新于 2026-12-01/)).toBeTruthy();
});

it('shows each version publish time in the version selector', async () => {
  vi.mocked(skillHubApi.detail).mockResolvedValue({ data: detail });
  mount();
  // The selected version renders its own publish time, not just the listing's
  // last-modified time.
  expect(await screen.findByText(/1\.2\.0 · 2026-12-01/)).toBeTruthy();
});

it('shows what changed in the selected version', async () => {
  vi.mocked(skillHubApi.detail).mockResolvedValue({ data: detail });
  mount();
  expect(await screen.findByText(/本版说明：支持按周自动生成/)).toBeTruthy();
});

it('marks a cached skill detail as stale before the user downloads a version', async () => {
  vi.mocked(skillHubApi.detail).mockResolvedValue({ data: { ...detail, stale: true } });
  mount();
  // A failed refresh serves the cached detail marked stale; installing from it
  // would act on possibly outdated versions unless the page says so.
  expect(await screen.findByText('正在显示缓存结果')).toBeTruthy();
});

it('shows who authored the skill and how many times it was installed', async () => {
  vi.mocked(skillHubApi.detail).mockResolvedValue({
    data: { ...detail, author: '周报小组', installs: 128 }
  });
  mount();
  expect(await screen.findByText(/作者 周报小组/)).toBeTruthy();
  expect(screen.getByText(/128 次安装/)).toBeTruthy();
});

it('shows when a community search result was last updated', async () => {
  const item: SkillHubSearchItem = {
    sourceKey: 'community',
    remoteAssetId: 'asset-two',
    name: '日报写作',
    description: '按要点写日报',
    lastModifiedAt: '2026-12-03T09:00:00+08:00',
    subscribeTimes: 4,
    tags: [],
    installed: null
  };
  vi.mocked(skillHubApi.listSources).mockResolvedValue({
    data: [{ key: 'community', origin: 'community' }]
  });
  vi.mocked(skillHubApi.search).mockResolvedValue({
    data: {
      sourceKey: 'community',
      page: 1,
      rows: 12,
      total: 1,
      items: [item],
      fetchedAt: '2026-12-04T00:00:00+08:00',
      stale: false
    }
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionSkillInstall start="search" scope="session-one" onClose={vi.fn()} />
    </QueryClientProvider>
  );
  const input = await screen.findByRole('textbox', { name: '搜索社区技能' });
  fireEvent.change(input, { target: { value: '日报' } });
  fireEvent.submit(input.closest('form')!);
  // The detail view dates the upstream skill with 更新于; the search list must
  // not drop that same freshness when the user picks a result.
  expect(await screen.findByText(/更新于 2026-12-03/)).toBeTruthy();
});

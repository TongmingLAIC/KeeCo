import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { SkillHubDetail } from '@keeco/shared/api/types/skillHub';
import { skillHubApi } from './api/skillHub';
import { SessionSkillInstall } from './SessionSkillInstall';

vi.mock('./api/skillHub', () => ({
  skillHubApi: { detail: vi.fn(), listSources: vi.fn() }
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

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionSkillInstall
        start={{ sourceKey: 'community', remoteAssetId: 'asset-one' }}
        scope="session-one"
        onClose={vi.fn()}
      />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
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

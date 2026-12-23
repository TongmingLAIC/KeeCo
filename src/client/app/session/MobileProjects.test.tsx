import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { ProjectMaterialView, ProjectView } from '@keeco/contracts';
import { MobileProjectFiles, MobileProjectOverview, MobileProjectRow } from './MobileProjects';

const material: ProjectMaterialView = {
  id: 'm1',
  projectId: 'p1',
  kind: 'document',
  documentId: 'd1',
  title: '需求说明',
  format: 'docx',
  pinnedVersion: 3,
  pinnedDigest: 'sha256:abc',
  lifecycle: 'active',
  source: 'current',
  currentVersion: 3,
  addedAt: '2026-12-01T09:00:00.000Z',
  removedAt: null
};

vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user: { accountId: 'owner' } }) }));

vi.mock('@keeco/plugins/projects/client/workspace/useProjectReferences', () => ({
  useProjectReferences: () => ({ references: [material], active: true, retry: () => {} })
}));

const project: ProjectView = {
  id: 'p1',
  name: '客户交付',
  description: '',
  lifecycle: 'active',
  revision: 1,
  sessionCount: 0,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z'
};

it('shows when a project reference was added on the phone, matching the desktop list', () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <MobileProjectFiles project={project} settingsHref="/projects/p1/settings" />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop reference list renders "加入于" (addedAt); the mobile file list
  // must not silently drop when the reference was pinned.
  expect(screen.getByText(/加入于/)).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-12-01T09:00:00.000Z"]')).not.toBeNull();
});

it('dates the project overview banner with the project updatedAt, matching the desktop heading', () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <MobileProjectOverview
          project={{ ...project, updatedAt: '2026-12-15T02:30:00.000Z' }}
          settingsHref="/projects/p1/settings"
          back={{ onBack: () => {} }}
          listHref="/projects"
          views={[{ key: 'sessions', label: '会话' }]}
          onView={() => {}}
          startConversation={() => {}}
          search=""
          onSearch={() => {}}
        >
          <div />
        </MobileProjectOverview>
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop project heading shows "更新于 {{time}}" (ProjectViews); the
  // mobile overview banner must keep the project's last-updated time.
  expect(document.querySelector('time[datetime="2026-12-15T02:30:00.000Z"]')).not.toBeNull();
  expect(screen.getByText(/更新于/)).toBeTruthy();
});

it('dates the project list row by creation and update, as the desktop card does', () => {
  render(
    <MemoryRouter>
      <ul>
        <MobileProjectRow
          project={{
            ...project,
            createdAt: '2026-12-01T09:00:00.000Z',
            updatedAt: '2026-12-15T02:30:00.000Z'
          }}
          href="/projects?project=p1"
        />
      </ul>
    </MemoryRouter>
  );
  // The desktop card and the mobile overview banner both show 创建于 + 更新于;
  // the mobile list row (the same mobile branch) must not drop the creation date.
  expect(screen.getByText(/创建于/)).toBeTruthy();
  expect(screen.getByText(/更新于/)).toBeTruthy();
});

it('dates when the project was created, as the desktop heading does', () => {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <MobileProjectOverview
          project={{
            ...project,
            createdAt: '2026-12-01T09:00:00.000Z',
            updatedAt: '2026-12-15T02:30:00.000Z'
          }}
          settingsHref="/projects/p1/settings"
          back={{ onBack: () => {} }}
          listHref="/projects"
          views={[{ key: 'sessions', label: '会话' }]}
          onView={() => {}}
          startConversation={() => {}}
          search=""
          onSearch={() => {}}
        >
          <div />
        </MobileProjectOverview>
      </MemoryRouter>
    </QueryClientProvider>
  );
  // The desktop project heading dates the project with both 创建于 and 更新于;
  // the phone banner must not drop when the project was created.
  expect(document.querySelector('time[datetime="2026-12-01T09:00:00.000Z"]')).not.toBeNull();
  expect(screen.getByText(/创建于/)).toBeTruthy();
});

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionConversationTitle } from './SessionProjectTitle';

vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  getProject: async (id: string) => ({
    project: {
      id,
      name: '产品发布',
      lifecycle: 'active',
      localFolder: { path: '/release' },
      auxiliaryFolders: [{ id: 'reference', path: '/artwork', access: 'read' }]
    }
  }),
  projectManagementHref: (id: string) => '/projects?project=' + id
}));
afterEach(cleanup);
it('shows the owning project link and the current session when viewing a conversation', async () => {
  const view = render(
    <MemoryRouter>
      <SessionConversationTitle projectId="project" title="发布检查" />
    </MemoryRouter>
  );
  expect((await screen.findByRole('link', { name: '产品发布' })).getAttribute('href')).toBe(
    '/projects?project=project'
  );
  expect(screen.getByRole('heading', { name: '发布检查' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '辅助文件夹（1）' }));
  const dialog = within(await screen.findByRole('dialog', { name: '项目文件夹' }));
  expect(dialog.getByText('/release')).toBeTruthy();
  expect(dialog.getByText('可读写')).toBeTruthy();
  expect(dialog.getByText('/artwork')).toBeTruthy();
  expect(dialog.getByText('只读')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
  view.rerender(
    <MemoryRouter>
      <SessionConversationTitle projectId="project" title={undefined} />
    </MemoryRouter>
  );
  expect(screen.getByRole('link', { name: '产品发布' })).toBeTruthy();
  expect(screen.queryByRole('heading')).toBeNull();
  expect(screen.queryByRole('button', { name: '辅助文件夹（1）' })).toBeNull();
});

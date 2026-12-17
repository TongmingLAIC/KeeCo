import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import AgentImportStudioPage from './AgentImportStudioPage';

afterEach(cleanup);

function Destination() {
  const location = useLocation();
  return <output>{location.pathname + location.search}</output>;
}

it('does not invite file selection or submission for unavailable source imports', () => {
  const { container } = render(
    <MemoryRouter initialEntries={['/tenant/agent/source-studio?tid=tenant-a']}>
      <Routes>
        <Route
          path="/tenant/agent/source-studio"
          element={<AgentImportStudioPage kind="source" />}
        />
        <Route path="/tenant/agent" element={<Destination />} />
        <Route path="/tenant/agent/git-studio" element={<Destination />} />
      </Routes>
    </MemoryRouter>
  );

  expect(screen.getByText('源代码包导入尚未开放')).toBeTruthy();
  expect(container.querySelector('form')).toBeNull();
  expect(container.querySelector('input[type="file"]')).toBeNull();
  expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回智能体管理' }));
  expect(screen.getByText('/tenant/agent?tid=tenant-a')).toBeTruthy();
});

it('provides a direct git import entry from the unavailable source state', () => {
  render(
    <MemoryRouter initialEntries={['/tenant/agent/source-studio?tid=tenant-a']}>
      <Routes>
        <Route
          path="/tenant/agent/source-studio"
          element={<AgentImportStudioPage kind="source" />}
        />
        <Route path="/tenant/agent/git-studio" element={<Destination />} />
        <Route path="/tenant/agent/studio" element={<Destination />} />
      </Routes>
    </MemoryRouter>
  );

  expect(screen.getByRole('button', { name: '从空白配置开始' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Git 仓库导入' }));
  expect(screen.getByText('/tenant/agent/git-studio?tid=tenant-a')).toBeTruthy();
});

it('starts a blank agent draft from the unavailable source state', () => {
  render(
    <MemoryRouter initialEntries={['/tenant/agent/source-studio?tid=tenant-a']}>
      <Routes>
        <Route
          path="/tenant/agent/source-studio"
          element={<AgentImportStudioPage kind="source" />}
        />
        <Route path="/tenant/agent/studio" element={<Destination />} />
      </Routes>
    </MemoryRouter>
  );

  fireEvent.click(screen.getByRole('button', { name: '从空白配置开始' }));
  expect(screen.getByText('/tenant/agent/studio?tid=tenant-a')).toBeTruthy();
});

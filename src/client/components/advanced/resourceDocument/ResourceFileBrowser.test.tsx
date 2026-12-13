import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ResourceFileBrowser } from './ResourceFileBrowser';

afterEach(cleanup);
const files = [
  { path: 'README.md' },
  { path: 'skills/research/references/README.md' },
  { path: 'skills/writing/README.md' }
];

it('returns to the selected document directory and keeps identical filenames distinct', async () => {
  const select = vi.fn();
  render(
    <ResourceFileBrowser
      files={files}
      selectedPath="skills/research/references/README.md"
      onSelect={select}
    >
      正文
    </ResourceFileBrowser>
  );
  const preview = screen.getByRole('region', { name: '预览' });
  expect(within(preview).getByText('正文')).toBeTruthy();
  fireEvent.click(within(preview).getByRole('button', { name: '返回文件列表' }));
  expect(screen.queryByRole('tree')).toBeNull();
  await screen.findByRole('button', { name: 'README.md' });
  const path = within(screen.getByRole('navigation', { name: '文件夹路径' }));
  fireEvent.click(path.getByRole('button', { name: 'skills' }));
  fireEvent.click(await screen.findByRole('button', { name: 'writing' }));
  fireEvent.click(await screen.findByRole('button', { name: 'README.md' }));
  expect(select).toHaveBeenCalledExactlyOnceWith('skills/writing/README.md');
});

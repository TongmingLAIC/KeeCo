import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { LibraryContent } from '../library-content';
import { MemoryLibraryMemories } from './MemoryLibraryMemories';

const data: Extract<LibraryContent, { view: 'memories' }> = {
  view: 'memories',
  results: [
    { id: 'm1', content: '普通事实', kind: 'fact', person: '甲', layer: 'team' },
    { id: 'm2', content: '新的记忆', kind: 'insight', person: '乙', layer: 'shared' }
  ]
};

it('falls back to Chinese labels for an unknown memory kind and layer', () => {
  const { container } = render(
    <MemoryLibraryMemories data={data} query="" offset={0} onPage={() => {}} />
  );
  expect(screen.getAllByText('事实').length).toBeGreaterThan(0);
  expect(screen.getAllByText('团队共享').length).toBeGreaterThan(0);
  expect(screen.getAllByText('其他类型').length).toBeGreaterThan(0);
  expect(screen.getAllByText('其他归属').length).toBeGreaterThan(0);
  expect(container.textContent).not.toContain('insight');
  expect(container.textContent).not.toContain('shared');
});

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GlobalTagView } from '../../shared/api';

const tags: GlobalTagView[] = [
  {
    id: 't1',
    label: '特性标签',
    iconKey: '',
    avatarUrl: '',
    badge: '',
    colorTheme: 'system',
    colorHex: '',
    type: 'feature',
    description: '',
    status: 'active',
    sortOrder: 1,
    usageCount: 0
  },
  {
    id: 't2',
    label: '自定义标签',
    iconKey: '',
    avatarUrl: '',
    badge: '',
    colorTheme: 'system',
    colorHex: '',
    type: 'custom',
    description: '',
    status: 'active',
    sortOrder: 2,
    usageCount: 0
  },
  {
    id: 't3',
    label: '未知标签',
    iconKey: '',
    avatarUrl: '',
    badge: '',
    colorTheme: 'system',
    colorHex: '',
    type: 'mystery_kind',
    description: '',
    status: 'active',
    sortOrder: 3,
    usageCount: 0
  }
];

vi.mock('../../shared/hooks', () => ({
  useGlobalTags: () => ({ data: tags, isFetching: false }),
  useCreateGlobalTag: () => ({ mutateAsync: vi.fn(), isPending: false })
}));

import { GlobalTagSelect } from './GlobalTags';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('GlobalTagSelect', () => {
  it('localizes tag types in the dropdown and falls back for unknown types', async () => {
    render(<GlobalTagSelect type="agent" />);
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(
      await screen.findByText('模型特性', { selector: '.ant-select-item-option-content *' })
    ).toBeTruthy();
    expect(
      screen.getByText('自定义', { selector: '.ant-select-item-option-content *' })
    ).toBeTruthy();
    expect(
      screen.getByText('其他类型', { selector: '.ant-select-item-option-content *' })
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain('feature');
    expect(document.body.textContent).not.toContain('custom');
    expect(document.body.textContent).not.toContain('mystery_kind');
  });
});

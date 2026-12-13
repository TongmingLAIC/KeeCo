import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { HostCapabilityUnavailable } from './HostCapabilityUnavailable';

it('names where an unavailable capability can be used and keeps the way out', () => {
  render(<HostCapabilityUnavailable capability="managedPlugins" actions={<button>返回</button>} />);
  expect(screen.getByRole('heading', { name: '请在桌面端或网页端管理插件' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '返回' })).toBeTruthy();
});

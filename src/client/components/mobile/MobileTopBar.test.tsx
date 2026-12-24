import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MobileActionBar } from './MobileActionBar';
import {
  MobileShellActionBar,
  MobileShellProvider,
  MobileShellTopBar,
  useMobilePageChrome
} from './MobileShell';
import { MobileTopBar } from './MobileTopBar';

it('keeps navigation beside the back action on a pushed level', () => {
  const toggle = vi.fn();
  const back = vi.fn();
  const { rerender } = render(
    <MobileTopBar title="能力" navigation={{ open: false, onToggle: toggle, controls: 'nav' }} />
  );
  const trigger = screen.getByRole('button', { name: '展开导航' });
  expect(trigger.querySelector('svg[width="24"][height="24"][aria-hidden="true"]')).toBeTruthy();
  expect(trigger.textContent).toBe('');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(trigger.getAttribute('aria-controls')).toBe('nav');
  fireEvent.click(trigger);
  expect(toggle).toHaveBeenCalledOnce();

  rerender(
    <MobileTopBar
      title="插件详情"
      back={{ onBack: back, label: '返回目录' }}
      navigation={{ open: false, onToggle: toggle }}
      actions={<button>更多操作</button>}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '展开导航' }));
  expect(toggle).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '返回目录' }));
  expect(back).toHaveBeenCalledOnce();
  expect(screen.getByRole('heading', { level: 1, name: '插件详情' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '更多操作' })).toBeTruthy();
});

function Page({ onBack, primary }: { onBack?: () => void; primary?: boolean }) {
  const { hoisted, chrome } = useMobilePageChrome({
    title: '工作流目录',
    back: onBack && { onBack },
    actions: <button>筛选</button>
  });
  return (
    <main>
      {chrome}
      {!hoisted && <h1>工作流目录</h1>}
      {primary && <MobileActionBar label="页面操作" primary={<button>创建工作流</button>} />}
    </main>
  );
}

it('places what the page declares in the shell bars and restores the defaults afterwards', () => {
  const back = vi.fn();
  const shell = (page: React.ReactNode) => (
    <MobileShellProvider navigation={{ open: false, onToggle: vi.fn() }}>
      <MobileShellTopBar title="KeeCo" actions={<button>返回首页</button>} />
      {page}
      <footer>
        <MobileShellActionBar />
      </footer>
    </MobileShellProvider>
  );
  const { rerender } = render(shell(<Page onBack={back} primary />));
  const bar = within(screen.getByRole('banner'));
  expect(bar.getByRole('heading', { name: '工作流目录' })).toBeTruthy();
  expect(bar.getByRole('button', { name: '筛选' })).toBeTruthy();
  expect(bar.queryByRole('button', { name: '返回首页' })).toBeNull();
  expect(within(screen.getByRole('main')).queryByRole('heading')).toBeNull();
  fireEvent.click(bar.getByRole('button', { name: '返回' }));
  expect(back).toHaveBeenCalledOnce();
  expect(
    within(screen.getByRole('contentinfo')).getByRole('group', { name: '页面操作' })
  ).toBeTruthy();

  rerender(shell(null));
  expect(bar.getByRole('heading', { name: 'KeeCo' })).toBeTruthy();
  expect(bar.getByRole('button', { name: '展开导航' })).toBeTruthy();
  expect(bar.getByRole('button', { name: '返回首页' })).toBeTruthy();
  expect(within(screen.getByRole('contentinfo')).queryByRole('group')).toBeNull();
});

it('keeps the page header and an inline action bar without a mobile shell', () => {
  render(<Page primary />);
  expect(screen.getByRole('heading', { name: '工作流目录' })).toBeTruthy();
  const actions = within(screen.getByRole('group', { name: '页面操作' }));
  expect(actions.getByRole('button', { name: '创建工作流' })).toBeTruthy();
});

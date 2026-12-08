import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { BottomSheet } from './BottomSheet';

function sheet(onClose: () => void) {
  return (
    <BottomSheet open title="筛选" onClose={onClose}>
      <button>仅看已安装</button>
    </BottomSheet>
  );
}

it('is a labelled dialog that closes on Escape and on the backdrop', async () => {
  const close = vi.fn();
  render(sheet(close));
  const dialog = await screen.findByRole('dialog', { name: '筛选' });
  fireEvent.keyDown(screen.getByRole('button', { name: '仅看已安装' }), { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1);
  fireEvent.click(dialog.ownerDocument.querySelector('.ant-drawer-mask')!);
  expect(close).toHaveBeenCalledTimes(2);
});

it('closes on a downward swipe and stays open after a short drag', async () => {
  const close = vi.fn();
  render(sheet(close));
  const content = await screen.findByRole('button', { name: '仅看已安装' });
  const drag = (distance: number) => {
    fireEvent.touchStart(content, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(content, { touches: [{ clientY: 100 + distance }] });
    fireEvent.touchEnd(content, { changedTouches: [{ clientY: 100 + distance }] });
  };
  drag(30);
  expect(close).not.toHaveBeenCalled();
  drag(160);
  expect(close).toHaveBeenCalledOnce();
});

it('names the dialog when its heading is hidden', async () => {
  render(
    <BottomSheet open title="更多操作" titleHidden onClose={vi.fn()}>
      <button>删除</button>
    </BottomSheet>
  );
  expect(await screen.findByRole('dialog', { name: '更多操作' })).toBeTruthy();
});

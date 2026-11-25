import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeWordColorTool } from './OfficeWordColorTools';

afterEach(cleanup);

it('browses colors without applying them and lets the main action reuse the last color', async () => {
  const change = vi.fn();
  render(
    <OfficeWordColorTool kind="text" value="#2972f4" recent={['#FF0000']} onChange={change} />
  );
  fireEvent.click(screen.getByRole('button', { name: '文字颜色 更多选项' }));
  const tones = await screen.findByRole('listbox', { name: '文字颜色分级色' });
  expect(within(tones).getAllByRole('option')).toHaveLength(60);
  const blue = within(tones).getByRole('option', { name: '#2972F4' });
  expect(blue.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(blue, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(within(tones).getByRole('option', { name: '#00A3F5' }));
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(document.activeElement!);
  expect(change).toHaveBeenLastCalledWith('#00A3F5');
  fireEvent.click(screen.getByRole('button', { name: '文字颜色' }));
  expect(change).toHaveBeenLastCalledWith('#FF0000');
});

it('applies a character shading fill and clears it through 无颜色', async () => {
  const change = vi.fn();
  render(
    <OfficeWordColorTool kind="shading" value="#FFFF00" recent={['#FF0000']} onChange={change} />
  );
  // The main button reuses the most recent fill.
  expect(screen.getByRole('button', { name: '底纹颜色' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '底纹颜色' }));
  expect(change).toHaveBeenLastCalledWith('#FF0000');
  fireEvent.click(screen.getByRole('button', { name: '底纹颜色 更多选项' }));
  const colors = await screen.findByRole('listbox', { name: '底纹颜色标准色' });
  fireEvent.click(within(colors).getByRole('option', { name: '#FF0000' }));
  expect(change).toHaveBeenLastCalledWith('#FF0000');
});

it('clears the fill through 无颜色 and stays inert without a handler', async () => {
  const change = vi.fn();
  render(<OfficeWordColorTool kind="shading" value="#FFFF00" onChange={change} />);
  fireEvent.click(screen.getByRole('button', { name: '底纹颜色 更多选项' }));
  fireEvent.click(await screen.findByRole('button', { name: '无颜色' }));
  expect(change).toHaveBeenLastCalledWith('none');

  cleanup();
  render(<OfficeWordColorTool kind="shading" />);

  expect(screen.getByRole('button', { name: '底纹颜色' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '底纹颜色 更多选项' }));
  const colors = await screen.findByRole('listbox', { name: '底纹颜色标准色' });
  expect(within(colors).getByRole('option', { name: '#FF0000' }).hasAttribute('disabled')).toBe(
    true
  );
});

it('opens the existing custom picker from More colors and returns focus without applying a color', async () => {
  const change = vi.fn();
  render(<OfficeWordColorTool kind="text" value="#2972F4" onChange={change} />);
  fireEvent.click(screen.getByRole('button', { name: '文字颜色 更多选项' }));
  const more = await screen.findByRole('button', { name: '文字颜色更多颜色' });
  fireEvent.click(more);
  const custom = await screen.findByRole('region', { name: '文字颜色更多颜色调色板' });
  fireEvent.keyDown(within(custom).getByRole('textbox'), { key: 'Escape' });
  expect(document.activeElement).toBe(more);
  expect(
    screen.getByRole('button', { name: '文字颜色 更多选项' }).getAttribute('aria-expanded')
  ).toBe('true');
  expect(change).not.toHaveBeenCalled();
});

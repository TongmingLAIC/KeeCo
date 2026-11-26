import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppearanceSettings } from './AppearanceSettings';
import { ConfigProvider } from '../basic';

function renderAppearance(overrides: Partial<ComponentProps<typeof AppearanceSettings>> = {}) {
  const onThemePackageChange = vi.fn();
  const onCustomThemeColorChange = vi.fn();
  render(
    <ConfigProvider theme={{ token: { motion: false } }}>
      <AppearanceSettings
        sections={['themePackage']}
        currentLanguage="zh-CN"
        onLanguageChange={vi.fn()}
        themeMode="light"
        resolvedThemeMode="light"
        themePackageId="custom"
        customThemeColor="#7c3aed"
        onThemeModeChange={vi.fn()}
        onThemePackageChange={onThemePackageChange}
        onCustomThemeColorChange={onCustomThemeColorChange}
        fontId="yahei"
        onFontIdChange={vi.fn()}
        fontSize={2}
        onFontSizeChange={vi.fn()}
        {...overrides}
      />
    </ConfigProvider>
  );
  return { onThemePackageChange, onCustomThemeColorChange };
}

describe('AppearanceSettings custom theme color', () => {
  afterEach(cleanup);

  it('offers the theme mode before the interface language', () => {
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <AppearanceSettings
          sections={['language', 'themeMode']}
          currentLanguage="zh-CN"
          onLanguageChange={vi.fn()}
          themeMode="light"
          resolvedThemeMode="light"
          themePackageId="default"
          onThemeModeChange={vi.fn()}
          onThemePackageChange={vi.fn()}
          fontId="yahei"
          onFontIdChange={vi.fn()}
          fontSize={2}
          onFontSizeChange={vi.fn()}
        />
      </ConfigProvider>
    );
    const language = screen.getByRole('combobox', { name: '界面语言' });
    const theme = screen.getByRole('button', { name: '跟随系统' });
    expect(theme.compareDocumentPosition(language) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('applies colors selected from the shared Ant color picker', async () => {
    const { onThemePackageChange, onCustomThemeColorChange } = renderAppearance();

    fireEvent.click(screen.getByRole('button', { name: '打开主题取色器' }));
    const palette = await screen.findByRole('region', { name: '打开主题取色器调色板' });
    fireEvent.change(within(palette).getByRole('textbox'), {
      target: { value: '123456' }
    });

    expect(onCustomThemeColorChange).toHaveBeenCalledWith('#123456');
    expect(onThemePackageChange).toHaveBeenCalledWith('custom');
    fireEvent.keyDown(within(palette).getByRole('textbox'), { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: '打开主题取色器调色板' })).toBeNull()
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '打开主题取色器' }));
  });

  it('shows the custom picker only when custom color is selected', async () => {
    const onThemePackageChange = vi.fn();
    renderAppearance({ themePackageId: 'default', onThemePackageChange });
    expect(screen.queryByLabelText('打开主题取色器')).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '色彩主题' }));
    fireEvent.click(await screen.findByText('自定义颜色'));
    expect(onThemePackageChange).toHaveBeenCalledWith('custom', expect.anything());
  });

  it('applies only complete hex values from the text input', () => {
    const { onThemePackageChange, onCustomThemeColorChange } = renderAppearance();
    const input = screen.getByLabelText('主题颜色 HEX 值');

    fireEvent.change(input, { target: { value: '#12' } });
    expect(onCustomThemeColorChange).not.toHaveBeenCalled();
    expect(onThemePackageChange).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '#12A4EF' } });
    expect(onCustomThemeColorChange).toHaveBeenCalledWith('#12a4ef');
    expect(onThemePackageChange).toHaveBeenCalledWith('custom');
  });

  it('reports failed persistence and clears the warning after a successful retry', () => {
    const save = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    renderAppearance({ onCustomThemeColorChange: save });
    const input = screen.getByLabelText('主题颜色 HEX 值');
    fireEvent.change(input, { target: { value: '#123456' } });
    expect(screen.getByRole('status').textContent).toContain('未能保存');
    fireEvent.change(input, { target: { value: '#123457' } });
    expect(screen.queryByRole('status')).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
  });
});

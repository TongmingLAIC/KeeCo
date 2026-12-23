import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UISurfaceProvider } from '@keeco/shared/pluginUI';
import { registerFilePanel } from '@keeco/shared/test/filePanel';
import { MemoryRouter } from 'react-router-dom';
import { MaterialsMobileHead, MaterialsNavigation } from './MaterialsNavigation';
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([MaterialsMobileHead, MaterialsNavigation])(
  'changes template scenes without carrying a format into another collection',
  (Navigation) => {
    const path = '/files?section=templates';
    const { registry, dispose } = registerFilePanel('templates');
    render(
      <MemoryRouter initialEntries={[path + '&templateScene=report&templateFormat=pptx']}>
        <UISurfaceProvider value={registry}>
          <Navigation area="files" current="templates" />
        </UISurfaceProvider>
      </MemoryRouter>
    );
    const link = (name: string) => screen.getByRole('link', { name });
    expect(link('工作汇报').getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('link', { name: '此电脑' })).toBeNull();
    expect(link('我的模板').getAttribute('href')).toBe(path + '&templateScene=personal');
    fireEvent.click(link('我的模板'));
    expect(link('我的模板').getAttribute('aria-current')).toBe('page');
    expect(link('全部模板').getAttribute('href')).toBe(path);
    fireEvent.click(link('全部模板'));
    expect(link('全部模板').getAttribute('aria-current')).toBe('page');
    act(() => {
      dispose();
    });
    expect(screen.queryByRole('link', { name: '全部模板' })).toBeNull();
    expect(screen.queryByRole('link', { name: '模板' })).toBeNull();
    expect(screen.getByRole('link', { name: /产物$/ }).getAttribute('href')).toBe(
      '/files?section=self'
    );
  }
);

it.each([MaterialsMobileHead, MaterialsNavigation])(
  'limits native knowledge navigation to connected sources and keeps the query',
  (Navigation) => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    render(
      <MemoryRouter initialEntries={['/knowledge?sources=files&q=roadmap']}>
        <Navigation area="knowledge" current="knowledge" />
      </MemoryRouter>
    );
    expect(screen.getByRole('link', { name: '本机文件' }).getAttribute('aria-current')).toBe(
      'page'
    );
    expect(screen.getByRole('link', { name: '项目' }).getAttribute('href')).toBe(
      '/knowledge?sources=projects&q=roadmap'
    );
    expect(screen.queryByRole('link', { name: '记忆' })).toBeNull();
  }
);

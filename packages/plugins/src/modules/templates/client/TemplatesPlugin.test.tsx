import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PluginSurface, SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { createApplicationUI } from '../../../../../../src/client/app/plugins/runtime';
import templatesProjection from '../web-ui';
import { useTemplatesProjectTab } from './projectTab';

vi.mock('./TemplatesSection', () => ({
  TemplatesSection: ({ project }: { project?: { id: string; active: boolean } }) => (
    <div>{project ? project.id + (project.active ? ' 可编辑' : ' 只读') : '已加载模板库'}</div>
  )
}));

afterEach(() => cleanup());

const office = { pluginKey: 'keeco.office', version: '0.1.0', active: true, generation: 'office' };
const templates = {
  pluginKey: templatesProjection.key,
  version: templatesProjection.version,
  active: true,
  generation: 'templates'
};

it('retires the file panel, project section and catalog preview independently of Office', async () => {
  const runtime = createApplicationUI({ bindings: [office] });
  try {
    await runtime.ready;
    const panel = () =>
      runtime.registry.core
        .snapshot()
        .find((entry) => entry.name === 'files.section' && entry.key === 'templates');
    expect(panel()).toBeUndefined();
    expect(runtime.registry.snapshot()).toHaveLength(0);
    await runtime.reconcile({ bindings: [office, templates] });
    const surfaces = runtime.registry.snapshot();
    expect(surfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginKey: templates.pluginKey,
          id: 'templates',
          slot: 'market.section',
          title: '模板'
        }),
        expect.objectContaining({
          pluginKey: templates.pluginKey,
          id: 'template-library-preview',
          slot: 'plugin.detail'
        })
      ])
    );
    expect(panel()).toBeDefined();
    await runtime.reconcile({ bindings: [office, { ...templates, active: false }] });
    expect(panel()).toBeUndefined();
    expect(surfaces.every((surface) => surface.signal.aborted)).toBe(true);
    expect(runtime.registry.snapshot()).toHaveLength(0);
    const slots = runtime.registry.core.snapshot().map((entry) => entry.name);
    expect(slots).toContain('resource.viewer');
    expect(slots).toContain('session.extensions');
  } finally {
    await runtime.dispose();
  }
});

it('scopes the project tab to a live plugin and preserves an archived project’s read-only status', async () => {
  const runtime = createApplicationUI({ bindings: [office, templates] });
  await runtime.ready;
  function Project() {
    const project = { id: 'archive', active: false };
    const tab = useTemplatesProjectTab({ projectId: project.id });
    return typeof tab?.content === 'function' ? tab.content(project) : null;
  }
  const view = render(
    <MemoryRouter>
      <UISurfaceProvider value={runtime.registry}>
        <Project />
      </UISurfaceProvider>
    </MemoryRouter>
  );
  try {
    expect(await screen.findByText('archive 只读')).toBeTruthy();
    await act(() => runtime.reconcile({ bindings: [office] }));
    expect(screen.queryByText('项目模板库')).toBeNull();
    expect(screen.queryByText('archive 只读')).toBeNull();
  } finally {
    view.unmount();
    await runtime.dispose();
  }
});

it('switches between the Office enablement link and file library as Office changes', async () => {
  const runtime = createApplicationUI({ bindings: [templates] });
  await runtime.ready;
  const view = render(
    <MemoryRouter>
      <UISurfaceProvider value={runtime.registry}>
        <SlotOutlet
          name="files.section"
          entryKey="templates"
          bundledPluginKey={templates.pluginKey}
          owner={{ scopeKey: 'files:templates' }}
        />
      </UISurfaceProvider>
    </MemoryRouter>
  );
  try {
    const link = await screen.findByRole('link', { name: '插件管理' });
    expect(link.getAttribute('href')).toBe('/market/plugins?plugin=%40keeco%2Fplugins%2Fdocuments');
    await act(() => runtime.reconcile({ bindings: [office, templates] }));
    expect(await screen.findByText('已加载模板库')).toBeTruthy();
    await act(() => runtime.reconcile({ bindings: [templates] }));
    expect(await screen.findByRole('link', { name: '插件管理' })).toBeTruthy();
    expect(screen.queryByText('已加载模板库')).toBeNull();
  } finally {
    view.unmount();
    await runtime.dispose();
  }
});

it('shows the existing unavailable message when the templates section is not registered', async () => {
  const runtime = createApplicationUI();
  render(
    <MemoryRouter>
      <UISurfaceProvider value={runtime.registry}>
        <PluginSurface slot="market.section" id="templates" />
      </UISurfaceProvider>
    </MemoryRouter>
  );
  expect(screen.getByRole('status').textContent).toContain('插件已停用或暂不可用');
  await runtime.dispose();
});

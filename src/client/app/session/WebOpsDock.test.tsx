import { Context } from '@keeco/cordis';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebOpsDock from './WebOpsDock';
import { PluginSurface } from '../../components/advanced/PluginSurface';
import { i18n } from '../../shared/i18n';
import { UISurfaceProvider, UISurfaceRegistry } from '../../shared/pluginUI/index';

const apiGet = vi.hoisted(() => vi.fn());
const owner = {
  kind: 'local-owner' as const,
  ownerId: 'owner',
  id: 'local-user',
  name: '',
  email: '',
  roles: []
};
vi.mock('../../shared/api/client', async (original) => ({
  ...(await original<object>()),
  apiGet
}));
vi.mock('../../shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: owner })
}));

beforeEach(() => {
  apiGet
    .mockReset()
    .mockImplementation(async (path: string) =>
      path === '/api/v1/session-plugins' ? { items: [] } : { packages: [], offers: [] }
    );
});
afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('zh-CN');
  vi.restoreAllMocks();
});

function appweavePackage() {
  return {
    packageId: 'pkg-appweave',
    packageKey: '@keeco/plugins/appweave',
    builtin: 'appweave',
    digest: 'sha256:appweave',
    originalVersion: '1.0.0',
    name: '灵玑织语',
    summary: '织语',
    components: [],
    publicActions: [
      {
        id: 'appweave.capture',
        title: '录制网站证据',
        description: '在已授权的网站标签页里录制操作和网络请求。',
        translations: {
          'zh-CN': {
            title: '录制网站证据',
            description: '在已授权的网站标签页里录制操作和网络请求。'
          }
        }
      }
    ]
  };
}

function kleinPackage() {
  return {
    packageId: 'pkg-klein',
    packageKey: '@keeco/plugins/klein',
    builtin: 'klein',
    digest: 'sha256:klein',
    originalVersion: '2.0.0',
    name: '灵玑拓镜',
    summary: '拓镜',
    components: [],
    publicActions: [
      {
        id: 'klein.draft',
        title: '起草任务图',
        description: '从业务步骤开始一份新的工作流草稿。',
        translations: {
          'zh-CN': { title: '起草任务图', description: '从业务步骤开始一份新的工作流草稿。' }
        }
      }
    ]
  };
}

function install(packageKey: string, digest: string) {
  return {
    installation: { id: 'i-' + packageKey, observedState: 'active' },
    revision: { packageKey, digest }
  };
}

function sessionItem(packageKey: string, overrides: Record<string, unknown> = {}) {
  return {
    id: 'item-' + packageKey,
    packageKey,
    selectable: true,
    availability: 'ready',
    configurationRequired: false,
    configurationStatus: 'not_required',
    selection: {
      installationId: 'i-' + packageKey,
      controlVersion: 3,
      operations: [packageKey === '@keeco/plugins/appweave' ? 'appweave.capture' : 'klein.draft']
    },
    operations: [],
    abilities: [],
    surfaces: [],
    ...overrides
  };
}

function seed({
  packages = [],
  installations = [],
  items = []
}: {
  packages?: unknown[];
  installations?: unknown[];
  items?: unknown[];
} = {}) {
  apiGet.mockImplementation(async (path: string) => {
    if (path === '/api/v1/standard-plugins/installations') return installations;
    if (path === '/api/v1/session-plugins') return { items };
    return { packages, offers: [] };
  });
}

function renderDock(props: Parameters<typeof WebOpsDock>[0] = {}, registry?: UISurfaceRegistry) {
  const tree = (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {registry ? (
        <UISurfaceProvider value={registry}>
          <PluginSurface
            slot="session.composer.dock"
            composerPrefill={props.composerPrefill}
            composerToolOpen={props.composerToolOpen}
          />
        </UISurfaceProvider>
      ) : (
        <WebOpsDock {...props} />
      )}
    </QueryClientProvider>
  );
  return render(tree);
}

it('prefills the capture instruction and carries the session selection when 织语 is ready', async () => {
  seed({
    packages: [appweavePackage()],
    installations: [install('@keeco/plugins/appweave', 'sha256:appweave')],
    items: [sessionItem('@keeco/plugins/appweave')]
  });
  const prefill = vi.fn();
  renderDock({ composerPrefill: prefill });
  const capture = await screen.findByRole('button', { name: '织语录制' });
  fireEvent.click(capture);
  expect(prefill).toHaveBeenCalledTimes(1);
  expect(prefill).toHaveBeenCalledWith(
    '/appweave.capture 请用织语在当前网站标签页录制我要执行的操作，并采集页面与接口证据。',
    {
      selection: {
        installationId: 'i-@keeco/plugins/appweave',
        controlVersion: 3,
        operations: ['appweave.capture']
      },
      operations: ['appweave.capture']
    }
  );
  expect(screen.queryByRole('button', { name: '拓镜起草' })).toBeNull();
});

it('hides a ready product button when its session row publishes no selection', async () => {
  seed({
    packages: [appweavePackage()],
    installations: [install('@keeco/plugins/appweave', 'sha256:appweave')],
    items: [sessionItem('@keeco/plugins/appweave', { selection: undefined })]
  });
  renderDock({ composerPrefill: vi.fn() });
  await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Web 操作' })).toBeNull());
});

it('prefills the draft instruction when 拓镜 is installed and authorized', async () => {
  seed({
    packages: [kleinPackage()],
    installations: [install('@keeco/plugins/klein', 'sha256:klein')],
    items: [sessionItem('@keeco/plugins/klein')]
  });
  renderDock({ composerPrefill: vi.fn() });
  expect(await screen.findByRole('button', { name: '拓镜起草' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '织语录制' })).toBeNull();
});

it('hides a product button while the product is installed but not authorized', async () => {
  seed({
    packages: [kleinPackage()],
    installations: [install('@keeco/plugins/klein', 'sha256:klein')],
    items: [
      sessionItem('@keeco/plugins/klein', {
        configurationRequired: true,
        configurationStatus: 'unconfigured'
      })
    ]
  });
  renderDock({ composerPrefill: vi.fn() });
  await waitFor(() =>
    expect(apiGet).toHaveBeenCalledWith('/api/v1/session-plugins', expect.anything())
  );
  await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Web 操作' })).toBeNull());
});

it('renders nothing when neither Web operations product is installed', async () => {
  seed();
  renderDock({ composerPrefill: vi.fn() });
  await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Web 操作' })).toBeNull());
});

it('keeps the immediate browser entry independent of plugin state', async () => {
  seed();
  const openTool = vi.fn();
  renderDock({ composerPrefill: vi.fn(), composerToolOpen: openTool });
  const run = await screen.findByRole('button', { name: '即时浏览器' });
  fireEvent.click(run);
  expect(openTool).toHaveBeenCalledWith('browser');
  expect(screen.queryByRole('button', { name: '织语录制' })).toBeNull();
});

it('registers through the host surface registry and renders from the slot', async () => {
  seed({
    packages: [appweavePackage()],
    installations: [install('@keeco/plugins/appweave', 'sha256:appweave')],
    items: [sessionItem('@keeco/plugins/appweave')]
  });
  const ctx = new Context();
  const registry = new UISurfaceRegistry(ctx);
  await ctx.plugin({
    name: 'keeco-webops-host-ui-test',
    inject: ['uiSurfaces'],
    apply(register) {
      register.uiSurfaces.register(register, {
        pluginKey: 'keeco.webops',
        version: '0.1.0',
        contractVersion: 1,
        id: 'keeco.webops.dock',
        slot: 'session.composer.dock',
        load: async () => WebOpsDock
      });
    }
  });
  const prefill = vi.fn();
  renderDock({ composerPrefill: prefill }, registry);
  const capture = await screen.findByRole('button', { name: '织语录制' });
  fireEvent.click(capture);
  expect(prefill).toHaveBeenCalledWith(
    '/appweave.capture 请用织语在当前网站标签页录制我要执行的操作，并采集页面与接口证据。',
    {
      selection: {
        installationId: 'i-@keeco/plugins/appweave',
        controlVersion: 3,
        operations: ['appweave.capture']
      },
      operations: ['appweave.capture']
    }
  );
});

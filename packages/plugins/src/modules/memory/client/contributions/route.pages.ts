import type { Contribution } from '@keeco/shared/pluginUI/discovery';
import type { PluginPageRoute } from '@keeco/shared/pluginUI/routes';

export default {
  value: [
    {
      path: '/memory/personal',
      resources: true,
      load: async () => ({ default: (await import('../marketRoute')).MemoryWorkspaceSurface })
    },
    { path: '/memory', redirect: '/memory/personal' },
    ...['team', 'agent', 'global'].map((section) => ({
      path: '/memory/' + section,
      redirect: '/memory/personal?section=' + section
    })),
    {
      path: ['/profile/memory', '/profile/experiences', '/profile/materials'],
      mount: 'standalone',
      redirect: '/memory/personal'
    }
  ]
} satisfies Contribution<PluginPageRoute[]>;

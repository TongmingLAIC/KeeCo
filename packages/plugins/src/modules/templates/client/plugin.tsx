import type { Plugin } from '@keeco/cordis';
import templatesProjection from '../web-ui';

export function createTemplatesUIPlugin(officeAvailable: boolean): Plugin.Object {
  const binding = {
    pluginKey: templatesProjection.key,
    version: templatesProjection.version,
    contractVersion: 1
  } as const;
  const loadUnavailable = async () => (await import('./OfficeUnavailable')).OfficeUnavailable;
  return {
    name: 'keeco-templates-ui',
    inject: ['slots', 'uiSurfaces'],
    apply(ctx) {
      ctx.slots.register({ name: 'files.section', key: 'templates' }, async () => {
        if (!officeAvailable) return loadUnavailable();
        const { TemplatesSection } = await import('./TemplatesSection');
        return () => <TemplatesSection />;
      });
      ctx.uiSurfaces.register(ctx, {
        ...binding,
        id: 'templates',
        slot: 'market.section',
        title: '模板',
        order: 60,
        load: async () => {
          if (!officeAvailable) return loadUnavailable();
          const { TemplatesSection } = await import('./TemplatesSection');
          return (props) => <TemplatesSection project={props.project} />;
        }
      });
      ctx.uiSurfaces.register(ctx, {
        ...binding,
        id: 'template-library-preview',
        slot: 'plugin.detail',
        load: async () => {
          if (!officeAvailable) return loadUnavailable();
          return (await import('./TemplatesSection')).TemplateLibraryPreview;
        }
      });
    }
  };
}

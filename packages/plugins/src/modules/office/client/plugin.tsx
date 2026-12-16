import type { Plugin } from '@keeco/cordis';

export const OFFICE_UI_VERSIONS = ['0.1.0'] as const;

/** Trusted store section. The host only loads this module while Office is active. */
export function createOfficeUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-office-ui',
    inject: ['uiSurfaces', 'slots'],
    apply(ctx) {
      ctx.slots.register(
        { name: 'application.runtime', id: 'keeco.office-comparisons' },
        async () => (await import('./comparisonFeed')).OfficeComparisonFeed
      );
      ctx.slots.register(
        { name: 'session.extensions', id: 'keeco.office-use' },
        async () => (await import('./OfficeUse')).OfficeUse
      );
      for (const key of ['pdf', 'word', 'sheet', 'slides']) {
        ctx.slots.register(
          {
            name: 'resource.viewer',
            key,
            matches: ({ description }) =>
              Boolean(description.documentId && description.documentVersion)
          },
          async () => (await import('./OfficeSnapshotPreview')).OfficeSnapshotPreview
        );
      }
      ctx.uiSurfaces.register(ctx, {
        pluginKey: 'keeco.office',
        version: '0.1.0',
        contractVersion: 1,
        id: 'office-template-preview',
        slot: 'plugin.detail',
        load: async () => (await import('./TemplatesSection')).OfficeTemplateLibraryPreview
      });
      ctx.uiSurfaces.register(ctx, {
        pluginKey: 'keeco.office',
        version: '0.1.0',
        contractVersion: 1,
        id: 'templates',
        slot: 'market.section',
        title: '模板',
        order: 60,
        load: async () => {
          const { TemplatesSection } = await import('./TemplatesSection');
          return (props) => <TemplatesSection project={props.project} />;
        }
      });
    }
  };
}

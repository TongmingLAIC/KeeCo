import type { Plugin } from '@keeco/cordis';
import type { SurfaceProps } from '@keeco/shared/pluginUI/index';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { AutomationUIHostContext, type AutomationUIHost } from './host';
export { automationSections, automationSectionHref, type AutomationSection } from './sections';
export function createAutomationUIPlugin(host: AutomationUIHost): Plugin.Object {
  return {
    name: 'keeco-automation-ui',
    inject: ['uiSurfaces', 'slots'],
    apply(ctx) {
      const common = {
        pluginKey: 'keeco.automation',
        version: '0.1.0',
        contractVersion: 1 as const
      };
      ctx.slots.register(
        {
          name: 'home.panel',
          id: 'keeco.automation.tasks',
          presentation: { title: () => interfaceCopy('自动化任务概览') }
        },
        async () => (await import('./HomeAutomationPanel')).HomeAutomationPanel
      );
      ctx.uiSurfaces.register(ctx, {
        ...common,
        id: 'automation.directory',
        slot: 'resource.page',
        load: async () => {
          const { default: Page } = await import('./AutomationPage');
          return () => (
            <AutomationUIHostContext.Provider value={host}>
              <Page />
            </AutomationUIHostContext.Provider>
          );
        }
      });
      ctx.uiSurfaces.register(ctx, {
        ...common,
        id: 'automation.preview',
        slot: 'resource.preview',
        load: async () => {
          const { CompactAutomationPanel } = await import('./CompactAutomationPanel');
          return ({ onLocationChange }: SurfaceProps) =>
            onLocationChange ? (
              <AutomationUIHostContext.Provider value={host}>
                <CompactAutomationPanel onLocationChange={onLocationChange} />
              </AutomationUIHostContext.Provider>
            ) : null;
        }
      });
    }
  };
}

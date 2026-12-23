import type { useWorkspaceTabs } from '../workspace/useWorkspaceTabs';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
export const usePluginWebsite =
  optionalContribution<
    (
      tabs: ReturnType<typeof useWorkspaceTabs>,
      sessionId?: string
    ) => (url: string, reveal: boolean) => Promise<string>
  >(
    'session.website',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/session.website.ts',
      { eager: true, import: 'default' }
    )
  ) ?? (() => undefined);

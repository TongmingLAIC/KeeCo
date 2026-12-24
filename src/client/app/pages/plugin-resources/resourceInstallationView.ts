import type {
  ResourceInstallationProvider,
  ResourceInstallationView
} from '@keeco/shared/pluginUI/resourceInstallation';
import { discoverContributions } from '@keeco/shared/pluginUI/discovery';

// Installation, configuration and removal are available before or after activation.
const providers = discoverContributions<ResourceInstallationProvider>(
  'resource.installation',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/resource.installation.ts',
    { eager: true, import: 'default' }
  )
);

export function resourceInstallationView(
  context: Parameters<ResourceInstallationProvider>[0]
): ResourceInstallationView {
  for (const provide of providers) {
    const view = provide(context);
    if (view) return view;
  }
  return {};
}

import type {
  AutomationPluginOptions,
  AutomationCreationPort,
  automationCreatorNativeTools,
  createSessionAutomationTools
} from '@keeco/automation';
import type { registerAutomationRoutes } from '@keeco/automation/server';
import type { Plugin } from '@keeco/cordis';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import type { PluginRegistration } from '../mount.js';

export interface AutomationProvider {
  registration(
    options: AutomationPluginOptions,
    controls?: RuntimePluginControls
  ): PluginRegistration;
  creator(port: () => AutomationCreationPort | null): { name: string; plugin: Plugin.Object };
  creatorTools: typeof automationCreatorNativeTools;
  sessionTools: typeof createSessionAutomationTools;
  routes: typeof registerAutomationRoutes;
}

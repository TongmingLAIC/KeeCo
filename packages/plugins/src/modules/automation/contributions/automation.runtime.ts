import {
  automationCreatorNativeTools,
  automationProjection,
  createAutomationCreatorPlugin,
  createAutomationPlugin,
  createSessionAutomationTools
} from '@keeco/automation';
import { registerAutomationRoutes } from '@keeco/automation/server';
import type { AutomationProvider } from '../../../composition/slots/automation.runtime.js';

const provider: AutomationProvider = {
  registration(options, controls) {
    const plugin = createAutomationPlugin(options);
    return {
      name: '@keeco/plugins/automation',
      plugin: controls?.wrap(automationProjection.key, plugin) ?? plugin,
      projection: automationProjection
    };
  },
  creator(port) {
    return { name: '@keeco/automation/creator', plugin: createAutomationCreatorPlugin({ port }) };
  },
  creatorTools: automationCreatorNativeTools,
  sessionTools: createSessionAutomationTools,
  routes: registerAutomationRoutes
};

export default { order: 0, value: provider };

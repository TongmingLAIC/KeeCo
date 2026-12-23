import type { RuntimePluginControls } from '../control.js';
import type { PluginRegistration } from '../mount.js';
export interface DecisionProvider {
  packageKey: string;
  key: string;
  registration(
    harness: { setSystemOneEnabled(enabled: boolean): Promise<void> },
    controls: RuntimePluginControls | null
  ): PluginRegistration;
}

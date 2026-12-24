import type { ApplicationStartup } from '@keeco/shared/pluginUI/applicationStartup';
import { NativeBrowserPool } from '../session/NativeBrowserPool';

export default { order: 30, value: { View: NativeBrowserPool } satisfies ApplicationStartup };

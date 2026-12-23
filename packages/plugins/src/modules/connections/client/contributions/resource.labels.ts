import type { ResourceLabels } from '@keeco/shared/pluginUI/resourceInstallation';
import { connectionPermissionLabel } from '../catalogProviders';

export default { value: { permission: connectionPermissionLabel } satisfies ResourceLabels };

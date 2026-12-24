import type { ReadCollaborationPreference } from '@keeco/shared/pluginUI/memoryPreferences';
import { parseCollaborationPreference as value } from '../../collaboration';
export default { value: value satisfies ReadCollaborationPreference };

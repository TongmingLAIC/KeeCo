import { useWhiteboardHome } from '../sessionHome';
import type { SessionHomeBinding } from '@keeco/shared/pluginUI/sessionWorkspace';
export default { value: useWhiteboardHome satisfies () => SessionHomeBinding };

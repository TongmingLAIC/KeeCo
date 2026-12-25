import bridges, {
  type CollaborationBridge
} from '@keeco/plugins/composition/bindings/collaboration.bridge';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { PluginUnavailableError } from './plugin-errors.js';
export const collaborationBridge = () =>
  optionalProvider<CollaborationBridge>(bridges, 'collaboration.bridge');
export function requireCollaboration() {
  const bridge = collaborationBridge();
  if (!bridge) throw new PluginUnavailableError('飞书');
  return bridge;
}

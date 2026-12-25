import type { SessionPanelHost, SessionPanelBinding } from '@keeco/shared/pluginUI/sessionPanels';
import { useSessionAuthoring } from '../session/useSessionAuthoring';
export default {
  value: useSessionAuthoring satisfies (host: SessionPanelHost) => SessionPanelBinding
};

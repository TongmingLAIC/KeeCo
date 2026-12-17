import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { capabilitySections } from './capabilitySections';

export function useMobileCapabilitySections() {
  const { user } = useAuth();
  const native = hostCapability('mobileRuntime');
  return capabilitySections.filter(({ key }) => {
    if (key === 'agents') return !user?.unavailableFeatures?.includes('agentCatalog');
    if (key === 'workflows')
      return !native && !user?.unavailableFeatures?.includes('workflowCatalog');
    if (key === 'creator') return !native;
    return true;
  });
}

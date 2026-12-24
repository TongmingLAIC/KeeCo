import { createContext, useContext, type ComponentType } from 'react';
import type { ResourceFrameProps, RuntimeHost } from '@keeco/shared/pluginUI/runtime';
import type { AutomationSection } from './sections';

export interface AutomationUIHost extends Pick<RuntimeHost, 'QueryMessage' | 'MessageText'> {
  Frame: ComponentType<ResourceFrameProps<AutomationSection>>;
}
export const AutomationUIHostContext = createContext<AutomationUIHost | null>(null);
export function useAutomationUIHost() {
  const value = useContext(AutomationUIHostContext);
  if (!value) throw new Error('Automation UI host unavailable');
  return value;
}

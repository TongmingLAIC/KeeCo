import type { ToolDecisionPolicy } from '@keeco/harness/runtime/tools';
import type { PluginRegistration } from '../mount.js';

export interface PlatformService {
  stage: 'foundation' | 'ready';
  role?: 'approval';
  policy?: ToolDecisionPolicy;
  patch?: string;
  registration(local: boolean): PluginRegistration;
}

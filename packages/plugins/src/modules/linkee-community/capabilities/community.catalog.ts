import type { PluginRegistration } from '../../../composition/mount.js';
import { createLinkeeCommunityPlugin, communityPackage } from '@keeco/plugins/linkee-community';
export {
  CommunityError,
  CommunityIdentityUntrusted,
  LinkeeCommunity,
  capabilitySubmission,
  communitySkillSource,
  createLinkeeCommunityPlugin,
  defaultCommunity,
  directoryQuery,
  facetsQuery
} from '@keeco/plugins/linkee-community';
export type { CommunityOptions } from '@keeco/plugins/linkee-community';

export function communityRegistration(
  ...args: Parameters<typeof createLinkeeCommunityPlugin>
): PluginRegistration {
  return { name: communityPackage, plugin: createLinkeeCommunityPlugin(...args) };
}
export { communityPackage };

import type { CommunityProvider } from '../../../composition/slots/community.provider.js';
import {
  communityRegistration,
  communityPackage,
  defaultCommunity
} from '../capabilities/community.catalog.js';
const value: CommunityProvider = {
  packageKey: communityPackage,
  register: (options, vault) => communityRegistration(options ?? defaultCommunity, vault)
};
export default { order: 0, value };

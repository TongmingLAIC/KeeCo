import type { TrustedRelease } from '../../../composition/slots/trusted.release.js';
import {
  OFFICE_PACKAGE_NAMESPACE,
  OFFICE_PACKAGE_KEY,
  OFFICE_PACKAGE_VERSION,
  OFFICE_PACKAGE_DIGEST
} from '../package-identity.js';
const value: TrustedRelease = {
  sourceNamespace: OFFICE_PACKAGE_NAMESPACE,
  packageKey: OFFICE_PACKAGE_KEY,
  version: OFFICE_PACKAGE_VERSION,
  digest: OFFICE_PACKAGE_DIGEST,
  activate(root) {
    if (!root.office || root.office.released)
      throw new Error('Cordis Office service is unavailable');
    // The shared service is owned by the bootstrap scope, not by an installation.
    return { release: async () => {} };
  }
};
export default { order: 0, value };

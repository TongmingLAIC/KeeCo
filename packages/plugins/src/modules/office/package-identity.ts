import { createHash } from 'node:crypto';
import { OPERATIONS } from '@keeco/office';

export const OFFICE_PACKAGE_NAMESPACE = 'first-party';
export const OFFICE_PACKAGE_KEY = 'keeco-office';
export const OFFICE_PACKAGE_VERSION = '1.1.0';
export const OFFICE_COMPONENT_KEY = 'office';
export const OFFICE_PACKAGE_DIGEST = `sha256:${createHash('sha256')
  .update(
    JSON.stringify({
      key: OFFICE_PACKAGE_KEY,
      version: OFFICE_PACKAGE_VERSION,
      operations: OPERATIONS
    })
  )
  .digest('hex')}`;

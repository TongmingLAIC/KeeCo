import entries from '../composition/bindings/external.integration.js';
import type { ExternalIntegration } from '../composition/slots/external.integration.js';
import { optionalProvider } from './provider.js';
export type * from '../composition/slots/external.integration.js';
export const externalIntegration = optionalProvider<ExternalIntegration>(
  entries,
  'external.integration'
);

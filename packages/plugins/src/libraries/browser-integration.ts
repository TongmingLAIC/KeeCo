import entries from '../composition/bindings/browser.integration.js';
import type { BrowserIntegration } from '../composition/slots/browser.integration.js';
import { optionalProvider } from './provider.js';
export type * from '../composition/slots/browser.integration.js';
export const browserIntegration = optionalProvider<BrowserIntegration>(
  entries,
  'browser.integration'
);

import entries from '../composition/bindings/computer.integration.js';
import type { ComputerIntegration } from '../composition/slots/computer.integration.js';
import { optionalProvider } from './provider.js';
export type * from '../composition/slots/computer.integration.js';
export const computerIntegration = optionalProvider<ComputerIntegration>(
  entries,
  'computer.integration'
);

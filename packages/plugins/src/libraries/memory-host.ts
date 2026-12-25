import entries from '../composition/bindings/memory.host.js';
import type { MemoryHost } from '../composition/slots/memory.host.js';
import { optionalProvider } from './provider.js';
export type * from '../composition/slots/memory.host.js';
export const memoryHost = optionalProvider<MemoryHost>(entries, 'memory.host');

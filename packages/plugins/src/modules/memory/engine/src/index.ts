/** The five-scope CoreMemory engine and its neutral material contract. */
export * from './core-memory.js';
export * from './materials.js';
export * from './commands.js';
export { localCoreMemory } from './core-memory-local.js';
export { CallGate } from './admission.js';
export { PortableCallGate } from './admission-portable.js';

export {
  memoryHandoffSnapshot,
  memoryScopeKey,
  type MemoryAuthorityHandoffPort
} from './handoff.js';

export * from './linkeemem/core.js';

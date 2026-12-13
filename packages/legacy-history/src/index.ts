/** Read-only compatibility for existing matter records. No product writer or execution authority. */
export * from './types.js';
export type { MatterFact } from './facts.js';
export { MatterHistoryStore } from './sql-store.js';
export { MatterHistoryReader } from './service.js';

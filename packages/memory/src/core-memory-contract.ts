import type { MemoryScopeView } from '@keeco/contracts';

export class CoreMemoryError extends Error {
  constructor(
    readonly code:
      'memory_denied' | 'memory_conflict' | 'memory_invalid' | 'memory_deleted' | 'memory_duplicate'
  ) {
    super(code);
  }
}
export interface MemoryScopeAccess extends MemoryScopeView {
  accountId?: string;
  ownerId?: string;
  tenantId?: string;
}

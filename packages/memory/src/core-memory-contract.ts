import type { MemoryScopeView, memoryErrorCodes } from '@keeco/contracts';

export class CoreMemoryError extends Error {
  constructor(readonly code: (typeof memoryErrorCodes)[number]) {
    super(code);
  }
}
export interface MemoryScopeAccess extends MemoryScopeView {
  accountId?: string;
  ownerId?: string;
  tenantId?: string;
}

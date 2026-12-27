import type { SystemRecordDomain } from '@keeco/contracts/system-records';
import bindings from './bindings/host.system-record.js';

export const systemRecordPackageDomains: ReadonlyMap<string, SystemRecordDomain> = new Map(
  bindings.map(({ packageKey, domain }) => [packageKey, domain])
);

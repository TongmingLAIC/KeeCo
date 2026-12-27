import type { SystemRecordDomain } from '@keeco/contracts/system-records';

export interface HostSystemRecord {
  packageKey: string;
  domain: SystemRecordDomain;
}

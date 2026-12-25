import type { StorageEngine } from '@keeco/storage';
export type WebSkills<Service, Access> = (
  engine: StorageEngine,
  artifacts: Access | undefined
) => Service;

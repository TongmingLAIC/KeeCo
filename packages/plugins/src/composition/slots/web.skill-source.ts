import type { AppConfig } from '@keeco/config';
export interface WebSkillSource {
  key: string;
  linkedPublisher?: true;
  origin: string;
  publishOrigin?: string;
  timeoutMs?: number;
  searchRows?: number;
  searchCacheMs?: number;
  detailCacheMs?: number;
  maxPackageBytes?: number;
}

export type WebSkillSourceProvider = (
  config: Pick<AppConfig, 'pluginCommunity' | 'skillHub'>
) => readonly WebSkillSource[];

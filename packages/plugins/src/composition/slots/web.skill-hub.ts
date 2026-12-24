import type { ArtifactService } from '@keeco/artifacts';
import type { StorageEngine } from '@keeco/storage';
import type { WebSkillSource } from './web.skill-source.js';

export type SkillHubTarget = { operatingSystem: 'darwin' | 'win32' | 'linux'; clientType: 'web' };
export type SkillFetchFailure =
  | 'hub_redirect_refused'
  | 'hub_not_found'
  | 'hub_rate_limited'
  | 'hub_forbidden'
  | 'hub_http_error'
  | 'hub_package_too_large'
  | 'hub_unreachable'
  | 'hub_timeout';
export interface WebSkillHub<Skills, Publications, Client, Acquisitions, Store> {
  publications(skills: Skills, engine: StorageEngine): Publications;
  error(
    code: SkillFetchFailure | 'hub_credential_unavailable' | 'hub_source_not_configured',
    message: string,
    cause?: unknown
  ): Error;
  open(options: {
    skills: Skills;
    publications: Publications;
    artifacts: ArtifactService;
    engine: StorageEngine;
    isolatedEngine: StorageEngine;
    target: SkillHubTarget;
    sources: WebSkillSource[];
  }): {
    contributions: Store;
    tenant(input: {
      credentials: { resolveApiKey(key: string): Promise<string | null> };
      readPublic?: (url: URL, limit: number) => Promise<Uint8Array>;
    }): { client: Client; acquisitions: Acquisitions };
  };
}

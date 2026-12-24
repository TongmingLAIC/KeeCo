import type { RepositoryHostingOptions, RepositoryPushHost } from '@keeco/repository-hosting';
export type RepositoryCloneStart = Parameters<NonNullable<RepositoryHostingOptions['clone']>>[0];
export interface LocalRepositoryClones extends Required<
  NonNullable<RepositoryHostingOptions['cloneJobs']>
> {
  initialize(): Promise<void>;
  start: NonNullable<RepositoryHostingOptions['clone']>;
}
declare module '@keeco/cordis' {
  interface Context {
    localRepositoryClones: LocalRepositoryClones;
    localRepositoryPushes: Required<RepositoryPushHost>;
  }
}

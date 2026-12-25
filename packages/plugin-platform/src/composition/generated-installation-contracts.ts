import type { StandardActor, StandardPackageSupply, StandardRevision } from '../standard-types.js';

export interface GeneratedBundleInput {
  actor: StandardActor;
  supply: StandardPackageSupply;
  origin: string | null;
  producer: string;
  receipt: string;
  assertCurrent(): Promise<void>;
  validateExisting?(revisions: readonly StandardRevision[]): void;
}
export type GeneratedBundleInstaller = (input: GeneratedBundleInput) => Promise<
  | {
      packageId: string;
      packageKey: string;
      installationId: string;
      artifactDigest: string;
      state: string;
    }
  | {
      status: 'version_conflict';
      packageKey: string;
      version: string;
      nextVersion: string | null;
      message: string;
    }
>;

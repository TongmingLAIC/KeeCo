import type { ArtifactReferenceRetainer } from '@keeco/artifacts';
import type { StorageEngine } from '@keeco/storage/driver';

export type WebArtifactRetention = (engine: StorageEngine) => ArtifactReferenceRetainer;

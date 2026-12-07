import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsBlobStore, S3ArtifactBlobStore } from '@keeco/artifacts';
import { configSchema } from '@keeco/config';
import type { createPool } from '@keeco/storage';
import {
  artifactBackendDescription,
  assembleArtifactStorage
} from '../apps/api/src/composition/web/artifact-assembly.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const pool = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push({ text, params });
      return { rows: [] };
    }
  } as unknown as Pool;
  return { pool, queries };
}

const configWithoutArtifacts = configSchema.parse({ logging: { level: 'silent' } });

const configWithDirectory = configSchema.parse({
  artifacts: { directory: join(tmpdir(), 'keeco-artifact-assembly-test') },
  logging: { level: 'silent' }
});

const configWithS3 = configSchema.parse({
  artifacts: {
    s3: {
      endpoint: 'http://127.0.0.1:9000',
      bucket: 'keeco-test',
      accessKeyId: 'test-access',
      secretAccessKey: 'test-secret'
    }
  },
  logging: { level: 'silent' }
});

describe('assembleArtifactStorage', () => {
  it('stays fully disabled without a database and artifact config', () => {
    const assembly = assembleArtifactStorage({
      pool: null,
      config: configWithoutArtifacts,
      externalArtifactRetainer: () => null
    });
    expect(assembly.videoJobs).toBeNull();
    expect(assembly.artifactMeta).toBeNull();
    expect(assembly.blobStore).toBeNull();
    expect(assembly.artifacts).toBeNull();
  });

  it('keeps the artifact plane disabled without an artifact backend', () => {
    const { pool } = fakePool();
    const assembly = assembleArtifactStorage({
      pool,
      config: configWithoutArtifacts,
      externalArtifactRetainer: () => null
    });
    expect(assembly.videoJobs).not.toBeNull();
    expect(assembly.artifactMeta).toBeNull();
    expect(assembly.blobStore).toBeNull();
    expect(assembly.artifacts).toBeNull();
  });

  it('builds the blob plane without a pool but keeps metadata gated on the database', () => {
    const assembly = assembleArtifactStorage({
      pool: null,
      config: configWithDirectory,
      externalArtifactRetainer: () => null
    });
    expect(assembly.videoJobs).toBeNull();
    expect(assembly.artifactMeta).toBeNull();
    expect(assembly.blobStore).toBeInstanceOf(FsBlobStore);
    expect(assembly.artifacts).toBeNull();
  });

  it('assembles the full plane with a pool and a directory backend', () => {
    const { pool } = fakePool();
    const directory = mkdtempSync(join(tmpdir(), 'keeco-artifact-assembly-'));
    const assembly = assembleArtifactStorage({
      pool,
      config: configSchema.parse({
        artifacts: { directory },
        logging: { level: 'silent' }
      }),
      externalArtifactRetainer: () => null
    });
    expect(assembly.videoJobs).not.toBeNull();
    expect(assembly.artifactMeta).not.toBeNull();
    expect(assembly.blobStore).toBeInstanceOf(FsBlobStore);
    expect(assembly.artifacts).not.toBeNull();
  });

  it('prefers the s3 backend over the directory for artifact bytes', () => {
    const { pool } = fakePool();
    const assembly = assembleArtifactStorage({
      pool,
      config: configWithS3,
      externalArtifactRetainer: () => null
    });
    expect(assembly.blobStore).toBeInstanceOf(S3ArtifactBlobStore);
    expect(assembly.artifacts).not.toBeNull();
  });

  it('resolves the external retainer lazily, never at assembly time', () => {
    const { pool } = fakePool();
    let resolutions = 0;
    const assembly = assembleArtifactStorage({
      pool,
      config: configWithDirectory,
      externalArtifactRetainer: () => {
        resolutions += 1;
        return null;
      }
    });
    expect(assembly.artifacts).not.toBeNull();
    expect(resolutions).toBe(0);
  });
});

describe('artifactBackendDescription', () => {
  it('labels an unconfigured backend', () => {
    expect(artifactBackendDescription(null)).toBe('unconfigured');
  });

  it('labels a directory backend with its path', () => {
    expect(artifactBackendDescription(configWithDirectory.artifacts)).toBe(
      configWithDirectory.artifacts!.directory
    );
  });

  it('labels an s3 backend with bucket, prefix and endpoint', () => {
    expect(artifactBackendDescription(configWithS3.artifacts)).toBe(
      's3 keeco-test/artifacts (http://127.0.0.1:9000)'
    );
  });
});

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsBlobStore, S3ArtifactBlobStore } from '@keeco/artifacts';
import { configSchema } from '@keeco/config';
import type { createPool } from '@keeco/storage';
import {
  artifactBackendDescription,
  artifactRetention,
  assembleArtifactStorage
} from '../apps/api/src/composition/web/artifact-assembly.js';

type Pool = ReturnType<typeof createPool>;

function fakePool(read: (sql: string) => object[] = () => []) {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const pool = {
    query: async (query: string | { text: string }, params: unknown[] = []) => {
      const text = typeof query === 'string' ? query : query.text;
      queries.push({ text, params });
      return { rows: read(text) };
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

describe('web artifact retention', () => {
  const fact = { tenantId: 't', artifactId: 'file', digest: 'sha256:content', blobKey: null };

  it.each(['office_template_revisions', 'office_brand_kits'])(
    'keeps bytes pinned by %s after all providers are removed',
    async (table) => {
      const { pool, queries } = fakePool((sql) => (sql.includes(table) ? [{ held: 1 }] : []));
      await expect(artifactRetention(pool, []).retained(fact)).resolves.toBe(true);
      expect(queries.at(-1)?.params).toEqual([fact.artifactId, fact.digest]);
      expect(queries.at(-1)?.text).toMatch(/artifact_id=\$1 OR (?:logo_)?digest=\$2/);
    }
  );

  it('blocks collection on failed lookups and accepts additional retention providers', async () => {
    const broken = fakePool(() => {
      throw new Error('lookup failed');
    });
    await expect(artifactRetention(broken.pool, []).retained(fact)).rejects.toThrow(
      'lookup failed'
    );
    const { pool } = fakePool();
    const pins = artifactRetention(pool, [
      () => ({ retained: async (candidate) => candidate.digest === fact.digest })
    ]);
    await expect(pins.retained(fact)).resolves.toBe(true);
    await expect(pins.retained({ ...fact, digest: null })).resolves.toBe(false);
    await expect(artifactRetention(pool, []).retained(fact)).resolves.toBe(false);
  });
});

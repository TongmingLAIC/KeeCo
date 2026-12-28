/**
 * P13 / B07 — V92 freeze-the-pin at the SKILLS DOMAIN read bound.
 *
 * A sealed run pinned fixed bytes (manifest + entry digests). When the owning
 * revision is later revoked, the runtime must still be able to serve THAT
 * run's frozen bytes — revocation is a flag flip, the bytes are immutable,
 * and exact digest equality IS the freeze proof. Everything else stays: the
 * artifact resource proof, the canonical re-digest, size caps, sha256 — a
 * pinned read is a NORMAL verified read whose revoked gate is suspended
 * because the pin, not current metadata, decides.
 *
 * WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08 verification.
 */
import { describe, expect, it } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import {
  InMemorySkillStore,
  SKILL_ENTRY_PATH,
  SKILL_MANIFEST_SCHEMA_V2,
  SkillService,
  sha256Digest,
  type SkillManifest
} from '@keeco/skills';
import { artifactsSkillAccess } from '../apps/api/src/execution-binding.js';

const TENANT = 'tenant_p13pin';
const ACTOR = 'user_p13pin';

const encoder = new TextEncoder();

async function* chunksOf(bytes: Uint8Array, size = 16): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size)
    yield bytes.slice(offset, offset + size);
}

function v2Manifest(text: string): SkillManifest {
  const bytes = encoder.encode(text);
  return {
    entry: SKILL_ENTRY_PATH,
    inputSchemaDigest: sha256Digest('schema:input'),
    outputSchemaDigest: sha256Digest('schema:output'),
    operations: ['search.query'],
    assets: [
      {
        path: SKILL_ENTRY_PATH,
        kind: 'instruction',
        mediaType: 'text/markdown',
        contentDigest: sha256Digest(bytes),
        sizeBytes: bytes.byteLength
      }
    ]
  };
}

interface Plane {
  blobs: InMemoryBlobStore;
  artifacts: ArtifactService;
  skills: SkillService;
  skillId: string;
}

function makePlane(): Plane {
  const blobs = new InMemoryBlobStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), blobs);
  const skills = new SkillService(
    new InMemorySkillStore(),
    () => new Date('2026-09-28T00:00:00Z'),
    artifactsSkillAccess(artifacts)
  );
  return { blobs, artifacts, skills, skillId: '' };
}

/** Publish a v2 revision through the real artifact plane and return its pin. */
async function publishV2(
  plane: Plane,
  text: string
): Promise<{
  revisionId: string;
  pinned: { manifestDigest: string; entryContentDigest: string };
}> {
  const skill = await plane.skills.createSkill({
    tenantId: TENANT,
    key: `skill-${Math.random().toString(36).slice(2, 10)}`,
    name: 'p13 pinned skill',
    actor: ACTOR
  });
  plane.skillId = skill.id;
  const bytes = encoder.encode(text);
  await plane.artifacts.put({
    tenantId: TENANT,
    name: 'SKILL.md',
    mediaType: 'text/markdown',
    content: chunksOf(bytes),
    createdBy: ACTOR,
    expectedDigest: sha256Digest(bytes)
  });
  const { revision } = await plane.skills.publishRevision({
    tenantId: TENANT,
    skillId: skill.id,
    manifest: v2Manifest(text),
    actor: ACTOR
  });
  const manifestDigest = revision.manifestDigest!;
  return {
    revisionId: revision.id,
    pinned: { manifestDigest, entryContentDigest: sha256Digest(bytes) }
  };
}

describe('skills domain: pinned reads serve frozen bytes of revoked revisions (B07/V92)', () => {
  it('serves the FROZEN v2 bytes of a revoked revision only under the exact sealed digests', async () => {
    const plane = makePlane();
    const text = '# Frozen entry\n\nThe run sealed these exact bytes.\n';
    const { revisionId, pinned } = await publishV2(plane, text);
    await plane.skills.revokeRevision({
      tenantId: TENANT,
      revisionId,
      reasonCode: 'policy',
      actor: ACTOR
    });
    // Non-pinned reads keep refusing revoked revisions outright.
    await expect(plane.skills.readInstruction(TENANT, revisionId)).rejects.toMatchObject({
      code: 'skill_revoked'
    });
    // The pinned read serves the frozen bytes — every other verification
    // (resource proof, canonical digest, sha256) still ran.
    const document = await plane.skills.readInstruction(TENANT, revisionId, { pinned });
    expect(document.text).toBe(text);
    expect(document.entry.contentDigest).toBe(pinned.entryContentDigest);
    expect(document.manifestDigest).toBe(pinned.manifestDigest);
    expect(document.schemaVersion).toBe(SKILL_MANIFEST_SCHEMA_V2);
    expect(document.artifactId).not.toBeNull();
  });

  it('refuses a pinned read whose digests drift from the pin — the freeze proof is equality', async () => {
    const plane = makePlane();
    const text = '# seal equality\n';
    const { revisionId, pinned } = await publishV2(plane, text);
    await plane.skills.revokeRevision({
      tenantId: TENANT,
      revisionId,
      reasonCode: 'policy',
      actor: ACTOR
    });
    // Wrong entry digest: same length, different bytes — refuses, never serves.
    await expect(
      plane.skills.readInstruction(TENANT, revisionId, {
        pinned: { ...pinned, entryContentDigest: sha256Digest('other bytes') }
      })
    ).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('不再匹配')
    });
    // Wrong manifest digest: refuses the same way.
    await expect(
      plane.skills.readInstruction(TENANT, revisionId, {
        pinned: { ...pinned, manifestDigest: sha256Digest('other manifest') }
      })
    ).rejects.toMatchObject({ code: 'skill_bytes_missing' });
  });

  it('a pinned read of TAMPERED bytes refuses — revocation never suspends the sha256 proof', async () => {
    const plane = makePlane();
    const text = '# pin me then tamper\n';
    const { revisionId, pinned } = await publishV2(plane, text);
    await plane.skills.revokeRevision({
      tenantId: TENANT,
      revisionId,
      reasonCode: 'policy',
      actor: ACTOR
    });
    // Same-length blob swap: the pin says what bytes the run sealed; different
    // bytes are drift, frozen or not.
    const artifact = await plane.artifacts.findLiveByDigest(TENANT, pinned.entryContentDigest);
    expect(artifact?.blobKey).toBeTruthy();
    plane.blobs.blobs.set(artifact!.blobKey!, encoder.encode('# pin NE then tamper\n'));
    await expect(
      plane.skills.readInstruction(TENANT, revisionId, { pinned })
    ).rejects.toMatchObject({
      code: 'skill_bytes_missing'
    });
  });

  it('a pinned read whose artifact proof is gone refuses — the pin cannot mint resources', async () => {
    const plane = makePlane();
    const text = '# provable or nothing\n';
    const { revisionId, pinned } = await publishV2(plane, text);
    const healthy = await plane.skills.readInstruction(TENANT, revisionId);
    await plane.artifacts.remove(TENANT, healthy.artifactId!);
    await plane.skills.revokeRevision({
      tenantId: TENANT,
      revisionId,
      reasonCode: 'policy',
      actor: ACTOR
    });
    // The bytes are unproducible for this tenant; the run's pin refuses
    // instead of inventing an authorization.
    await expect(
      plane.skills.readInstruction(TENANT, revisionId, { pinned })
    ).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('仅有内容摘要无法授权')
    });
  });

  it('serves the frozen V1 inline template of a revoked revision with no artifact port at all', async () => {
    // v1 renders from the manifest — the frozen pin works on the legacy path
    // too, with no resource proof to consult.
    const skills = new SkillService(
      new InMemorySkillStore(),
      () => new Date('2026-09-28T00:00:00Z')
    );
    const skill = await skills.createSkill({
      tenantId: TENANT,
      key: 'skill-p13-v1-pin',
      name: 'p13 v1 pin',
      actor: ACTOR
    });
    const { revision } = await skills.publishRevision({
      tenantId: TENANT,
      skillId: skill.id,
      manifest: {
        instructionTemplate: '# v1 frozen template\n',
        inputSchemaDigest: sha256Digest('schema:input'),
        outputSchemaDigest: sha256Digest('schema:output'),
        operations: ['search.query']
      },
      actor: ACTOR
    });
    const pinned = {
      manifestDigest: revision.manifestDigest!,
      entryContentDigest: sha256Digest('# v1 frozen template')
    };
    await skills.revokeRevision({
      tenantId: TENANT,
      revisionId: revision.id,
      reasonCode: 'policy',
      actor: ACTOR
    });
    await expect(skills.readInstruction(TENANT, revision.id)).rejects.toMatchObject({
      code: 'skill_revoked'
    });
    const document = await skills.readInstruction(TENANT, revision.id, { pinned });
    expect(document.text).toBe('# v1 frozen template');
    expect(document.artifactId).toBeNull();
  });

  it('cannot pin bytes that never existed — a needs-resolution revision refuses even pinned', async () => {
    const skills = new SkillService(
      new InMemorySkillStore(),
      () => new Date('2026-09-28T00:00:00Z')
    );
    const skill = await skills.createSkill({
      tenantId: TENANT,
      key: 'skill-p13-unresolved',
      name: 'p13 unresolved',
      actor: ACTOR
    });
    const revision = await skills.recordNeedsResolution({
      tenantId: TENANT,
      skillId: skill.id,
      sourceDigest: sha256Digest('source'),
      reasonCodes: ['blocked_import'],
      actor: ACTOR
    });
    await expect(
      skills.readInstruction(TENANT, revision.id, {
        pinned: {
          manifestDigest: sha256Digest('never sealed'),
          entryContentDigest: sha256Digest('never sealed')
        }
      })
    ).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('未存储规范清单')
    });
  });

  it('archiving the owning skill is a SEAL-time withdrawal — the domain read itself is unchanged', async () => {
    // B07 split of concerns: the authority refuses NEW seals for archived
    // skills (skillViewRefusal); the byte read below never consults skill
    // status, pinned or not — archive withdraws contributions, not bytes.
    const plane = makePlane();
    const text = '# archive-walled entry\n';
    const { revisionId, pinned } = await publishV2(plane, text);
    await plane.skills.archiveSkill(TENANT, plane.skillId);
    const plain = await plane.skills.readInstruction(TENANT, revisionId);
    expect(plain.text).toBe(text);
    const frozen = await plane.skills.readInstruction(TENANT, revisionId, { pinned });
    expect(frozen.text).toBe(text);
  });
});

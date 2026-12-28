/**
 * E01 round-6 item 1 + round-7 — domain resource authorization for skill
 * entry bytes, and REAL cancellation of the byte read.
 *
 * The full REAL chain, no fixture permission markers: bytes enter through
 * ArtifactService.put (the artifact plane), a v2 revision publishes only when
 * this tenant's own live artifact record proves every asset digest at the
 * declared size, and readInstruction reads bytes ONLY through that proof with
 * the declared size and domain cap enforced IN FLIGHT and the sha256 verified
 * before any text is returned.
 *
 * Round-7: the byte source is a controllable BLOCKING owner behind the real
 * adapter (artifactsSkillAccess → ArtifactService.openReader → openByteRead).
 * Canceling/deadlining a read whose pull is parked must END the read at once
 * (never wait out the owner), confirm the underlying release, drop late
 * bytes, release the borrowed listeners — and never swallow a release failure.
 */
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  ArtifactService,
  InMemoryArtifactMetaStore,
  InMemoryBlobStore,
  type ArtifactByteReader
} from '@keeco/artifacts';
import {
  InMemorySkillStore,
  SKILL_ENTRY_PATH,
  SKILL_MANIFEST_SCHEMA_V2,
  SkillError,
  SkillService,
  sha256Digest,
  type SkillManifest
} from '@keeco/skills';
import { artifactsSkillAccess } from '../apps/api/src/execution-binding.js';

const TENANT_A = 'tenant_alpha';
const TENANT_B = 'tenant_beta';
const ACTOR = 'user_round6';

const encoder = new TextEncoder();

async function* chunksOf(bytes: Uint8Array, size = 16): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size)
    yield bytes.slice(offset, offset + size);
}

function v2Manifest(text: string, overrides: Partial<SkillManifest> = {}): SkillManifest {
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
    ],
    ...overrides
  };
}

interface Plane {
  blobs: InMemoryBlobStore;
  artifacts: ArtifactService;
  skills: SkillService;
  skillId: string;
  /** Upload through the artifact plane, then publish the v2 revision. */
  publishUploaded(tenantId: string, text: string): Promise<string>;
}

async function makePlane(tenantId: string): Promise<Plane> {
  const blobs = new InMemoryBlobStore();
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), blobs);
  const skills = new SkillService(
    new InMemorySkillStore(),
    () => new Date('2026-09-19T00:00:00Z'),
    artifactsSkillAccess(artifacts)
  );
  const skill = await skills.createSkill({
    tenantId,
    key: `skill-${tenantId}`,
    name: `skill ${tenantId}`,
    actor: ACTOR
  });
  return {
    blobs,
    artifacts,
    skills,
    skillId: skill.id,
    async publishUploaded(owner, text) {
      const bytes = encoder.encode(text);
      const { record } = await artifacts.put({
        tenantId: owner,
        name: 'SKILL.md',
        mediaType: 'text/markdown',
        content: chunksOf(bytes),
        createdBy: ACTOR,
        expectedDigest: sha256Digest(bytes)
      });
      expect(record.status).toBe('available');
      const { revision } = await skills.publishRevision({
        tenantId: owner,
        skillId: skill.id,
        manifest: v2Manifest(text),
        actor: ACTOR
      });
      return revision.id;
    }
  };
}

/**
 * Round-7 instrumented byte owner behind the REAL adapter path: re-chunked
 * openByteRead that counts pulls and confirmed closes, can park its second
 * pull on a gate (the blocking-IO counterexample), and can fail a pull or the
 * close itself (failure visibility). It honors the owner contract: a parked
 * pull never delivers bytes after the open signal aborted.
 *
 * Round-8 adds the two owner waits the independent review gated: the OPEN
 * itself can park (a reader handed over after the read already settled) and
 * the CLOSE can park (a release that cannot confirm within the read bound).
 */
class CountingByteStore extends InMemoryBlobStore {
  readonly counts = { opens: 0, pulls: 0, closes: 0 };
  constructor(
    readonly chunkBytes: number,
    readonly behavior: {
      /** The SECOND pull parks on this gate (blocking-IO window). */
      gate?: Promise<void>;
      /** This pull number rejects (byte-source IO failure). */
      failPull?: number;
      /** close() rejects — release itself fails. */
      failClose?: boolean;
      /** openByteRead parks on this gate before handing over a reader. */
      openGate?: Promise<void>;
      /** close() parks on this gate before confirming the release. */
      closeGate?: Promise<void>;
    } = {}
  ) {
    super();
  }
  override async openByteRead(
    blobKey: string,
    context: { signal?: AbortSignal } = {}
  ): Promise<ArtifactByteReader> {
    const bytes = this.blobs.get(blobKey);
    if (!bytes) throw new Error(`blob not found: ${blobKey}`);
    const { counts } = this;
    const { chunkBytes } = this;
    const { gate, failClose, openGate, closeGate } = this.behavior;
    const failPull = this.behavior.failPull ?? 0;
    const signal = context.signal ?? null;
    counts.opens += 1;
    if (openGate) await openGate;
    let offset = 0;
    let closed = signal?.aborted ?? false;
    let closing: Promise<void> | null = null;
    const onAbort = () => {
      closed = true;
    };
    if (signal && !closed) signal.addEventListener('abort', onAbort, { once: true });
    const detach = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    return {
      async next() {
        if (closed || offset >= bytes.byteLength) return { done: true as const, value: undefined };
        counts.pulls += 1;
        if (failPull > 0 && counts.pulls === failPull) {
          closed = true;
          throw new Error('byte source IO failure');
        }
        if (counts.pulls === 2 && gate) await gate;
        // A byte arriving after the abort is LATE: never delivered.
        if (closed) return { done: true as const, value: undefined };
        const end = Math.min(offset + chunkBytes, bytes.byteLength);
        const chunk = bytes.slice(offset, end);
        offset = end;
        return { done: false as const, value: new Uint8Array(chunk) };
      },
      close() {
        if (!closing) {
          counts.closes += 1;
          closed = true;
          detach();
          closing = (async () => {
            if (closeGate) await closeGate;
            if (failClose) throw new Error('byte source release failed');
          })();
        }
        return closing;
      }
    };
  }
}

describe('skill instruction bytes: artifact-plane resource authorization (round-6 item 1)', () => {
  it('reads exact v2 entry bytes uploaded through the real artifact plane', async () => {
    const plane = await makePlane(TENANT_A);
    const text = '# Alpha entry\n\nStep one: verify the tenant artifact proof.\n';
    const revisionId = await plane.publishUploaded(TENANT_A, text);
    const document = await plane.skills.readInstruction(TENANT_A, revisionId);
    expect(document.text).toBe(text);
    expect(document.schemaVersion).toBe(SKILL_MANIFEST_SCHEMA_V2);
    expect(document.entry.contentDigest).toBe(sha256Digest(encoder.encode(text)));
    expect(document.entry.sizeBytes).toBe(encoder.encode(text).byteLength);
    expect(document.artifactId).not.toBeNull();
  });

  it('refuses to publish v2 bytes this tenant never uploaded — even when the identical bytes exist under another tenant', async () => {
    const plane = await makePlane(TENANT_A);
    const text = '# shared entry document\n';
    const bytes = encoder.encode(text);
    // Physical dedup precondition: A uploads, so the bytes exist in the plane.
    const a = await plane.artifacts.put({
      tenantId: TENANT_A,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    // B owns NO artifact row for that digest: same manifest, no proof.
    const skill = await plane.skills.createSkill({
      tenantId: TENANT_B,
      key: 'skill-beta',
      name: 'skill beta',
      actor: ACTOR
    });
    await expect(
      plane.skills.publishRevision({
        tenantId: TENANT_B,
        skillId: skill.id,
        manifest: v2Manifest(text),
        actor: ACTOR
      })
    ).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('通过产物存储上传内容')
    });
    expect(a.record.digest).toBe(sha256Digest(bytes));
  });

  it('dedupes identical bytes physically while authorizing each tenant by its own logical record', async () => {
    const plane = await makePlane(TENANT_A);
    const text = '# dedup entry\n';
    const revisionA = await plane.publishUploaded(TENANT_A, text);
    // B uploads the SAME bytes: same content digest, its OWN artifact row.
    const skillB = await plane.skills.createSkill({
      tenantId: TENANT_B,
      key: 'skill-beta',
      name: 'skill beta',
      actor: ACTOR
    });
    const bytes = encoder.encode(text);
    const b = await plane.artifacts.put({
      tenantId: TENANT_B,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    const { revision: revB } = await plane.skills.publishRevision({
      tenantId: TENANT_B,
      skillId: skillB.id,
      manifest: v2Manifest(text),
      actor: ACTOR
    });
    // One physical blob, two logical references.
    expect(b.record.digest).toBe(sha256Digest(bytes));
    expect(plane.blobs.blobs.size).toBe(1);
    expect(revB.id).not.toBe(revisionA);
    const readB = await plane.skills.readInstruction(TENANT_B, revB.id);
    expect(readB.text).toBe(text);
    expect(readB.artifactId).toBe(b.record.id);
    // A's revision is invisible to B at the read bound (tenant-scoped lookup).
    await expect(plane.skills.readInstruction(TENANT_B, revisionA)).rejects.toMatchObject({
      code: 'revision_not_found'
    });
  });

  it('refuses publish on declared-size/actual-size drift', async () => {
    const plane = await makePlane(TENANT_A);
    const text = '# drift\n';
    const bytes = encoder.encode(text);
    const skill = await plane.skills.createSkill({
      tenantId: TENANT_A,
      key: 'skill-drift',
      name: 'skill drift',
      actor: ACTOR
    });
    const { record } = await plane.artifacts.put({
      tenantId: TENANT_A,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    expect(record.status).toBe('available');
    // Manifest declares a size the proven artifact does not hold.
    const honest = v2Manifest(text);
    const lying = {
      ...honest,
      assets: (honest.assets ?? []).map((asset) => ({ ...asset, sizeBytes: asset.sizeBytes + 1 }))
    };
    await expect(
      plane.skills.publishRevision({
        tenantId: TENANT_A,
        skillId: skill.id,
        manifest: lying,
        actor: ACTOR
      })
    ).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('声明为')
    });
  });

  it('refuses the read when the proving artifact record is no longer live', async () => {
    const plane = await makePlane(TENANT_A);
    const revisionId = await plane.publishUploaded(TENANT_A, '# gone entry\n');
    const document = await plane.skills.readInstruction(TENANT_A, revisionId);
    await plane.artifacts.remove(TENANT_A, document.artifactId!);
    await expect(plane.skills.readInstruction(TENANT_A, revisionId)).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('仅有内容摘要无法授权')
    });
  });

  it('refuses revoked revisions before any byte is read', async () => {
    const plane = await makePlane(TENANT_A);
    const revisionId = await plane.publishUploaded(TENANT_A, '# revocable\n');
    await plane.skills.revokeRevision({
      tenantId: TENANT_A,
      revisionId,
      reasonCode: 'policy',
      actor: ACTOR
    });
    await expect(plane.skills.readInstruction(TENANT_A, revisionId)).rejects.toMatchObject({
      code: 'skill_revoked'
    });
  });

  it('refuses bytes that no longer match the sealed digest (tampered blob)', async () => {
    const plane = await makePlane(TENANT_A);
    const text = '# seal me\n';
    const revisionId = await plane.publishUploaded(TENANT_A, text);
    // Same length, different bytes: size checks pass, sha256 must refuse.
    const artifact = await plane.artifacts.findLiveByDigest(
      TENANT_A,
      sha256Digest(encoder.encode(text))
    );
    expect(artifact?.blobKey).toBeTruthy();
    plane.blobs.blobs.set(artifact!.blobKey!, encoder.encode('# seal NE\n'));
    await expect(plane.skills.readInstruction(TENANT_A, revisionId)).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('与封存摘要不匹配')
    });
  });

  it('aborts an over-limit stream immediately without consuming the remaining chunks', async () => {
    const blobs = new CountingByteStore(8);
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), blobs);
    const skills = new SkillService(
      new InMemorySkillStore(),
      () => new Date('2026-09-19T00:00:00Z'),
      artifactsSkillAccess(artifacts)
    );
    const skill = await skills.createSkill({
      tenantId: TENANT_A,
      key: 'skill-limit',
      name: 'skill limit',
      actor: ACTOR
    });
    // Exactly 40 bytes on the wire (pure ASCII, no multi-byte surprises).
    const text = '0123456789'.repeat(4);
    const bytes = encoder.encode(text);
    const { record } = await artifacts.put({
      tenantId: TENANT_A,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    expect(record.sizeBytes).toBe(40);
    const { revision } = await skills.publishRevision({
      tenantId: TENANT_A,
      skillId: skill.id,
      manifest: v2Manifest(text),
      actor: ACTOR
    });
    // Blob grows AFTER publish (declared 40, stream holds 96): the read must
    // stop at the declared size — 5 chunk pulls of 8 bytes = 40, the 6th
    // crosses the bound and the byte source is released at once.
    expect(record.blobKey).toBeTruthy();
    blobs.blobs.set(record.blobKey!, encoder.encode('x'.repeat(96)));
    await expect(skills.readInstruction(TENANT_A, revision.id)).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('字节处中止')
    });
    expect(blobs.counts.pulls).toBe(6); // 5 within the limit + the one that crossed it
    expect(blobs.counts.pulls).toBeLessThan(12); // 96/8 chunks were available — never drained
    expect(blobs.counts.closes).toBe(1); // the byte source was released exactly once
  });

  it('propagates cancellation as skill_read_canceled and releases the stream', async () => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const blobs = new CountingByteStore(8, { gate });
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), blobs);
    const skills = new SkillService(
      new InMemorySkillStore(),
      () => new Date('2026-09-19T00:00:00Z'),
      artifactsSkillAccess(artifacts)
    );
    const skill = await skills.createSkill({
      tenantId: TENANT_A,
      key: 'skill-cancel',
      name: 'skill cancel',
      actor: ACTOR
    });
    const text = '# cancel me with a long enough body to chunk\n';
    const bytes = encoder.encode(text);
    await artifacts.put({
      tenantId: TENANT_A,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    const { revision } = await skills.publishRevision({
      tenantId: TENANT_A,
      skillId: skill.id,
      manifest: v2Manifest(text),
      actor: ACTOR
    });
    const controller = new AbortController();
    const pending = skills.readInstruction(TENANT_A, revision.id, {
      signal: controller.signal
    });
    // Let the first pull land, then cancel while the second pull is PARKED.
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    // Round-7: the read must settle from the CANCEL ALONE — the gate stays
    // closed here; nothing below depends on releasing it.
    await expect(pending).rejects.toMatchObject({ code: 'skill_read_canceled' });
    expect(blobs.counts.closes).toBe(1); // release confirmed, never drained
    // The borrowed listener went back: the caller's signal is left clean.
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    // LATE bytes: releasing the gate after the cancel must not consume more.
    releaseGate();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(blobs.counts.pulls).toBe(2); // pull 1 landed; the parked pull never delivered
    expect(blobs.counts.closes).toBe(1); // close stays once — repeat-safe
  });

  it('fails closed on a v2 read when no artifact port is assembled, while v1 still renders', async () => {
    // Legacy construction: no artifact byte port at all.
    const skills = new SkillService(new InMemorySkillStore());
    const skill = await skills.createSkill({
      tenantId: TENANT_A,
      key: 'skill-legacy',
      name: 'skill legacy',
      actor: ACTOR
    });
    const { revision: v1 } = await skills.publishRevision({
      tenantId: TENANT_A,
      skillId: skill.id,
      manifest: {
        instructionTemplate: '# v1 inline template\n',
        inputSchemaDigest: sha256Digest('schema:input'),
        outputSchemaDigest: sha256Digest('schema:output'),
        operations: ['search.query']
      },
      actor: ACTOR
    });
    // v1 renders the canonicalized (trimmed) template — round-5 behavior.
    await expect(skills.readInstruction(TENANT_A, v1.id)).resolves.toMatchObject({
      text: '# v1 inline template',
      artifactId: null
    });
    // Without the port, v2 publishes (legacy path keeps old behavior) but the
    // READ fails closed — a digest alone authorizes nothing.
    const { revision: v2 } = await skills.publishRevision({
      tenantId: TENANT_A,
      skillId: skill.id,
      manifest: v2Manifest('# no proof possible\n'),
      actor: ACTOR
    });
    await expect(skills.readInstruction(TENANT_A, v2.id)).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('未接入产物字节端口')
    });
  });
});

describe('skill instruction reads: real IO cancellation, deadlines and confirmed cleanup (round-7)', () => {
  /** A published v2 revision backed by a controllable blocking byte owner. */
  async function parkedPlane(
    behavior: { gate?: Promise<void>; failPull?: number; failClose?: boolean },
    chunkBytes = 8
  ) {
    const blobs = new CountingByteStore(chunkBytes, behavior);
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), blobs);
    const skills = new SkillService(
      new InMemorySkillStore(),
      () => new Date('2026-09-19T00:00:00Z'),
      artifactsSkillAccess(artifacts)
    );
    const skill = await skills.createSkill({
      tenantId: TENANT_A,
      key: 'skill-round7',
      name: 'skill round7',
      actor: ACTOR
    });
    const text = '# round-7 parked byte source body long enough to chunk\n';
    const bytes = encoder.encode(text);
    await artifacts.put({
      tenantId: TENANT_A,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    const { revision } = await skills.publishRevision({
      tenantId: TENANT_A,
      skillId: skill.id,
      manifest: v2Manifest(text),
      actor: ACTOR
    });
    return { blobs, skills, revisionId: revision.id };
  }

  function gated(): { gate: Promise<void>; release: () => void } {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  }

  it('ends a blocked read from the deadline alone — no signal, no manual release', async () => {
    const { gate, release } = gated();
    const plane = await parkedPlane({ gate });
    // The second pull parks on the gate and stays parked; only the deadline
    // (25ms) can end this read.
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, {
      deadlineMs: 25
    });
    await expect(pending).rejects.toMatchObject({ code: 'skill_read_timeout' });
    expect(plane.blobs.counts.closes).toBe(1); // release confirmed despite the hang
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(plane.blobs.counts.pulls).toBe(2); // late bytes never consumed
  });

  it('refuses a pre-aborted read before a single byte is pulled or opened', async () => {
    const plane = await parkedPlane({});
    const controller = new AbortController();
    controller.abort();
    await expect(
      plane.skills.readInstruction(TENANT_A, plane.revisionId, { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'skill_read_canceled' });
    expect(plane.blobs.counts.pulls).toBe(0); // nothing was read
    expect(plane.blobs.counts.closes).toBe(0); // nothing was opened, nothing to release
  });

  it('propagates a byte-source read failure with its own message and confirms release', async () => {
    const plane = await parkedPlane({ failPull: 2 });
    await expect(plane.skills.readInstruction(TENANT_A, plane.revisionId)).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('byte source IO failure')
    });
    expect(plane.blobs.counts.closes).toBe(1);
  });

  it('never reports a successful read when the release itself fails', async () => {
    const plane = await parkedPlane({ failClose: true });
    // Bytes are perfect; ONLY the close fails — that must cost the read its
    // success, not be swallowed into one.
    await expect(plane.skills.readInstruction(TENANT_A, plane.revisionId)).rejects.toMatchObject({
      code: 'skill_bytes_missing',
      message: expect.stringContaining('release failed')
    });
    expect(plane.blobs.counts.closes).toBe(1);
  });

  it('surfaces a release failure alongside the cancel outcome instead of masking it', async () => {
    const { gate, release } = gated();
    const plane = await parkedPlane({ gate, failClose: true });
    const controller = new AbortController();
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, {
      signal: controller.signal
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'skill_read_canceled',
      message: expect.stringContaining('release failed')
    });
    release();
  });

  it('byte readers are repeat-safe to close and end cleanly after close', async () => {
    // Direct contract check on the production in-memory store's reader.
    const blobs = new InMemoryBlobStore();
    const bytes = encoder.encode('# repeat-safe\n');
    await blobs.putStaging('st-1', chunksOf(bytes));
    const key = await blobs.commit('st-1', createHash('sha256').update(bytes).digest('hex'));
    const controller = new AbortController();
    const reader = await blobs.openByteRead(key, { signal: controller.signal });
    const first = await reader.next();
    expect(first.done).toBe(false);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    await reader.close();
    await expect(reader.close()).resolves.toBeUndefined(); // repeat-safe: same settlement
    await expect(reader.next()).resolves.toMatchObject({ done: true }); // closed ⇒ ended
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0); // listener released
  });
});

describe('skill instruction reads: bounded proof/open/close and first-cause locking (round-8)', () => {
  /**
   * A published v2 revision whose byte owner gates the review's waits. The
   * optional `wrapPort` lets a test gate the PROOF lookup (the metadata
   * authority wait) while everything else stays the real adapter.
   */
  async function gatedPlane(
    behavior: ConstructorParameters<typeof CountingByteStore>[1],
    options: {
      chunkBytes?: number;
      wrapPort?: (
        port: ReturnType<typeof artifactsSkillAccess>
      ) => ReturnType<typeof artifactsSkillAccess>;
    } = {}
  ) {
    const blobs = new CountingByteStore(options.chunkBytes ?? 8, behavior);
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), blobs);
    const port = artifactsSkillAccess(artifacts);
    const skills = new SkillService(
      new InMemorySkillStore(),
      () => new Date('2026-09-19T00:00:00Z'),
      options.wrapPort ? options.wrapPort(port) : port
    );
    const skill = await skills.createSkill({
      tenantId: TENANT_A,
      key: 'skill-round8',
      name: 'skill round8',
      actor: ACTOR
    });
    const text = '# round-8 bounded owner body long enough to chunk\n';
    const bytes = encoder.encode(text);
    await artifacts.put({
      tenantId: TENANT_A,
      name: 'SKILL.md',
      mediaType: 'text/markdown',
      content: chunksOf(bytes),
      createdBy: ACTOR,
      expectedDigest: sha256Digest(bytes)
    });
    const { revision } = await skills.publishRevision({
      tenantId: TENANT_A,
      skillId: skill.id,
      manifest: v2Manifest(text),
      actor: ACTOR
    });
    return { blobs, artifacts, skills, revisionId: revision.id };
  }

  function gated(): { gate: Promise<void>; release: () => void } {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { gate, release };
  }

  it('takes over a reader handed over AFTER the cancel — close is issued, never skipped', async () => {
    // Review counterexample `open-after-abort`: the owner's open was already
    // in flight when the caller canceled; the read settles at once, and the
    // reader the owner hands over afterwards is TAKEN OVER and released —
    // the old code threw past it with closes=0.
    const { gate, release } = gated();
    const plane = await gatedPlane({ openGate: gate });
    const controller = new AbortController();
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, {
      signal: controller.signal
    });
    await new Promise((resolve) => setTimeout(resolve, 10)); // proof + open start; open parks
    controller.abort();
    const error = (await pending.catch((caught) => caught)) as SkillError;
    expect(error).toBeInstanceOf(SkillError);
    expect(error.code).toBe('skill_read_canceled'); // settled BEFORE the gate opened
    expect(plane.blobs.counts.closes).toBe(0); // the late reader is not handed over yet
    expect(error.cleanup).toBeDefined(); // the takeover responsibility is observable
    release(); // the owner hands over the reader now — past the settlement
    const watch = await error.cleanup!.settled;
    expect(watch.released).toBe(true); // taken over and closed
    expect(plane.blobs.counts.opens).toBe(1);
    expect(plane.blobs.counts.closes).toBe(1); // never skipped
    expect(plane.blobs.counts.pulls).toBe(0); // nothing was read
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('refuses the read at the deadline while the artifact PROOF is still parked', async () => {
    // Review counterexample `proof-pending`: a slow metadata authority cannot
    // stretch the read past its bound — no signal, no manual release.
    const { gate, release } = gated();
    const plane = await gatedPlane(
      {},
      {
        // The port's FIRST proof call is publishRevision's own resource gate;
        // the READ's proof (the second call) is the one that parks.
        wrapPort: (port) => {
          let calls = 0;
          return {
            liveArtifactByDigest: async (tenantId: string, digest: string) => {
              calls += 1;
              if (calls >= 2) await gate;
              return port.liveArtifactByDigest(tenantId, digest);
            },
            openArtifact: (
              tenantId: string,
              artifactId: string,
              context?: { signal?: AbortSignal }
            ) => port.openArtifact(tenantId, artifactId, context)
          };
        }
      }
    );
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, { deadlineMs: 25 });
    await expect(pending).rejects.toMatchObject({ code: 'skill_read_timeout' });
    expect(plane.blobs.counts.opens).toBe(0); // never got past the parked proof
    release(); // the late proof settles into the observed chain — no unhandled rejection
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(plane.blobs.counts.opens).toBe(0);
  });

  it('refuses legally delivered bytes when the close cannot confirm within the deadline', async () => {
    // Review counterexample `close-normal`: every legal byte arrived, the
    // release parks, the deadline fires — the old code returned SUCCESS after
    // the gate opened. The bound must refuse the bytes and keep the release
    // tracked instead of timing out and then claiming success.
    const { gate, release } = gated();
    const plane = await gatedPlane({ closeGate: gate });
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, {
      deadlineMs: 25
    });
    const error = (await pending.catch((caught) => caught)) as SkillError;
    expect(error).toBeInstanceOf(SkillError);
    expect(error.code).toBe('skill_read_timeout'); // NOT success
    expect(error.message).toContain('未确认'); // unconfirmed, honestly reported
    expect(plane.blobs.counts.pulls).toBeGreaterThan(0); // the bytes had fully arrived
    expect(plane.blobs.counts.closes).toBe(1); // the close WAS issued once
    expect(error.cleanup).toBeDefined();
    release(); // the owner confirms the release after the settlement
    const watch = await error.cleanup!.settled;
    expect(watch.released).toBe(true);
  });

  it('keeps the FIRST cancel cause when the deadline fires later during a parked close', async () => {
    // Review counterexample `close-abort-reason`: the caller canceled, the
    // close parks, the deadline timer fires afterwards — the old code read
    // deadlineFired() after the close returned and rewrote the outcome to
    // skill_read_timeout. The first cause stays primary.
    const { gate, release } = gated();
    const plane = await gatedPlane({ closeGate: gate });
    const controller = new AbortController();
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, {
      signal: controller.signal,
      deadlineMs: 25
    });
    await new Promise((resolve) => setTimeout(resolve, 10)); // first pull landed
    controller.abort(); // FIRST cause: caller cancel
    const error = (await pending.catch((caught) => caught)) as SkillError;
    expect(error.code).toBe('skill_read_canceled'); // settled at the cancel itself
    await new Promise((resolve) => setTimeout(resolve, 60)); // deadline fires while parked
    release(); // close confirms long after both
    const watch = await error.cleanup!.settled;
    expect(watch.released).toBe(true);
    expect(plane.blobs.counts.closes).toBe(1);
  });

  it('keeps a cancel cause primary when a late close itself FAILS, attaching the failure', async () => {
    // The close parks, then REJECTS: the locked cancel stays primary and the
    // release failure surfaces through the tracked watch without replacing it.
    const { gate, release } = gated();
    const plane = await gatedPlane({ closeGate: gate, failClose: true });
    const controller = new AbortController();
    const pending = plane.skills.readInstruction(TENANT_A, plane.revisionId, {
      signal: controller.signal,
      deadlineMs: 25
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(); // first cause: cancel
    const error = (await pending.catch((caught) => caught)) as SkillError;
    expect(error.code).toBe('skill_read_canceled');
    expect(plane.blobs.counts.closes).toBe(1);
    release(); // the owner's release itself now fails
    const watch = await error.cleanup!.settled;
    expect(watch.released).toBe(false);
    expect(watch.failure).toContain('byte source release failed');
  });
});

describe('pinned Skill Hub references and scripts', () => {
  it('reads exact manifest paths through tenant artifacts without executing scripts', async () => {
    const plane = await makePlane(TENANT_A);
    const text = '# approved skill';
    const reference = 'r'.repeat(70_000); // assets may exceed the entry-only 64KiB cap
    const script = 'throw new Error("MUST NOT EXECUTE");';
    const assets = [
      { path: 'SKILL.md', kind: 'instruction' as const, mediaType: 'text/markdown', text },
      {
        path: 'references/manual.txt',
        kind: 'reference' as const,
        mediaType: 'text/plain',
        text: reference
      },
      {
        path: 'scripts/helper.js',
        kind: 'code' as const,
        mediaType: 'text/javascript',
        text: script
      }
    ];
    for (const asset of assets)
      await plane.artifacts.put({
        tenantId: TENANT_A,
        name: asset.path,
        mediaType: asset.mediaType,
        content: chunksOf(encoder.encode(asset.text)),
        createdBy: ACTOR
      });
    const { revision } = await plane.skills.publishRevision({
      tenantId: TENANT_A,
      skillId: plane.skillId,
      actor: ACTOR,
      manifest: v2Manifest(text, {
        assets: assets.map((asset) => ({
          path: asset.path,
          kind: asset.kind,
          mediaType: asset.mediaType,
          contentDigest: sha256Digest(asset.text),
          sizeBytes: encoder.encode(asset.text).length
        }))
      })
    });
    const pinned = {
      manifestDigest: revision.manifestDigest!,
      entryContentDigest: sha256Digest(text)
    };
    expect(
      await plane.skills.readInstruction(TENANT_A, revision.id, {
        path: 'references/manual.txt',
        pinned
      })
    ).toMatchObject({ text: reference, entry: { contentDigest: sha256Digest(reference) } });
    expect(
      await plane.skills.readInstruction(TENANT_A, revision.id, {
        path: 'scripts/helper.js',
        pinned
      })
    ).toMatchObject({ text: script });
    await expect(
      plane.skills.readInstruction(TENANT_A, revision.id, { path: '../secrets', pinned })
    ).rejects.toMatchObject({ code: 'skill_bytes_missing' });
    await expect(
      plane.skills.readInstruction(TENANT_A, revision.id, {
        path: 'references/missing.txt',
        pinned
      })
    ).rejects.toMatchObject({ code: 'skill_bytes_missing' });
    await expect(
      plane.skills.readInstruction(TENANT_B, revision.id, { path: 'scripts/helper.js', pinned })
    ).rejects.toMatchObject({ code: 'revision_not_found' });
    await expect(
      plane.skills.readInstruction(TENANT_A, revision.id, {
        path: 'references/manual.txt',
        pinned: { ...pinned, manifestDigest: sha256Digest('tampered') }
      })
    ).rejects.toMatchObject({ code: 'skill_bytes_missing' });
  });
});

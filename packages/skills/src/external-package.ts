import type { Principal } from '@keeco/contracts';
import { SkillError, type SkillRevisionRecord } from './types.js';
import { readSkillExternalSource, type SkillExternalSource } from './external-source.js';
import {
  canonicalSkillManifest,
  instructionAsset,
  sha256Digest,
  type SkillManifest
} from './manifest.js';
import type { SkillInstructionDocument } from './instruction.js';

export interface SkillExternalPackageAccess {
  /** Trusted current owner/scope check, never a request-body ownership assertion. */
  authorize(principal: Principal): Promise<boolean>;
  /** Full verified inventory from its original encrypted source; caller owns returned buffers. */
  read(
    tenantId: string,
    source: SkillExternalSource,
    signal?: AbortSignal
  ): Promise<readonly { path: string; content: Uint8Array }[]>;
}

export function externalSkillManifest(
  source: SkillExternalSource,
  files: readonly { path: string; content: Uint8Array }[]
) {
  const base = source.entryPath.slice(0, source.entryPath.lastIndexOf('/') + 1);
  if (!source.entryPath.endsWith('/SKILL.md') && source.entryPath !== 'SKILL.md')
    throw new SkillError('invalid_manifest', 'External package entry is not SKILL.md');
  const mapped = files.map((file) => ({
    ...file,
    assetPath:
      file.path === source.entryPath
        ? 'SKILL.md'
        : file.path.startsWith(base)
          ? file.path.slice(base.length)
          : `references/package/${file.path}`
  }));
  const manifest = canonicalSkillManifest({
    entry: 'SKILL.md',
    operations: ['execute'],
    inputSchemaDigest: sha256Digest('{}'),
    outputSchemaDigest: sha256Digest('{}'),
    assets: mapped.map((file) => ({
      path: file.assetPath,
      kind: file.path === source.entryPath ? 'instruction' : 'reference',
      mediaType: file.path.endsWith('.md')
        ? 'text/markdown'
        : file.path.endsWith('.json')
          ? 'application/json'
          : 'text/plain',
      contentDigest: sha256Digest(file.content),
      sizeBytes: file.content.byteLength
    }))
  });
  return { canonical: manifest, mapped };
}

export async function readExternalSkillDocument(
  tenantId: string,
  revision: SkillRevisionRecord,
  port: SkillExternalPackageAccess,
  options: {
    path?: string;
    signal?: AbortSignal;
    deadlineMs?: number;
    pinned?: { manifestDigest: string; entryContentDigest: string };
  }
): Promise<SkillInstructionDocument> {
  const source = readSkillExternalSource(revision.externalSource);
  if (!source || revision.tenantId !== tenantId || revision.revoked || revision.status !== 'ready')
    throw new SkillError('skill_revoked', 'External revision is unavailable');
  const controller = new AbortController();
  let rejectStop!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  const stop = (code: 'skill_read_canceled' | 'skill_read_timeout') => {
    const error = new SkillError(code, 'External skill read stopped');
    controller.abort(error);
    rejectStop(error);
  };
  const abort = () => stop('skill_read_canceled');
  const timer = setTimeout(() => stop('skill_read_timeout'), options.deadlineMs ?? 10_000);
  options.signal?.addEventListener('abort', abort, { once: true });
  let files: Awaited<ReturnType<SkillExternalPackageAccess['read']>> | undefined;
  try {
    if (options.signal?.aborted) abort();
    const reading = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return port.read(tenantId, source, controller.signal);
    });
    void reading.then(
      (late) => {
        if (controller.signal.aborted) for (const file of late) file.content.fill(0);
      },
      () => {}
    );
    files = await Promise.race([reading, stopped]);
    controller.signal.throwIfAborted();
    const { canonical, mapped } = externalSkillManifest(source, files);
    const retained = canonicalSkillManifest(revision.manifest as SkillManifest);
    const entry = instructionAsset(canonical.manifest)!;
    if (
      canonical.digest !== revision.manifestDigest ||
      retained.digest !== canonical.digest ||
      revision.sourceDigest !== `sha256:${source.inventoryDigest}` ||
      (options.pinned &&
        (options.pinned.manifestDigest !== canonical.digest ||
          options.pinned.entryContentDigest !== entry.contentDigest))
    )
      throw new SkillError(
        'skill_bytes_missing',
        'External inventory differs from the sealed revision'
      );
    const path = options.path ?? 'SKILL.md';
    const asset = canonical.manifest.assets!.find((asset) => asset.path === path);
    const file = mapped.find((file) => file.assetPath === path);
    if (!asset || !file)
      throw new SkillError('skill_bytes_missing', 'File is outside the verified package');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(file.content);
    controller.signal.throwIfAborted();
    return {
      text,
      entry: asset,
      manifestDigest: canonical.digest,
      schemaVersion: canonical.schemaVersion,
      artifactId: null
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    for (const file of files ?? []) file.content.fill(0);
  }
}

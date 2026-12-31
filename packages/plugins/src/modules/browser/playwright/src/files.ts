/**
 * File transfer — downloads land in per-resource
 * staging with normalized names, bounded size and sha256 verification, then
 * move into the owner-scoped attachment store. A download event alone is
 * NEVER delivery: interrupted/failed downloads refuse honestly. Uploads are
 * the mirror image — bytes come only from an authorized attachment
 * reference, staged to a temp file for the duration of one action, then
 * cleaned up; no arbitrary host path ever crosses the boundary.
 */

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Download } from 'playwright';
import { interactionError, type InteractionError } from '@keeco/interaction-contracts';
import type { DownloadOutcome, OwnedAttachmentPort } from '@keeco/interaction-runtime';

/** Default per-file download budget (§10.4 volume limits). */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const FILENAME_MAX = 120;

/**
 * Filename normalization: basename only (no directories, no traversal),
 * control characters stripped, length bounded, empty → a placeholder.
 */
export function normalizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  const bounded = cleaned.slice(0, FILENAME_MAX);
  return bounded.length > 0 ? bounded : 'download';
}

/** How long collect waits for an in-flight download to settle. */
export const DOWNLOAD_SETTLE_TIMEOUT_MS = 30_000;

/** Stage one finished download into the owned attachment store. */
export async function stageDownload(input: {
  download: Download;
  ownerSubjectId: string;
  runId: string;
  attachments: OwnedAttachmentPort;
  maxBytes?: number;
  /** Bounded settle wait override (tests); default DOWNLOAD_SETTLE_TIMEOUT_MS. */
  settleTimeoutMs?: number;
}): Promise<DownloadOutcome> {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  // Playwright 1.64 has no state probe — failure() settles when the download
  // does, so we bound the wait and refuse honestly if it is still pending.
  const settle = await Promise.race([
    input.download.failure(),
    new Promise<'pending'>((resolve) =>
      setTimeout(
        () => resolve('pending'),
        input.settleTimeoutMs ?? DOWNLOAD_SETTLE_TIMEOUT_MS
      ).unref()
    )
  ]);
  if (settle === 'pending') return { outcome: 'pending' };
  if (settle !== null)
    return {
      outcome: 'refused',
      error: interactionError(
        'cleanup_failed',
        `download did not complete: ${settle.slice(0, 120)}`,
        false
      )
    };
  const filename = normalizeFilename(input.download.suggestedFilename());
  const staging = await mkdtemp(join(tmpdir(), 'keeco-browser-download-'));
  const target = join(staging, filename);
  try {
    const stream = await input.download.createReadStream();
    const digest = createHash('sha256');
    let size = 0;
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(target);
      stream.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > maxBytes) {
          stream.destroy();
          out.destroy();
          reject(new Error('下载超出大小预算。'));
          return;
        }
        digest.update(chunk);
        if (!out.write(chunk)) stream.pause();
      });
      out.on('drain', () => stream.resume());
      stream.on('end', () => {
        out.end(() => resolve());
      });
      stream.on('error', reject);
      out.on('error', reject);
    });
    const confirmed = await stat(target);
    if (confirmed.size !== size)
      return {
        outcome: 'refused',
        error: interactionError('cleanup_failed', 'staged size mismatch', false)
      };
    const finalDigest = `sha256:${digest.digest('hex')}`;
    const { readFile } = await import('node:fs/promises');
    const bytes = new Uint8Array(await readFile(target));
    const written = await input.attachments.write({
      ownerSubjectId: input.ownerSubjectId,
      runId: input.runId,
      mimeType: guessMimeType(filename),
      byteSize: size,
      digest: finalDigest,
      bytes
    });
    return {
      outcome: 'delivered',
      attachmentId: written.attachmentId,
      filename,
      digest: finalDigest,
      byteSize: size
    };
  } catch (error) {
    return {
      outcome: 'refused',
      error: interactionError(
        'result_too_large',
        `download refused: ${error instanceof Error ? error.message.slice(0, 120) : 'staging failed'}`,
        false
      )
    };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    await input.download.cancel().catch(() => undefined);
  }
}

/**
 * Stage an authorized attachment for one upload action. Cross-account and
 * unknown references refuse here (the port enforces ownership); the temp
 * file is removed when the action finishes — success or failure.
 */
export async function stageUpload(
  input: {
    attachmentId: string;
    asSubjectId: string;
    attachments: OwnedAttachmentPort;
  },
  body: (path: string, meta: { mimeType: string; digest: string }) => Promise<void>
): Promise<void | InteractionError> {
  const opened = await input.attachments.open({
    attachmentId: input.attachmentId,
    asSubjectId: input.asSubjectId
  });
  if ('refused' in opened)
    return interactionError(
      'capability_unavailable',
      `attachment ${input.attachmentId} ${opened.refused} for upload`,
      false
    );
  const staging = await mkdtemp(join(tmpdir(), 'keeco-browser-upload-'));
  const path = join(staging, 'upload.bin');
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, opened.bytes);
    await body(path, { mimeType: opened.mimeType, digest: opened.digest });
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

function guessMimeType(filename: string): string {
  const extension = filename.split('.').pop()?.toLowerCase() ?? '';
  const table: Record<string, string> = {
    txt: 'text/plain',
    html: 'text/html',
    json: 'application/json',
    csv: 'text/csv',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    zip: 'application/zip'
  };
  return table[extension] ?? 'application/octet-stream';
}

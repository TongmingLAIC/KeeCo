import { createHash } from 'node:crypto';
import type { DeliveryManifest, DeliveryTarget } from '@keeco/contracts';
import type { DeliveryChannel, ResourceAuthority } from './delivery.js';

/**
 * US11 production DeliveryChannels. Only channels whose external effect has
 * real backing in this deployment are composed; 'email' / 'publish' /
 * 'release' targets keep the honest no_channel refusal until a real SMTP or
 * publication integration exists — a missing channel is never faked as a
 * succeeded receipt.
 *
 * The export channel is real end to end: it reads every pinned item's bytes
 * from the resource authority (the same authority that verified the digests
 * at draft time), frames them into a deterministic bundle, re-hashes the
 * bundle, and uploads it through the artifact plane's staging→available
 * path. The artifact service's own digest check makes the upload
 * self-verifying; the deterministic idempotency key means a replay (or a
 * reconcile after a lost receipt) converges onto the SAME exported artifact
 * instead of producing a second one.
 */

/** Deterministic export bundle framing (v1). */
const BUNDLE_MAGIC = 'KEECO-EXPORT-1';

export interface ArtifactPutPort {
  retryRetiredPublication?(
    input: Parameters<ArtifactPutPort['put']>[0]
  ): ReturnType<ArtifactPutPort['put']>;
  put(input: {
    tenantId: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    createdBy: string;
    idempotencyKey?: string;
    expectedDigest?: string;
    recoveryPolicy?: 'retire-on-interruption';
  }): Promise<{ record: { id: string; digest: string; status: string } }>;
}

export interface ArtifactExportChannelOptions {
  readonly authority: ResourceAuthority;
  readonly artifacts: ArtifactPutPort;
  /** Max bytes across all items; default 256 MiB. */
  readonly maxBytes?: number;
}

const encoder = new TextEncoder();

function bundleHeader(target: DeliveryTarget, count: number): Uint8Array {
  return encoder.encode(`${BUNDLE_MAGIC}\n${target.kind}\n${target.targetId}\n${count}\n`);
}

function itemHeader(item: DeliveryManifest['items'][number], byteLength: number): Uint8Array {
  return encoder.encode(`${item.resourceId}\n${item.versionRef}\n${item.digest}\n${byteLength}\n`);
}

export function createArtifactExportChannel(
  options: ArtifactExportChannelOptions
): DeliveryChannel {
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  return {
    replaySafe: true,
    async deliver({ tenantId, target, items, actor, validate, retryRetired }) {
      try {
        const publish = async () => {
          await validate?.();
          // Read every pinned version from the authority and frame the bundle
          // in memory: the whole export must be verified before any byte is
          // staged, so a missing version fails without a partial artifact.
          const parts: Uint8Array[] = [bundleHeader(target, items.length)];
          let total = 0;
          for (const item of items) {
            const bytes = await options.authority.read({
              purpose: 'export',
              tenantId,
              ...(validate ? { validate } : {}),
              ...(actor ? { actor } : {}),
              resourceId: item.resourceId,
              versionRef: item.versionRef
            });
            const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
            if (digest !== item.digest) {
              return {
                outcome: 'failed' as const,
                evidenceRef: `digest_mismatch:${item.resourceId}@${item.versionRef}`
              };
            }
            total += bytes.byteLength;
            if (total > maxBytes) {
              return { outcome: 'failed' as const, evidenceRef: 'export_too_large' };
            }
            parts.push(itemHeader(item, bytes.byteLength), bytes);
          }
          const bundle = Buffer.concat(parts.map((part) => Buffer.from(part)));
          const bundleDigest = `sha256:${createHash('sha256').update(bundle).digest('hex')}`;
          const put =
            retryRetired && options.artifacts.retryRetiredPublication
              ? options.artifacts.retryRetiredPublication.bind(options.artifacts)
              : options.artifacts.put.bind(options.artifacts);
          const uploaded = await put({
            tenantId,
            recoveryPolicy: 'retire-on-interruption',
            name: `delivery-export-${target.targetId}.bundle`,
            mediaType: 'application/x-keeco-export',
            content: (async function* (): AsyncGenerator<Uint8Array> {
              yield bundle;
            })(),
            createdBy: actor?.id ?? 'service:delivery',
            // The artifact key is content-addressed by target + bundle digest —
            // NEVER by the calling actor or the caller's raw idempotency key.
            // A user-actor delivery that crashes and converges through the
            // recovery pump (a service actor, a different caller key) must land
            // on the SAME exported artifact, not fork a second one.
            idempotencyKey: `delivery-export:${target.targetId}:${bundleDigest.slice('sha256:'.length)}`,
            expectedDigest: bundleDigest
          });
          await validate?.();
          return {
            outcome: 'succeeded' as const,
            externalKey: uploaded.record.id,
            evidenceRef: uploaded.record.digest
          };
        };
        return await (options.authority.withExport
          ? options.authority.withExport(
              { tenantId, ...(actor ? { actor } : {}), items, ...(validate ? { validate } : {}) },
              publish
            )
          : publish());
      } catch (error) {
        return {
          outcome: 'unknown' as const,
          evidenceRef: error instanceof Error ? error.message : 'export failed'
        };
      }
    }
  };
}

import {
  ArtifactError,
  type ArtifactRecord,
  type OriginalFileAccess
} from '@keeco/artifacts/portable';
import { decodeBase64Text } from '@keeco/contracts/base64';
import {
  MOBILE_ATTACHMENT_CHUNK_BYTES,
  MOBILE_ATTACHMENT_MAX_BYTES
} from '@keeco/contracts/mobile-attachments';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { TrustedDeviceFacility } from '../src/trusted-device.js';
import type { DeviceBundleAdmission } from './trusted-device-bundles.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';

export interface MobileOriginalAccess extends OriginalFileAccess {
  retain(record: ArtifactRecord, id: number, index: number): Promise<string | null>;
}

function key(record: ArtifactRecord) {
  return sha256Hex(JSON.stringify([record.tenantId, record.createdBy, record.id, record.digest]));
}

function unavailable(): never {
  throw new ArtifactError('artifact_gone', '原文件暂时无法读取，请检查文件及读取授权。');
}

export function mobileOriginalAccess(
  device: TrustedDeviceFacility,
  resolve: () => Promise<TrustedLocalOwnerView | null>,
  admit: DeviceBundleAdmission,
  pinSession: () => () => boolean
): MobileOriginalAccess {
  const native = <T>(op: Parameters<TrustedDeviceFacility['call']>[0], input: unknown): T => {
    const result = JSON.parse(device.call(op, JSON.stringify(input)));
    if (result.error || !Object.hasOwn(result, 'value')) unavailable();
    return result.value as T;
  };
  const account = async (record: ArtifactRecord) => {
    const live = await resolve();
    if (
      live?.scope.status !== 'active' ||
      live.scope.tenantId !== record.tenantId ||
      live.scope.userId !== record.createdBy
    )
      unavailable();
    return live.ownerId;
  };
  return {
    async retain(record, id, index) {
      const current = pinSession();
      const accountScope = await account(record);
      if (!current()) unavailable();
      const locator = key(record);
      const held = native<boolean>('original.retain', { id, index, accountScope, locator });
      if (held === false) return null;
      if (held !== true) unavailable();
      return locator;
    },
    async read(record, locator, signal) {
      if (locator !== key(record)) unavailable();
      const current = pinSession();
      const accountScope = await account(record);
      const pin = await admit('file.pick').catch(unavailable);
      const check = async () => {
        signal?.throwIfAborted();
        if (
          (await pin().catch(unavailable)).ownerId !== accountScope ||
          (await account(record)) !== accountScope ||
          !current()
        )
          unavailable();
      };
      await check();
      const id = native<number>('original.open', { locator, accountScope });
      if (!Number.isSafeInteger(id) || id < 1) unavailable();
      try {
        const deadline = Date.now() + 30000;
        let size: number;
        for (;;) {
          signal?.throwIfAborted();
          if (!current()) unavailable();
          const result = native<{ status: string; sizeBytes?: number }>('poll', { id });
          if (result.status !== 'pending') {
            if (result.status !== 'completed') unavailable();
            if (
              typeof result.sizeBytes !== 'number' ||
              !Number.isSafeInteger(result.sizeBytes) ||
              result.sizeBytes < 1 ||
              result.sizeBytes > MOBILE_ATTACHMENT_MAX_BYTES
            )
              unavailable();
            size = result.sizeBytes;
            break;
          }
          if (Date.now() >= deadline) unavailable();
          await new Promise<void>((done) => setTimeout(done, 40));
        }
        await check();
        const bytes = new Uint8Array(size);
        for (let offset = 0; offset < bytes.length;) {
          signal?.throwIfAborted();
          const part = decodeBase64Text(native<string>('read', { id, offset }));
          if (
            !part.length ||
            part.length > MOBILE_ATTACHMENT_CHUNK_BYTES ||
            part.length > bytes.length - offset
          )
            unavailable();
          bytes.set(part, offset);
          offset += part.length;
        }
        await check();
        return bytes;
      } finally {
        native('release', { id });
      }
    },
    async release(record, locator) {
      if (locator !== key(record)) unavailable();
      native('original.release', { locator });
    }
  };
}

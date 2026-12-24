import { inflateSync } from 'fflate';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { installDocumentResourceBudget, DocumentResourceError } from '@keeco/document/portable';
import { officeThemePackage, OFFICE_THEME_IDS, parseZip, OfficeError } from '@keeco/office-kernel';
import { installOfficePlatform, runOfficeCompute, type ComputeJob } from '@keeco/office/portable';

const FILE_BYTES = 16 * 1024 * 1024;
const EXPANDED_BYTES = 32 * 1024 * 1024;
/** Native host capacity. These are admission budgets, not document format limits. */
export function installMobileOfficeFacilities(inspectImage?: (json: string) => string) {
  installDocumentResourceBudget((amplification) => Math.floor(EXPANDED_BYTES / amplification));
  const inflate = (data: Uint8Array, maxBytes: number, expectedBytes?: number): Uint8Array => {
    if (
      !Number.isSafeInteger(expectedBytes) ||
      expectedBytes! < 0 ||
      expectedBytes! > Math.min(maxBytes, EXPANDED_BYTES)
    )
      throw new DocumentResourceError(
        'document_invalid',
        '解压内容超过手机处理预算，请缩小文件后重试。'
      );
    // One extra byte detects a dishonest ZIP length without unbounded allocation.
    const decoded = inflateSync(data, { out: new Uint8Array(expectedBytes! + 1) });
    if (decoded.length !== expectedBytes)
      throw new OfficeError('packageRejected', 'ZIP 长度校验失败。');
    return decoded;
  };
  installOfficePlatform({
    now: () => Date.now(),
    host: {
      sha256: sha256BytesHex,
      inflate(data, method, expected) {
        if (method !== 8) throw new OfficeError('packageRejected', '不支持此压缩格式。');
        return inflate(data, EXPANDED_BYTES, expected);
      }
    },
    inflate,
    theme(id) {
      const theme = OFFICE_THEME_IDS.find((value) => value === id);
      if (!theme) throw new OfficeError('operationInvalid', '未找到文档主题。');
      return officeThemePackage(theme);
    },
    validateImage(bytes) {
      if (!inspectImage || bytes.length > 4 * 1024 * 1024)
        throw new DocumentResourceError('document_invalid', '图片超过手机处理预算。');
      const reply: unknown = JSON.parse(
        inspectImage(JSON.stringify({ data: encodeBase64Text(bytes) }))
      );
      const value = reply && typeof reply === 'object' && 'value' in reply ? reply.value : null;
      if (
        !value ||
        typeof value !== 'object' ||
        !('format' in value) ||
        !('width' in value) ||
        !('height' in value) ||
        (value.format !== 'png' && value.format !== 'jpeg') ||
        typeof value.width !== 'number' ||
        typeof value.height !== 'number' ||
        value.width <= 0 ||
        value.height <= 0 ||
        value.width * value.height > 16_000_000
      )
        throw new OfficeError('packageRejected', '图片无法解码。');
      return { format: value.format, width: value.width, height: value.height };
    }
  });
}

/** Serial scheduling of the shared dispatcher in the trusted native realm.
 * No polling, speculative preview or duplicate model loop. Lifecycle gets a turn
 * before/after each bounded compute; synchronous parsing itself is not preemptible. */
export function mobileOfficeComputeFactory() {
  let tail: Promise<unknown> = Promise.resolve();
  let admitted = 0;
  return () => {
    let closed = false;
    const active = new Set<Promise<unknown>>();
    return {
      run<T>(job: ComputeJob, signal?: AbortSignal): Promise<T> {
        if (closed || admitted >= 4) return Promise.reject(new Error('Office 正忙，请稍后重试。'));
        const started = Date.now();
        admitted++;
        const work = tail
          .catch(() => {})
          .then(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            signal?.throwIfAborted();
            if (closed || Date.now() - started > 30_000)
              throw new Error('Office 操作已过期，请重试。');
            if (job.content) {
              if (job.content.length > FILE_BYTES)
                throw new DocumentResourceError('document_invalid', '文件超过手机处理预算。');
              if (job.content[0] === 0x50 && job.content[1] === 0x4b) {
                const archive = parseZip(job.content);
                if (
                  archive.entries.length > 2000 ||
                  archive.entries.reduce((sum, entry) => sum + entry.uncompressedSize, 0) >
                    EXPANDED_BYTES
                )
                  throw new DocumentResourceError(
                    'document_invalid',
                    '文件展开后超过手机处理预算。'
                  );
              }
            }
            const result = await runOfficeCompute(job);
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            signal?.throwIfAborted();
            if (closed || Date.now() - started > 30_000)
              throw new Error('Office 操作已过期，请重试。');
            return result as T;
          });
        tail = work;
        active.add(work);
        void work.then(
          () => {
            admitted--;
            active.delete(work);
          },
          () => {
            admitted--;
            active.delete(work);
          }
        );
        return work;
      },
      async dispose() {
        closed = true;
        await Promise.allSettled([...active]);
      }
    };
  };
}

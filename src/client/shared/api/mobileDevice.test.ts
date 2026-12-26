import { afterEach, expect, it, vi } from 'vitest';
import type { MobileNativeRequestEnvelope } from '@keeco/contracts/mobile-native-bridge';
import {
  describeMobileDevice,
  deviceErrorMessage,
  importMobileFileCopy,
  performMobileDeviceAction,
  readDeviceImagePreview,
  readDeviceFile,
  updateDeviceFile,
  waitForMobileForeground
} from './mobileDevice';
import { markSessionAbsent } from './session';
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ['file.pick', 'file_original_unavailable', '无法持续读取原件，请重新选择文件或选择导入副本'],
  ['print.jobs', 'print_failed', '打印任务状态'],
  ['print.cancel', 'print_unavailable', '打印任务不可用'],
  ['print.pdf', 'print_failed', '提交失败'],
  ['downloads.start', 'download_invalid_source', 'HTTPS 直链'],
  ['downloads.start', 'download_limit', '任务已达上限'],
  ['downloads.start', 'download_schedule_failed', '安排下载'],
  ['downloads.cancel', 'download_unavailable', '本账户'],
  ['downloads.list', 'job_session_expired', '核对当前账户']
] as const)('explains %s failures without exposing job data (%s)', (action, code, hint) => {
  expect(deviceErrorMessage(code, action)).toContain(hint);
});
it('parks without timers while hidden and resumes only on visibility change', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const settled = vi.fn();
  const timer = vi.spyOn(window, 'setTimeout');
  const promise = waitForMobileForeground().then(settled);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(timer).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await promise;
  expect(settled).toHaveBeenCalledOnce();
});
it('cancels a parked operation and removes the visibility listener', async () => {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const remove = vi.spyOn(document, 'removeEventListener');
  const controller = new AbortController();
  const promise = waitForMobileForeground(controller.signal);
  controller.abort(new Error('cancelled'));
  await expect(promise).rejects.toThrow('cancelled');
  expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
});

it.each([
  ['file.pick', 'file_unavailable_or_too_large'],
  ['media.pick', 'media_unavailable_or_too_large'],
  ['share.receive', 'share_failed'],
  ['share.receive', 'share_unavailable']
] as const)('explains the count and combined size limits for %s (%s)', (action, code) => {
  expect(deviceErrorMessage(code, action)).toContain('8 个文件，合计不超过 16 MiB');
  expect(deviceErrorMessage(code, 'camera.capture')).not.toContain('8 个文件');
});

it('distinguishes plugin failures from generic device and permission errors', () => {
  expect(deviceErrorMessage('nfc_timeout', 'nfcTag.write')).toContain('检测超时');
  expect(deviceErrorMessage('nfc_timeout', 'nfc.read')).toContain('读取超时');
  expect(deviceErrorMessage('write_unverified', 'event.delete')).toContain('日程是否已删除');
  expect(deviceErrorMessage('write_unverified', 'contact.delete')).toContain('联系人是否已删除');
  expect(deviceErrorMessage('permission_denied', 'access.select')).toContain('授权已变化');
  expect(deviceErrorMessage('permission_denied', 'camera.capture')).toContain('所需系统权限');
  expect(deviceErrorMessage('__proto__', 'file.pick')).toBe('手机操作未完成，请重试。');
});

it('names a native bridge failure in the UI language instead of its English detail', async () => {
  vi.stubGlobal('__keecoNativeBridge', {
    async request({ protocol, key }: MobileNativeRequestEnvelope) {
      return {
        kind: 'failure',
        protocol,
        key,
        failure: {
          code: 'mobile_bridge_transport_failed',
          detail: 'the native carrier failed to answer the request'
        }
      };
    }
  });
  const error = await performMobileDeviceAction('file.pick', {}).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain('native carrier');
  expect((error as Error).message).not.toContain('mobile_bridge_');
  expect((error as Error).message).toContain('暂时无法完成操作');
});

it('names an account change during a passive read in the UI language', async () => {
  const id = '019a0000-0000-7000-8000-000000000001';
  vi.stubGlobal('__keecoNativeBridge', {
    async request({ protocol, key, operation }: MobileNativeRequestEnvelope) {
      if (operation === 'device.start') {
        markSessionAbsent();
        return { kind: 'result', protocol, key, result: { id } };
      }
      if (operation === 'device.poll')
        return { kind: 'result', protocol, key, result: { status: 'completed', data: {} } };
      return { kind: 'result', protocol, key, result: {} };
    }
  });
  const error = await performMobileDeviceAction('access.read', {}).catch((cause: unknown) => cause);
  expect((error as Error).message).toBe('账号已切换，请重新操作。');
  expect((error as Error).message).not.toContain('device_account_changed');
});

it('names a failed host handshake in the UI language', async () => {
  vi.stubGlobal('__keecoNativeBridge', {
    async request({ protocol, key }: MobileNativeRequestEnvelope) {
      return {
        kind: 'failure',
        protocol,
        key,
        failure: { code: 'mobile_bridge_transport_failed', detail: 'the native carrier failed' }
      };
    }
  });
  const error = await describeMobileDevice().catch((cause: unknown) => cause);
  expect((error as Error).message).not.toContain('native carrier');
  expect((error as Error).message).not.toContain('mobile_bridge_');
});

it('reports a partial export only for the batch whose count was verified', () => {
  const data = { total: 2, exported: 1 };
  const report = (additionalAttachmentIds: string[]) =>
    deviceErrorMessage('file_export_incomplete', 'files.export', {
      input: { additionalAttachmentIds },
      data
    });
  expect(report(['second'])).toContain('已确认导出 1 个');
  expect(report(['second', 'third'])).toContain('无法确认');
});

const id = '019a0000-0000-7000-8000-000000000001';
const part = {
  name: '松柏.jpg',
  mediaType: 'image/jpeg',
  sizeBytes: 2,
  offset: 0,
  nextOffset: 2,
  data: '/9g=',
  done: true
};
function previewDevice(poll: () => unknown) {
  const calls: unknown[] = [];
  vi.stubGlobal('__keecoNativeBridge', {
    async request({ protocol, key, operation, payload }: MobileNativeRequestEnvelope) {
      calls.push([operation, payload]);
      const result =
        operation === 'device.start' ? { id } : operation === 'device.poll' ? poll() : {};
      return { kind: 'result', protocol, key, result };
    }
  });
  return calls;
}
const photo = (signal = new AbortController().signal) =>
  readDeviceImagePreview('photo.fetch', { ref: 'photo-a' }, signal);

it('requests original access by default and marks only explicit copy imports', async () => {
  const calls = previewDevice(() => ({ status: 'cancelled' }));
  const signal = new AbortController().signal;
  await performMobileDeviceAction('file.pick', {}, signal);
  await importMobileFileCopy(signal);
  expect(calls[0]).toEqual(['device.start', { action: 'file.pick', input: {} }]);
  expect(calls[3]).toEqual(['device.start', { action: 'file.pick', input: {}, importCopy: true }]);
});

it('reads original folder files and sends a revision-bound edit without creating an attachment', async () => {
  const input = { ref: 'granted-folder', path: 'notes.txt' };
  const digest = 'a'.repeat(64);
  const updated = 'b'.repeat(64);
  const signal = new AbortController().signal;
  const file = {
    name: 'notes.txt',
    mediaType: 'text/plain',
    sizeBytes: 0,
    data: '',
    offset: 0,
    nextOffset: 0,
    done: true,
    digest,
    writable: true,
    canOpen: false
  };
  const calls = previewDevice(
    vi
      .fn()
      .mockReturnValueOnce({ status: 'completed', file })
      .mockReturnValueOnce({ status: 'completed', digest: updated })
      .mockReturnValueOnce({ status: 'failed', code: 'target_changed' })
  );
  const original = await readDeviceFile(input, signal);
  expect(original.blob.size).toBe(0);
  const edit = { mode: 'replace' as const, text: '保存原件', expectedDigest: original.digest };
  await expect(updateDeviceFile(input, edit, signal)).resolves.toBe(updated);
  await expect(updateDeviceFile(input, edit, signal)).rejects.toMatchObject({ status: 409 });
  expect(calls.slice(0, 6)).toEqual([
    ['device.start', { action: 'folder.fetch', input, file: { mode: 'read' } }],
    ['device.poll', { id, offset: 0 }],
    ['device.cancel', { id }],
    ['device.start', { action: 'folder.fetch', input, file: edit }],
    ['device.poll', { id }],
    ['device.cancel', { id }]
  ]);
});

it('reads a granted image in order without importing it into the file library', async () => {
  const input = { ref: 'folder-a', path: '相册/松柏.jpg' };
  const calls = previewDevice(
    vi
      .fn()
      .mockReturnValueOnce({ status: 'pending' })
      .mockReturnValueOnce({
        status: 'completed',
        preview: { ...part, nextOffset: 1, data: '/w==', done: false }
      })
      .mockReturnValueOnce({ status: 'completed', preview: { ...part, offset: 1, data: '2A==' } })
  );
  const blob = await readDeviceImagePreview('folder.fetch', input, new AbortController().signal);
  expect(blob.type).toBe('image/jpeg');
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([255, 216]));
  expect(calls).toEqual([
    ['device.start', { action: 'folder.fetch', input, preview: true }],
    ['device.poll', { id, offset: 0 }],
    ['device.poll', { id, offset: 0 }],
    ['device.poll', { id, offset: 1 }],
    ['device.cancel', { id }]
  ]);
});

it.each([
  { status: 'completed', attachmentId: id },
  { status: 'completed', preview: { ...part, mediaType: 'text/html' } },
  { status: 'completed', preview: { ...part, sizeBytes: 16 * 1024 * 1024 + 1 } },
  { status: 'completed', preview: { ...part, offset: 1 } },
  { status: 'completed', preview: { ...part, data: '/9g=!' } },
  { status: 'completed', preview: { ...part, data: '/w==' } },
  { status: 'cancelled' },
  { status: 'failed', code: 'permission_denied' }
])('closes refused or incomplete preview %# without a regular fetch', async (reply) => {
  const calls = previewDevice(() => reply);
  await expect(photo()).rejects.toThrow();
  expect(calls).toEqual([
    ['device.start', { action: 'photo.fetch', input: { ref: 'photo-a' }, preview: true }],
    ['device.poll', { id, offset: 0 }],
    ['device.cancel', { id }]
  ]);
});

it('discards active and queued previews across account changes', async () => {
  const calls = previewDevice(() => {
    markSessionAbsent();
    return { status: 'completed', preview: part };
  });
  const results = await Promise.allSettled([photo(), photo()]);
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
  expect(calls).toHaveLength(3);
  expect(calls.at(-1)).toEqual(['device.cancel', { id }]);
});

it('releases an in-flight preview on abort and leaves the next request usable', async () => {
  const control = new AbortController();
  const calls = previewDevice(() => {
    control.abort();
    return { status: 'completed', preview: part };
  });
  await expect(photo(control.signal)).rejects.toThrow();
  expect(calls.at(-1)).toEqual(['device.cancel', { id }]);
  await expect(photo()).resolves.toMatchObject({ type: 'image/jpeg', size: 2 });
});

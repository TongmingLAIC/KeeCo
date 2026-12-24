import { afterEach, expect, it, vi } from 'vitest';
import { deviceErrorMessage, waitForMobileForeground } from './mobileDevice';
afterEach(() => vi.restoreAllMocks());

it.each([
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

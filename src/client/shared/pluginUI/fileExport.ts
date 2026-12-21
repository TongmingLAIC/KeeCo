import { mobileFileExportProgress } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function exportSummary(status: unknown, data: unknown, expected?: number) {
  const result = mobileFileExportProgress.safeParse(data);
  if (result.success && (expected === undefined || result.data.total === expected)) {
    const { exported, total } = result.data;
    if (status === 'completed' && exported === total)
      return copy('已导出 {{count}} 个附件', { count: exported });
    if (status === 'failed' && exported > 0 && exported < total)
      return copy(
        '共 {{total}} 个附件，已确认导出 {{exported}} 个。请先核对目标文件夹，避免重复保存。',
        { total, exported }
      );
  }
  return copy('无法确认全部附件是否已导出。请先核对目标文件夹，避免重复保存。');
}

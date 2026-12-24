import { healthUnit } from './units.js';
import { type MobileDeviceResult } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, untrusted } from '../define.js';
const healthGuide = `startAt 和 endAt 需包含时区，最多 7 天。缺少 value 表示无可见数据，不推断授权状态。仅在本人明确要求数据来源时传 includeSources:true，最多提供 12 个可见名称或包名，sourcesTruncated 或缺少来源时不推断来源。由本人在手机上核对。${untrusted}`;
function verifyHealth(
  result: Readonly<MobileDeviceResult>,
  scope: Readonly<Record<string, unknown>> | undefined
) {
  if (result.status === 'opened') throw new Error('device_invalid_result');
  const { data } = result;
  if (!data || !('unit' in data)) return;
  if (
    !scope ||
    data.unit !== healthUnit(scope.kind ?? 'steps') ||
    ((data.sources || data.sourcesTruncated) && scope.includeSources !== true)
  )
    throw new Error('device_invalid_result');
  // Neither health values nor the identities of source apps belong in the audit log.
  const hasReading = data.value !== undefined;
  return {
    hasReading,
    ...(scope.includeSources === true && hasReading
      ? { sourceCount: data.sources?.length ?? 0, sourcesTruncated: data.sourcesTruncated === true }
      : {})
  };
}
export default {
  actions: {
    'health.summary': {
      guide: `查询平均心率、最近体重、睡眠或运动分钟数中的一项。${healthGuide}`,
      nativeTimeWindow: true,
      verify: verifyHealth
    },
    'health.steps': {
      guide: `按指定时段查询系统健康服务合并的总步数，不能将来源相加或使用开机累计值代替。value 为 0 才能报告零步。${healthGuide}`,
      nativeTimeWindow: true,
      verify: verifyHealth
    }
  }
} satisfies DevicePlugin;

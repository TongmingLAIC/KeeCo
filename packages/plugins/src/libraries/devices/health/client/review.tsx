import { healthMetricLabel } from './HealthMetrics';
import {
  mobileDeviceActions,
  mobileDeviceValues,
  mobileDeviceLabels
} from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { type Review, type Reviews } from '../../client/core';

const health: NonNullable<Review['describe']> = (tool, input) => {
  const key = tool === 'device.health.steps' ? 'health.steps' : 'health.summary';
  const action = interfaceCopy(mobileDeviceLabels[key]);
  const result = mobileDeviceActions[key].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const { startAt, endAt, includeSources } = result.data;
  const metric = healthMetricLabel('kind' in result.data ? result.data.kind : 'steps');
  if (!metric) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('在手机上核对'),
      fields: [
        { label: interfaceCopy('指标'), value: interfaceCopy(metric) },
        { label: interfaceCopy('开始时间'), value: formatFullDateTime(startAt) },
        { label: interfaceCopy('结束时间'), value: formatFullDateTime(endAt) },
        {
          label: interfaceCopy('数据来源'),
          value: interfaceCopy(includeSources ? '包含来源名称或应用包名，最多 12 个' : '不包含')
        }
      ],
      hint: interfaceCopy(
        includeSources
          ? '汇总和可见来源可能提供给本次任务与获准使用的模型。请在手机上核对。'
          : '汇总结果可能提供给本次任务与获准使用的模型。不提供单条记录。'
      )
    }
  };
};
const healthResult: NonNullable<Review['outcome']> = (tool, result) => {
  if (result.status !== 'completed') return;
  const health = mobileDeviceValues[
    tool === 'device.health.steps' ? 'health.steps' : 'health.summary'
  ].safeParse('data' in result ? result.data : undefined);
  if (!health.success) return interfaceCopy('无法核实本次查询结果。');
  if (health.data.value === undefined) return interfaceCopy('本次没有可见数据，无法判断授权状态');
  if (health.data.sourcesTruncated) return interfaceCopy('已读取汇总，系统未提供完整来源');
  if (health.data.sources) return interfaceCopy('已读取汇总和可见来源');
  return interfaceCopy('已读取汇总');
};
export default {
  'health.summary': { describe: health, outcome: healthResult, completed: '已查询健康数据摘要' },
  'health.steps': { describe: health, outcome: healthResult, completed: '已查询健康步数' }
} satisfies Reviews;

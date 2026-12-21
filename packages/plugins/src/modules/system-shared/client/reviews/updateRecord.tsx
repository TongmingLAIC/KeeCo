import { mobileDeviceActions, mobileDeviceLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { type Review } from './core';

export const updateRecord: NonNullable<Review['describe']> = (tool, input) => {
  const calendar = tool === 'device.event.update';
  const operation = calendar ? 'event.update' : 'contact.update';
  const action = interfaceCopy(mobileDeviceLabels[operation]);
  const parsed = mobileDeviceActions[operation].safeParse(input);
  if (!parsed.success) return { action, unavailable: true };
  const fields: { label: string; value: string }[] = [];
  const labels: Record<string, string> = {
    title: '标题',
    startAt: '开始时间',
    endAt: '结束时间',
    location: '地点',
    notes: '备注',
    organization: '单位',
    addPhoneNumber: '新增号码',
    addEmailAddress: '新增邮箱'
  };
  for (const [key, value] of Object.entries(parsed.data)) {
    if (key === 'ref' || value === undefined) continue;
    fields.push({
      label: interfaceCopy(labels[key]!),
      value:
        key === 'startAt' || key === 'endAt'
          ? formatFullDateTime(value)
          : value || interfaceCopy('清空')
    });
  }
  return {
    action,
    device: {
      icon: calendar ? 'calendar' : 'mobile',
      fields,
      confirmLabel: interfaceCopy('在手机上核对'),
      hint: interfaceCopy(
        calendar
          ? '在手机上核对原日程和变更内容，确认后保存到系统日历。'
          : '在手机上核对原联系人和变更内容，确认后保存到系统通讯录。'
      )
    }
  };
};

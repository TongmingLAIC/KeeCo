import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  type Review,
  type Reviews,
  queryReview,
  maskNumber,
  direct,
  chosen
} from '../../client/core';
import { updateRecord } from '../../client/updateRecord';

const pickContact: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('选择联系人');
  if (!mobileDeviceActions['contact.pick'].safeParse(input).success)
    return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'profile',
      confirmLabel: action,
      fields: [
        { label: interfaceCopy('操作'), value: interfaceCopy('选择一个电话号码') },
        { label: interfaceCopy('可见内容'), value: interfaceCopy('所选姓名与号码') }
      ],
      hint: interfaceCopy('只会将你选中的姓名与号码提供给当前任务。')
    }
  };
};
const contacts: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('查看通讯录');
  const result = mobileDeviceActions['contacts.read'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const { name, phoneNumber } = result.data;
  return {
    action,
    device: {
      icon: 'profile',
      fields: [
        { label: interfaceCopy('范围'), value: interfaceCopy('仅限你允许访问的联系人') },
        ...(name ? [{ label: interfaceCopy('筛选姓名'), value: name }] : []),
        ...(phoneNumber
          ? [
              {
                label: interfaceCopy('筛选号码'),
                value: phoneNumber,
                masked: maskNumber(phoneNumber)
              }
            ]
          : []),
        {
          returnedData: true,
          label: interfaceCopy('可见内容'),
          value: interfaceCopy('姓名、单位、电话和邮箱')
        }
      ],
      ...queryReview()
    }
  };
};
const createContact: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('新建联系人');
  const result = mobileDeviceActions['contact.create'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const contact = result.data;
  return {
    action,
    device: {
      icon: 'profile',
      message: contact.name,
      fields: [
        ...(contact.organization
          ? [{ label: interfaceCopy('单位'), value: contact.organization }]
          : []),
        ...(contact.phoneNumbers ?? []).map((value) => ({
          label: interfaceCopy('电话'),
          value
        })),
        ...(contact.emailAddresses ?? []).map((value) => ({
          label: interfaceCopy('邮箱'),
          value
        }))
      ],
      hint: direct()
    }
  };
};
export default {
  'contact.pick': {
    permission: { title: '系统通讯录', confirm: '打开通讯录' },
    describe: pickContact,
    adjust: (device) => {
      device.fields.unshift({
        label: interfaceCopy('数据来源'),
        value: interfaceCopy('系统通讯录')
      });
    },
    completed: '已选择联系人'
  },
  'contacts.read': {
    permission: { title: '系统通讯录' },
    describe: contacts,
    completed: '已读取联系人'
  },
  'contact.update': {
    permission: { title: '系统通讯录', confirm: '在手机上核对' },
    describe: updateRecord,
    unavailable: '请在系统通讯录中核对联系人是否可编辑，号码或邮箱是否已存在。',
    completed: '联系人已更新'
  },
  'contact.create': { describe: createContact, completed: '联系人已新建' },
  'contact.delete': {
    describe: chosen('contact.delete', '删除联系人', 'profile', '你在手机上确认的那一位联系人'),
    completed: '联系人已删除'
  }
} satisfies Reviews;

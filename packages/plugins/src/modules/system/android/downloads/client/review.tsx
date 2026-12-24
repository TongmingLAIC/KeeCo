import { mobileDeviceLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { downloadPreview } from '../../../../../libraries/devices/downloads/client/preview';
import {
  type Review,
  type Reviews,
  standard,
  jobResult
} from '../../../../../libraries/devices/client/core';

const download: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy(mobileDeviceLabels['downloads.start']);
  const file = downloadPreview(input);
  if (!file) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      fields: [
        { label: interfaceCopy('来源网站'), value: file.origin },
        { label: interfaceCopy('文件名'), value: file.name },
        { label: interfaceCopy('保存位置'), value: interfaceCopy('系统下载目录 / KeeCo') },
        { label: interfaceCopy('文件大小上限'), value: '128 MiB' }
      ],
      confirmLabel: interfaceCopy('在手机上核对'),
      hint: interfaceCopy(
        '请在手机上核对完整链接。仅支持公开 HTTPS 直链。后台下载可能使用移动数据，其他有权访问下载目录的应用也可以读取文件。'
      )
    }
  };
};
export default {
  'downloads.start': { describe: download, outcome: jobResult, completed: '已提交下载任务' },
  'downloads.save': {
    describe: standard(
      'downloads.save',
      '将附件副本存到手机的下载目录。其他有权访问该目录的应用也可以读取。'
    ),
    outcome: jobResult,
    completed: '附件已保存到系统下载目录'
  },
  'downloads.open': {
    describe: standard(
      'downloads.open',
      '打开系统下载界面，KeeCo 不会读取下载历史。',
      '打开下载目录'
    ),
    outcome: jobResult,
    opened: '已打开系统下载界面'
  },
  'downloads.list': {
    describe: standard(
      'downloads.list',
      '只查询本账户在此设备上发起的下载，不读取其他下载记录或文件内容。',
      '允许本次查询'
    ),
    outcome: jobResult,
    completed: '已查询下载任务'
  },
  'downloads.cancel': {
    describe: standard(
      'downloads.cancel',
      '请在手机上核对要取消的下载。取消不会删除已经下载完成的文件。'
    ),
    cancelled: '未提交取消请求',
    outcome: jobResult,
    completed: '取消结果待核对'
  }
} satisfies Reviews;

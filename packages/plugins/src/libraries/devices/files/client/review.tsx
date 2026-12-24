import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { exportSummary } from '@keeco/shared/pluginUI/fileExport';
import { type Review, type Reviews, attachments, chosen, plain } from '../../client/core';
import { pick } from '../../client/pick';

const revokeFolder: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('撤回文件夹授权');
  if (!mobileDeviceActions['folder.revoke'].safeParse(input).success)
    return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('确认撤回'),
      fields: [{ label: interfaceCopy('对象'), value: interfaceCopy('一个已授权的文件夹') }],
      hint: interfaceCopy('确认后，KeeCo 将失去对该文件夹的访问权限，文件不会被删除。')
    }
  };
};
export default {
  'files.export': {
    describe: attachments(
      'files.export',
      '批量导出附件',
      '多个文件',
      '选择保存位置',
      '合计不超过 16 MiB。请在手机上核对附件并选择保存位置。仅保存副本，不保留文件夹授权。'
    ),
    outcome: (_tool, result) =>
      result.status === 'completed' ||
      (result.status === 'failed' && result.code === 'file_export_incomplete')
        ? exportSummary(result.status, result.data)
        : undefined,
    completed: '附件已导出'
  },
  'file.export': {
    describe: attachments(
      'file.export',
      '导出文件',
      '1 个文件',
      '选择保存位置',
      '请在系统文件选择器中核对文件名，选择保存位置后再保存。'
    ),
    completed: '文件已导出'
  },
  'file.pick': { describe: pick, completed: '所选文件已添加为附件' },
  'folder.grant': {
    describe: chosen('folder.grant', '选择可访问的文件夹', 'mobile', '你在系统界面里选的文件夹'),
    adjust: (device) => {
      device.fields = [
        { label: interfaceCopy('选择方式'), value: interfaceCopy('系统文件选择器') },
        { label: interfaceCopy('访问范围'), value: interfaceCopy('选中的文件夹') },
        { label: interfaceCopy('可用操作'), value: interfaceCopy('列出文件、取用资料') }
      ];
      device.hint = interfaceCopy(
        '只选择本次任务所需的文件夹。你可以随时撤回授权，每次列出或取用文件都需要在手机上确认。'
      );
    },
    completed: '文件夹已授权'
  },
  'folder.revoke': { describe: revokeFolder, completed: '文件夹授权已撤回' },
  'folders.read': {
    describe: plain('folders.read', '读取已授权的文件夹', 'mobile', '已授权文件夹的名称'),
    completed: '已读取文件夹列表'
  },
  'folder.list': {
    describe: plain('folder.list', '列出文件夹内容', 'mobile', '文件的名称、大小和修改时间'),
    completed: '已列出文件夹内容'
  },
  'folder.fetch': {
    describe: plain('folder.fetch', '取用文件夹里的文件', 'mobile', '你在手机上确认的那个文件'),
    completed: '已取用文件'
  }
} satisfies Reviews;

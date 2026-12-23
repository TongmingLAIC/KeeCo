import { type Reviews, attachments, jobResult } from '../../client/core';

export default {
  'print.pdf': {
    describe: attachments(
      'print.pdf',
      '打印 PDF',
      '1 个 PDF 文件',
      '打开打印面板',
      '请预览文件并在系统打印面板中选择打印机和份数。'
    ),
    outcome: jobResult,
    opened: '已打开打印面板，请核对打印状态',
    completed: '已提交打印任务'
  }
} satisfies Reviews;

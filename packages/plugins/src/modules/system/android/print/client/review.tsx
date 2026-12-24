import { type Reviews, standard, jobResult } from '../../../../../libraries/devices/client/core';
import common from '../../../../../libraries/devices/print/client/review';
export default {
  ...common,
  'print.jobs': {
    describe: standard(
      'print.jobs',
      '只查询本账户在此设备上提交的打印任务，不读取文档内容。',
      '允许本次查询'
    ),
    outcome: jobResult,
    completed: '已查询打印任务'
  },
  'print.cancel': {
    describe: standard(
      'print.cancel',
      '请在手机上核对打印任务。提出取消后，打印机仍可能继续打印。'
    ),
    cancelled: '未提交取消请求',
    outcome: jobResult,
    completed: '取消结果待核对'
  }
} satisfies Reviews;

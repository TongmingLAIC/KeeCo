import { type Reviews, plain } from '../../client/core';

export default {
  'wifi.read': {
    describe: plain(
      'wifi.read',
      '检查 Wi-Fi 连接与可见名称',
      'mobile',
      'Wi-Fi 状态和系统允许读取的网络名称'
    ),
    completed: '已检查 Wi-Fi 状态'
  }
} satisfies Reviews;

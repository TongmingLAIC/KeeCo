import { type DevicePlugin, confirmed, untrusted } from '../../../../libraries/devices/define.js';
import { downloadTools } from './discovery.js';
export default {
  discovery: { kind: 'job', status: 'downloads.list', match: downloadTools },
  actions: {
    'downloads.start': {
      revoke: 'downloads',
      requiresCompletion: true,
      guide: `将用户指定的公开 HTTPS 直链下载到系统下载目录。仅接受无凭据、无查询参数、无跳转的公开网址和单个文件名，最大 128 MiB。由本人在设备上核对。返回 ref 和状态，仅确认任务已提交，之后用 downloads.list 查询。不要自动重提。${confirmed}`
    },
    'downloads.list': {
      requiresCompletion: true,
      guide: `仅查询本机当前账号经 KeeCo 提交的下载。给出 ref 查询单项，否则返回最近最多 50 项。已排队不代表已保存。receivedBytes 表示已接收字节，totalBytes 可能未知。${untrusted}`
    },
    'downloads.cancel': {
      requiresCompletion: true,
      guide:
        '仅用本机本账号的下载任务 ref。由本人在手机上核对目标。cancel_requested 表示已请求，之后可用 downloads.list 核实。不会删除已完成的文件。'
    },
    'downloads.save': {
      guide: '用户核对后将一个已授权附件保存到系统下载目录。只接受附件编号，不能下载网址。'
    },
    'downloads.open': {
      completedAs: 'opened',
      guide: '请求打开手机的系统下载界面。不会读取其中的内容或下载历史。'
    }
  }
} satisfies DevicePlugin;

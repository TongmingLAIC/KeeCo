import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    download_save_failed: '无法保存到下载目录，请检查设备存储空间',
    download_unavailable: '下载任务不可用，请重新查看本账户的下载任务',
    download_invalid_source: '请使用不含登录信息和查询参数的公开 HTTPS 直链，不支持跳转。',
    download_schedule_failed: '系统未能安排下载，请稍后重试。',
    download_limit: '下载任务已达上限，请等待现有任务结束。'
  }
} satisfies DeviceFailures;

import type { Copy } from '@keeco/plugin-platform/composition/portable';
export * from '@keeco/plugin-platform/composition/portable';

export const text = (zh: string, en: string): Copy => ({ 'zh-CN': zh, en });
export const summary = (...parts: (Copy | false)[]) => {
  const active = parts.filter((value): value is Copy => !!value);
  if (!active.length)
    return {
      summary: text(
        '查看本机可用的操作和所需权限。',
        'Review the operations and permissions available on this device.'
      )
    };
  return {
    summary: text(active.map((p) => p['zh-CN']).join(''), active.map((p) => p.en).join(' '))
  };
};

export const paged =
  '按用户目标决定需要读多少，结果足够就停止。若还需要更多，保持查询条件不变，使用上次返回的 cursor 继续，无需请用户逐页决定。limit 只控制单页大小，最多100条。';
export const confirmed =
  '仅在影响操作的关键信息不清楚时追问。由手机核对本次请求并处理系统授权，无需在对话中重复征求同意。permission_denied 时请用户检查系统设置。取消和失败不得自动重试。';

export const bounded = (page: string, initial: string) =>
  `用户在“${page}”插件页面上设定了读取范围，${initial}，范围之外的读不到；需要更大的范围时请用户到那个页面调整，不得声称没有更多数据。`;

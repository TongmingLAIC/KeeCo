import type { AgendaSource } from '@keeco/contracts';

/** Keep actionable categories without persisting provider payloads or credentials. */
export function agendaSyncFailure(cause: unknown): {
  syncError: string;
  syncErrorKind: NonNullable<AgendaSource['syncErrorKind']>;
} {
  const error = cause instanceof Error ? cause : undefined;
  const details = error as
    | (Error & {
        code?: string;
        statusCode?: number;
        calendarCliPublicMessage?: string;
        agendaPublicMessage?: string;
      })
    | undefined;
  const text = `${details?.code ?? ''} ${error?.message ?? ''} ${details?.calendarCliPublicMessage ?? ''}`;
  const nested = error?.cause instanceof Error ? error.cause.message : '';
  const publicMessage = details?.calendarCliPublicMessage ?? details?.agendaPublicMessage;
  if (
    [401, 403].includes(details?.statusCode ?? 0) ||
    /授权|未登录|连接已断开|unauthorized|token.*expired/i.test(text)
  )
    return {
      syncErrorKind: 'authorization',
      syncError: publicMessage ?? '日历授权已失效，请重新连接。'
    };
  if (/未安装|找不到.*(CLI|客户端)|not.found|ENOENT|钥匙串/i.test(text))
    return {
      syncErrorKind: 'client',
      syncError: publicMessage ?? '日历客户端不可用，请检查安装和系统钥匙串后重试。'
    };
  if (
    /网络|超时|timeout|timed.out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(
      `${text} ${nested}`
    )
  )
    return {
      syncErrorKind: 'network',
      syncError: publicMessage ?? '无法连接日历服务，请检查网络后重试。'
    };
  return {
    syncErrorKind: 'provider',
    syncError: publicMessage ?? '日历服务未返回有效日程，请稍后重试。'
  };
}

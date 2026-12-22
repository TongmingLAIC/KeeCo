import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { AgendaSource } from '@keeco/contracts';
import { ProductStatus } from '@keeco/components/basic/ProductStatus';
import { time } from './time';

/** A connected provider has not necessarily completed its first synchronization. */
export function AgendaSourceStatus({
  source,
  syncing = false
}: {
  source: AgendaSource;
  syncing?: boolean;
}) {
  useInterfaceLanguage();
  if (!source.enabled) return <span>{interfaceCopy('已停用')}</span>;
  if (source.connection === 'manual') return <span>{interfaceCopy('手动整理')}</span>;
  const failed =
    source.connection === 'error' || source.connection === 'disconnected' || !!source.syncError;
  const state = syncing ? 'syncing' : failed || !source.lastSyncedAt ? 'unsynced' : 'synced';
  const reason =
    source.syncError ||
    (source.connection === 'disconnected'
      ? interfaceCopy('日历来源不可用，请检查外部应用授权。')
      : source.connection === 'error'
        ? interfaceCopy('上次同步失败，请重试。')
        : !source.lastSyncedAt
          ? interfaceCopy('尚未完成首次同步')
          : undefined);
  return (
    <>
      <ProductStatus domain="sync" value={state} description={syncing ? undefined : reason} />
      {source.lastSyncedAt ? (
        <time dateTime={source.lastSyncedAt}>{time(source.lastSyncedAt)}</time>
      ) : (
        !syncing && (
          // A connected source that has never synced would otherwise carry no
          // time; show when it was added so the row is not undated.
          <time dateTime={source.createdAt}>
            {interfaceCopy('添加于 {{time}}', { time: time(source.createdAt) })}
          </time>
        )
      )}
    </>
  );
}

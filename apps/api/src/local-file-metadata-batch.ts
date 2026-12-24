import type { SqliteDatabase } from '@keeco/storage';
import type { localFilesAuthority } from './local-files-authority.js';

type Actor = { tenantId: string; userId: string };
export type LocalAttachmentMetadata = {
  id: string;
  artifactId: string;
  digest: string;
  mediaType: string;
  originalFile?: true;
  sizeBytes?: number;
};
export type LocalFileMetadataBatch = (
  actor: Actor,
  ids: readonly string[],
  validate: () => Promise<void>
) => Promise<readonly LocalAttachmentMetadata[]>;

/** A short read interval, not an authorization cache. Every caller enters all
 * source authorities again and each attachment keeps its original owner check. */
export function localFileMetadataBatch(options: {
  db: Pick<SqliteDatabase, 'withReadConsumerGuard' | 'withCommitGuard' | 'query'>;
  input: ReturnType<typeof localFilesAuthority>['input'];
  attachments<T>(actor: Actor, ids: readonly string[], action: () => Promise<T>): Promise<T>;
  metadata(actor: Actor, id: string): Promise<LocalAttachmentMetadata>;
}): LocalFileMetadataBatch {
  return async (actor, ids, validate) => {
    const scope = { ...actor };
    const requested = [...new Set(ids)];
    await validate();
    if (!requested.length) return [];
    return options.db.withReadConsumerGuard(async () => {
      // This interval only collects private metadata; no caller can consume a
      // partial result. Keep the source owners' SQL/policy guards, and prove
      // the dispatch again after all their awaited finalizers have returned.
      // Re-reading its full ledger at each inner callback adds no disclosure fence.
      const values = await options.attachments(scope, requested, () =>
        options.input(
          scope,
          async () => {},
          async () => {
            // For an original, the stored digest authenticates the grant. The attachment
            // owner calculates the digest of the live bytes separately on every pass.
            const grants = new Map(
              (
                await options.db.query(
                  `SELECT id,name,digest,size_bytes,blob_key FROM artifacts
                 WHERE tenant_id=? AND created_by=? AND status='available'
                   AND id IN (SELECT value FROM json_each(?)) AND blob_key LIKE 'originals/%'`,
                  [scope.tenantId, scope.userId, JSON.stringify(requested)]
                )
              ).rows.map((row) => [row['id'], row])
            );
            const result: LocalAttachmentMetadata[] = [];
            for (const id of requested)
              result.push(structuredClone(await options.metadata(scope, id)));
            // Preserve the consumed artifact facts through all source-policy
            // finalizers, including an earlier item changing while later ones load.
            await options.db.withCommitGuard(
              result.map((item) => {
                if (item.originalFile === true) {
                  const grant = grants.get(item.artifactId);
                  if (
                    !grant ||
                    item.id !== item.artifactId ||
                    !/^sha256:[a-f0-9]{64}$/.test(item.digest)
                  )
                    throw new Error('file_model_attachment_provenance_invalid');
                  return {
                    sql: `SELECT 1 FROM artifacts WHERE tenant_id=? AND id=?
                      AND created_by=? AND status='available' AND media_type=? AND name=?
                      AND digest=? AND size_bytes=? AND blob_key=?`,
                    params: [
                      scope.tenantId,
                      item.artifactId,
                      scope.userId,
                      item.mediaType,
                      grant['name']!,
                      grant['digest']!,
                      grant['size_bytes']!,
                      grant['blob_key']!
                    ],
                    expectRows: 1,
                    repeatableRead: true as const
                  };
                }
                return {
                  sql: `SELECT 1 FROM artifacts WHERE tenant_id=? AND id=?
                AND created_by=? AND status='available' AND media_type=? AND digest IN (?,?)
                AND (blob_key IS NULL OR blob_key NOT LIKE 'originals/%')`,
                  params: [
                    scope.tenantId,
                    item.artifactId,
                    scope.userId,
                    item.mediaType,
                    item.digest,
                    item.digest.replace(/^sha256:/, '')
                  ],
                  expectRows: 1,
                  repeatableRead: true as const
                };
              }),
              () => options.db.query('SELECT 1')
            );
            return result;
          }
        )
      );
      await validate();
      return values;
    });
  };
}

import {
  ArtifactError,
  isPersonalArtifactSource,
  type ArtifactMetaStore,
  type ArtifactRecord,
  type ArtifactService
} from '@keeco/artifacts';
import type { localFilesAuthority } from './local-files-authority.js';
type Actor = { tenantId: string; userId: string };
/** Original owner and durable personal provenance; tenant membership alone never makes an asset personal. */
export async function isPersonalFileArtifact(
  meta: ArtifactMetaStore,
  actor: Actor,
  record: ArtifactRecord
): Promise<boolean> {
  return (
    record.createdBy === actor.userId &&
    record.tenantId === actor.tenantId &&
    isPersonalArtifactSource(record, await meta.readPublicationKey(record.tenantId, record.id))
  );
}
export function createPersonalFileReadBoundary(
  service: ArtifactService,
  meta: ArtifactMetaStore,
  input: ReturnType<typeof localFilesAuthority>['input']
) {
  return <T>(actor: Actor, id: string, action: () => Promise<T>) =>
    input(
      actor,
      async () => {
        const record = await service.get(actor.tenantId, id);
        if (record.status !== 'available' || !(await isPersonalFileArtifact(meta, actor, record)))
          throw new ArtifactError('artifact_not_found', '未找到该产物。');
      },
      action
    );
}

import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { listProjectMaterials } from '@keeco/plugins/projects/client/projectApi';
import type { ReadOfficeSnapshot as ReadSnapshot } from '@keeco/shared/api/office-snapshot';

/** Both APIs retain their server-side project/document authorization. Never read latest. */
export async function readProjectReference(
  projectId: string,
  materialId: string,
  operation: 'inspect' | 'render',
  target?: Parameters<ReadSnapshot>[1],
  signal?: AbortSignal
): Promise<OfficeDocument> {
  signal?.throwIfAborted();
  const { materials } = await listProjectMaterials(projectId, signal);
  signal?.throwIfAborted();
  const material = materials.find((item) => item.id === materialId && item.lifecycle === 'active');
  if (!material) throw new Error(interfaceCopy('此项目参考已移除或不可访问。'));
  if (material.source === 'missing') throw new Error(interfaceCopy('来源文档已删除或不可访问。'));
  const view = await invokeOffice(
    operation,
    {
      ...target,
      documentId: material.documentId,
      targetVersion: material.pinnedVersion
    },
    undefined,
    signal
  );
  signal?.throwIfAborted();
  if (
    view.documentId !== material.documentId ||
    view.version !== material.pinnedVersion ||
    view.digest.replace(/^sha256:/, '') !== material.pinnedDigest.replace(/^sha256:/, '')
  )
    throw new Error(interfaceCopy('引用版本校验失败，请重试。'));
  return view;
}

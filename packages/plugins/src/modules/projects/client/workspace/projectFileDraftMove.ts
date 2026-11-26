import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { editorDraftKey } from '@keeco/plugins/documents/client/editorDraftStorage';

/** Copy recovery drafts before moving their owner; keep originals until the server succeeds. */
export function prepareProjectDraftMove(
  scope: string | undefined,
  projectId: string,
  source: string,
  destination: string
) {
  const copies: { oldKey: string; newKey: string; original: string; copied: string }[] = [];
  if (scope) {
    const resource = `project-file:${projectId}:`;
    const prefix = editorDraftKey(scope, resource).slice(0, -2);
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const record = JSON.parse(raw);
        const path = record?.data?.file?.path;
        if (typeof path !== 'string' || (path !== source && !path.startsWith(source + '/')))
          continue;
        const nextPath = destination + path.slice(source.length);
        const nextKey = editorDraftKey(scope, resource + nextPath);
        if (localStorage.getItem(nextKey))
          throw new Error(interfaceCopy('目标路径还有未保存草稿，请先打开并处理该文件的草稿。'));
        const copied = JSON.stringify({
          ...record,
          data: { ...record.data, file: { ...record.data.file, path: nextPath } }
        });
        localStorage.setItem(nextKey, copied);
        copies.push({ oldKey: key, newKey: nextKey, original: raw, copied });
      }
    } catch (error) {
      for (const copy of copies)
        if (localStorage.getItem(copy.newKey) === copy.copied) localStorage.removeItem(copy.newKey);
      throw error instanceof Error
        ? error
        : new Error(interfaceCopy('无法保留未保存草稿，请先保存文件。'));
    }
  }
  return {
    commit: () => {
      for (const copy of copies)
        if (
          localStorage.getItem(copy.oldKey) === copy.original &&
          localStorage.getItem(copy.newKey) === copy.copied
        )
          localStorage.removeItem(copy.oldKey);
    },
    rollback: () => {
      for (const copy of copies)
        if (localStorage.getItem(copy.newKey) === copy.copied) localStorage.removeItem(copy.newKey);
    }
  };
}

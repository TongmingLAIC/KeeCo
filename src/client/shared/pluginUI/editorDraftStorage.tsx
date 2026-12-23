import { createContext, useContext, useMemo, useState } from 'react';

/** Browser recovery copies, never file versions or a second filesystem. */
export const EditorDraftScope = createContext<string | undefined>(undefined);
/** A live first-send UI handoff. It never grants document or Agent permissions. */
export interface EditorScopeContinuation {
  from: string;
  to: string;
  key: string;
}
export const EditorDraftContinuation = createContext<EditorScopeContinuation | undefined>(
  undefined
);
const prefix = 'keeco:editor-draft:v1:';
export function editorDraftKey(scope: string, resource: string) {
  return `${prefix}${JSON.stringify([scope, resource])}`;
}
export function useEditorDraft<T>() {
  const scope = useContext(EditorDraftScope);
  const continuation = useContext(EditorDraftContinuation);
  const [error, setError] = useState('');
  const store = useMemo(
    () => ({
      enabled: Boolean(scope),
      scope,
      continuationFrom: continuation && continuation.to === scope ? continuation.from : undefined,
      read(resource: string): T | undefined {
        if (!scope) return undefined;
        const raw = localStorage.getItem(editorDraftKey(scope, resource));
        if (!raw) return undefined;
        let record;
        try {
          record = JSON.parse(raw);
        } catch {
          throw new Error('本地草稿无法读取，恢复记录已保留。请勿清理浏览器数据。');
        }
        if (record?.version !== 1 || !record.data || typeof record.data !== 'object')
          throw new Error('本地草稿无法读取，恢复记录已保留。请勿清理浏览器数据。');
        return record.data as T;
      },
      write(resource: string, data?: T): boolean {
        if (!scope) return false;
        try {
          const key = editorDraftKey(scope, resource);
          if (data) localStorage.setItem(key, JSON.stringify({ version: 1, data }));
          else localStorage.removeItem(key);
          setError('');
          return true;
        } catch {
          setError(
            '无法写入本地恢复草稿（浏览器存储不可用或已满）。修改仍在当前编辑器中，请先保存，不要刷新或关闭。'
          );
          return false;
        }
      }
    }),
    [scope, continuation]
  );
  return { store, error };
}

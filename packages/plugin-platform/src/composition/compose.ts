import { composeProfileLayers, type ProfileLayer } from '@keeco/harness';
import type { EntryOptions } from '@keeco/cordis-plugin-loader';

export type CompositionEntry = Readonly<EntryOptions>;

export type CompositionPatch = Omit<ProfileLayer['patches'][number], 'insert'> & {
  readonly insert?: readonly CompositionEntry[];
};

function validateEntry(entry: CompositionEntry): void {
  if (typeof entry.id !== 'string' || entry.id === '') throw new Error('组合条目需要标识。');
  if (entry.id.includes(':') || Object.hasOwn(Object.prototype, entry.id))
    throw new Error(`组合条目 ${entry.id} 不是本地 Loader 实例标识。`);
  if (typeof entry.name !== 'string' || entry.name === '')
    throw new Error(`组合条目 ${entry.id} 需要包名。`);
  if (entry.name.startsWith('cordis:'))
    throw new Error(`组合条目 ${entry.id} 不能使用 cordis: 名称。`);
  if (entry.disabled != null && typeof entry.disabled !== 'boolean')
    throw new Error(`组合条目 ${entry.id} 的 disabled 必须是布尔值。`);
  if (entry.isolate != null) {
    if (!entry.isolate || typeof entry.isolate !== 'object' || Array.isArray(entry.isolate))
      throw new Error(`组合条目 ${entry.id} 需要隔离映射。`);
    for (const [key, value] of Object.entries(entry.isolate)) {
      if (!key || !(value === true || (typeof value === 'string' && value.length > 0)))
        throw new Error(`组合条目 ${entry.id} 的服务隔离无效。`);
    }
  }
  for (const key of Object.keys(entry)) {
    if (
      !['id', 'name', 'config', 'disabled', 'isolate', 'group', 'inject', 'intercept'].includes(key)
    )
      throw new Error(`不支持的组合条目字段 ${key}。`);
  }
}

/** Data-only overlays; loading, dependency injection and effects belong to Cordis. */
export function composeProfile(
  base: readonly CompositionEntry[],
  patches: readonly CompositionPatch[]
): CompositionEntry[] {
  const compiled = composeProfileLayers([
    {
      origin: { kind: 'deployment', label: 'composition' },
      expressionsApproved: false,
      patches: [
        { insert: structuredClone([...base]) },
        ...patches.map(({ insert, ...patch }) => ({
          ...structuredClone(patch),
          ...(insert === undefined ? {} : { insert: structuredClone([...insert]) })
        }))
      ]
    }
  ]);
  if (compiled.diagnostics.length)
    throw new Error(
      `组合补丁被拒绝：${compiled.diagnostics.map((item) => item.message).join('; ')}`
    );
  return compiled.entries.map((entry) => {
    const result: CompositionEntry = {
      ...entry,
      ...(entry.disabled === null ? { disabled: false } : {})
    };
    validateEntry(result);
    return result;
  });
}

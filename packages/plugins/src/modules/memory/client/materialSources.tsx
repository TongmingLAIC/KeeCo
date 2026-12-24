import { Brain } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { MaterialReader } from '@keeco/components/advanced/resourceDocument/MaterialReader';
import { FileTextPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { MemoryScopeView } from '@keeco/contracts';
import type { MaterialEntry, MaterialSourcesHook } from '@keeco/shared/pluginUI/materialSources';
import { memoryKindLabel, memoryScopeHref, scopedMemorySections } from './sections';
import { scopedMemoryApi } from './api/scopedMemory';

export const useMemoryMaterials: MaterialSourcesHook = ({ view, owner }) => {
  const query = useQuery({
    queryKey: ['material-scopes', ...owner],
    queryFn: ({ signal }) => scopedMemoryApi.scopes({ signal }),
    enabled: view === 'recent' || view === 'mine',
    retry: false
  });
  return [
    {
      label: '记忆',
      order: 50,
      query,
      entries: (query.data ?? [])
        .filter((scope) => view !== 'mine' || scope.kind === 'personal')
        .map(memoryEntry)
    }
  ];
};

function memoryEntry(scope: MemoryScopeView): MaterialEntry {
  const id = 'memory:' + scope.kind + ':' + scope.id;
  const MemoryIcon = scopedMemorySections.find((item) => item.value === scope.kind)?.icon;
  return {
    id,
    name: scope.label,
    source: interfaceCopy('记忆'),
    icon: <Brain />,
    preview: (onBack) => (
      <MaterialReader
        id={id}
        read={(signal) => scopedMemoryApi.read({ kind: scope.kind, id: scope.id }, { signal })}
        onBack={onBack}
      >
        {(document) => (
          <>
            <MaterialDetailHeader
              title={scope.label}
              backLabel={interfaceCopy('返回列表')}
              onBack={onBack}
              meta={
                <>
                  {MemoryIcon && <MemoryIcon size={16} aria-hidden />}
                  {memoryKindLabel(scope.kind)} ·{' '}
                  {interfaceCopy(document.enabled ? '用于会话' : '已停用')}
                </>
              }
              actions={
                <Link to={memoryScopeHref(scope.kind, scope.id)}>{interfaceCopy('查看记忆')}</Link>
              }
            />
            {document.memory.text ? (
              <FileTextPreview kind="markdown" name={scope.label} text={document.memory.text} />
            ) : (
              <StatusNotice as="p" tone="neutral">
                {interfaceCopy('暂无记忆')}
              </StatusNotice>
            )}
          </>
        )}
      </MaterialReader>
    )
  };
}

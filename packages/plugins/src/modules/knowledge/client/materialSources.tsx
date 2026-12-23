import { BookOpen } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { MaterialReader } from '@keeco/components/advanced/resourceDocument/MaterialReader';
import { useHostFeature } from '@keeco/shared/host/useHostFeature';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { KnowledgeScope } from '@keeco/shared/api/types/knowledge';
import type { MaterialSource, MaterialSourcesHook } from '@keeco/shared/pluginUI/materialSources';
import { knowledgeApi } from './api/knowledge';
import { KnowledgeBaseDetail } from './KnowledgeBaseDetail';

function useBases(
  scope: KnowledgeScope,
  { view, owner }: Parameters<MaterialSourcesHook>[0]
): MaterialSource {
  const available = useHostFeature('knowledge');
  const personal = scope === 'self';
  const query = useQuery({
    queryKey: ['material-bases', ...owner, scope],
    queryFn: () => knowledgeApi(scope).list(),
    enabled: available && (view === 'recent' || view === (personal ? 'mine' : 'shared')),
    retry: false
  });
  return {
    label: personal ? '个人知识库' : '共享资料',
    order: personal ? 20 : 30,
    query,
    emptyText:
      !available && view === 'shared' && !personal ? '当前设备尚未接入团队知识库' : undefined,
    entries: (query.data ?? []).map((base) => {
      const id = 'knowledge:' + scope + ':' + base.id;
      return {
        id,
        name: base.name,
        source: interfaceCopy(personal ? '个人知识库' : '团队知识库'),
        icon: <BookOpen />,
        date: base.updatedAt,
        preview: (onBack) => (
          <MaterialReader id={id} read={() => knowledgeApi(scope).get(base.id)} onBack={onBack}>
            {(detail) => (
              <KnowledgeBaseDetail
                backLabel={interfaceCopy('返回列表')}
                base={detail}
                scope={scope}
                canManage={false}
                browseOnly
                onBack={onBack}
              />
            )}
          </MaterialReader>
        )
      };
    })
  };
}

export const useKnowledgeMaterials: MaterialSourcesHook = (input) => [
  useBases('self', input),
  useBases('tenant', input)
];

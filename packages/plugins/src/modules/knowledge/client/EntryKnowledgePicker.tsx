import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Alert, Button, Select } from '@keeco/components/basic';
import { BookOpen } from 'lucide-react';
import { knowledgeBaseCanRetrieve } from './api/knowledge';
import { useKnowledgeBases } from './hooks';
export function EntryKnowledgePicker({
  enabled,
  disabled,
  value: knowledgeIds,
  onChange: onKnowledgeChange
}: {
  enabled: boolean;
  disabled: boolean;
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const tenant = useKnowledgeBases('tenant', { enabled });
  const self = useKnowledgeBases('self', { enabled });
  const bases = [...(tenant.data ?? []), ...(self.data ?? [])];
  return (
    <>
      <label className="entry-context-label" htmlFor="entry-knowledge-select">
        <BookOpen size={14} aria-hidden />
        {interfaceCopy('知识库')}
      </label>
      <Select
        id="entry-knowledge-select"
        aria-label={interfaceCopy('知识库上下文')}
        style={{ width: '100%' }}
        mode="multiple"
        maxCount={8}
        value={knowledgeIds}
        onChange={onKnowledgeChange}
        disabled={disabled}
        loading={tenant.isLoading || self.isLoading}
        optionFilterProp="label"
        placeholder={interfaceCopy('选择需要参考的知识库')}
        options={bases.map((base) => ({
          value: base.id,
          label: base.name,
          disabled: !knowledgeBaseCanRetrieve(base)
        }))}
      />
      {tenant.error || self.error ? (
        <Alert
          type="error"
          title={interfaceCopy('知识库加载失败')}
          action={
            <Button
              size="small"
              onClick={() => {
                void tenant.refetch();
                void self.refetch();
              }}
            >
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : null}
    </>
  );
}

import { useState } from 'react';
import { Modal, Radio } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { PersonalMemoryEntry } from '@keeco/contracts';
import {
  personalEntryError,
  usePersonalEntryChange
} from '@keeco/shared/pluginUI/workspacePersonalEntries';
import {
  TeamMethodFields as WorkMethodFields,
  type TeamMethodDraft as WorkMethodDraft
} from './TeamMethods';
import { memoryMethods } from '@keeco/shared/pluginUI/memoryMethods';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function PersonalMethodDialog({
  entry,
  remove,
  close,
  refresh
}: {
  entry?: PersonalMemoryEntry;
  remove?: boolean;
  refresh: () => Promise<unknown>;
  close: () => void;
}) {
  if (!memoryMethods) return null;
  const { parseWorkMethod, splitScenes, workMethodText } = memoryMethods;
  const method = entry && parseWorkMethod(entry.text);
  const [professional, setProfessional] = useState(!!method?.professional);
  const [draft, setDraft] = useState<WorkMethodDraft>(() => ({
    name: method?.name ?? '',
    scenes: method?.scenes.join('、') ?? '',
    steps: method?.steps ?? ''
  }));
  const text = workMethodText({ ...draft, scenes: splitScenes(draft.scenes), professional });
  const write = usePersonalEntryChange(refresh, close);
  if (!write || !personalEntryError) return null;
  const disabled = !remove && (!text || entry?.text === text);
  return (
    <Modal
      open
      overlaySize="compact"
      title={copy(remove ? '移除工作方法' : entry ? '编辑工作方法' : '添加工作方法')}
      okText={copy(remove ? '移除' : '保存方法')}
      cancelText={copy('取消')}
      okButtonProps={{ disabled, danger: !!remove }}
      cancelButtonProps={{ disabled: write.isPending }}
      confirmLoading={write.isPending}
      onCancel={() => {
        if (!write.isPending) close();
      }}
      onOk={() => {
        if (disabled || write.isPending) return;
        if (!entry) write.mutate({ operation: 'create', kind: 'workflow', text });
        else {
          const target = { id: entry.id, expectedRevision: entry.revision };
          write.mutate(
            remove
              ? { operation: 'revoke', ...target }
              : { operation: 'correct', kind: 'workflow', text, ...target }
          );
        }
      }}
    >
      <div className="work-method-form">
        {remove ? (
          <p>{copy('从个人方法中移除「{{v0}}」？', { v0: draft.name })}</p>
        ) : (
          <>
            <Radio.Group
              aria-label={copy('方法类型')}
              value={professional ? 'specialist' : 'personal'}
              disabled={write.isPending}
              onChange={(event) => setProfessional(event.target.value === 'specialist')}
              options={[
                { value: 'personal', label: copy('个人方法') },
                { value: 'specialist', label: copy('专业方法') }
              ]}
            />
            <WorkMethodFields
              value={draft}
              change={setDraft}
              disabled={write.isPending}
              invalid={!text}
            />
          </>
        )}
        {write.isError && (
          <StatusNotice tone="error" role="alert">
            {personalEntryError(write.error)}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}

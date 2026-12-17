import { useState } from 'react';
import { Button, Modal, Radio } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { MemoryEntryChange, PersonalMemoryEntry } from '@keeco/contracts';
import { personalEntryError, usePersonalEntryChange } from '@keeco/plugins/memory/client';
import {
  TeamMethodFields as WorkMethodFields,
  type TeamMethodDraft as WorkMethodDraft
} from './TeamMethods';
import { parseWorkMethod, splitScenes, workMethodText } from '@keeco/plugins/memory/public';
import {
  methodPreferenceText,
  type CatalogMethod,
  type MethodPreference,
  type WorkMethod
} from '@keeco/plugins/work-methods/public';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type SaveProps = {
  refresh: () => Promise<unknown>;
  close: () => void;
};

export function PersonalMethodDialog({
  entry,
  template,
  remove,
  close,
  refresh
}: SaveProps & {
  entry?: PersonalMemoryEntry;
  template?: WorkMethod;
  remove?: boolean;
}) {
  const method = entry ? parseWorkMethod(entry.text) : template;
  const [professional, setProfessional] = useState(!!method?.professional);
  const [draft, setDraft] = useState<WorkMethodDraft>(() => ({
    name: method?.name ?? '',
    scenes: method?.scenes.join('、') ?? '',
    steps: template?.summary ?? method?.steps ?? ''
  }));
  const text = workMethodText({ ...draft, scenes: splitScenes(draft.scenes), professional });
  const write = usePersonalEntryChange(refresh, close);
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

export type Feedback = MethodPreference & { entry: PersonalMemoryEntry };

export function CatalogMethodDialog({
  method,
  feedback,
  writable,
  customize,
  refresh,
  close
}: SaveProps & {
  method: CatalogMethod;
  feedback: Feedback[];
  writable: boolean;
  customize: () => void;
}) {
  const [saved] = useState(feedback[0]);
  const duplicate = feedback.length > 1;
  const initial = saved?.preference ?? 'default';
  const [value, setValue] = useState<MethodPreference['preference'] | 'default'>(initial);
  const write = usePersonalEntryChange(refresh, close);
  const target = saved && { id: saved.entry.id, expectedRevision: saved.entry.revision };
  const change: MemoryEntryChange | undefined =
    value === 'default'
      ? target && { operation: 'revoke', ...target }
      : {
          ...(target
            ? { operation: 'correct' as const, ...target }
            : { operation: 'create' as const }),
          kind: 'preference',
          text: methodPreferenceText(method, value)
        };
  const disabled = !writable || duplicate || initial === value || !change;
  return (
    <Modal
      open
      title={method.name}
      overlaySize="compact"
      okText={copy('保存偏好')}
      cancelText={copy('关闭')}
      okButtonProps={{ disabled }}
      cancelButtonProps={{ disabled: write.isPending }}
      confirmLoading={write.isPending}
      onCancel={() => {
        if (!write.isPending) close();
      }}
      onOk={() => {
        if (!disabled && change && !write.isPending) write.mutate(change);
      }}
    >
      <div className="work-method-form">
        <p className="work-method-meta">
          {method.scenes.join(' · ')} · v{method.version}
        </p>
        <p className="work-method-steps">{method.summary ?? method.steps}</p>
        <Button disabled={!writable || write.isPending} onClick={customize}>
          {copy('另存为个人方法')}
        </Button>
        {duplicate ? (
          <StatusNotice tone="warning">
            {copy('存在多条偏好，请先在个人记忆中移除重复项。')}
          </StatusNotice>
        ) : writable ? (
          <>
            <Radio.Group
              aria-label={copy('使用偏好')}
              value={value}
              disabled={write.isPending}
              options={[
                { value: 'default', label: copy(saved ? '恢复默认' : '默认') },
                { value: 'prefer', label: copy('优先使用') },
                { value: 'avoid', label: copy('避免使用') }
              ]}
              onChange={(event) => setValue(event.target.value)}
            />
            <p className="work-method-meta">
              {copy(
                '仅对你和当前版本生效。优先使用会提高相关任务中的排序。选择避免使用后，只有点名时才使用。'
              )}
            </p>
          </>
        ) : (
          <p className="work-method-meta">{copy('个人设置不可用，仍可查看方法。')}</p>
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

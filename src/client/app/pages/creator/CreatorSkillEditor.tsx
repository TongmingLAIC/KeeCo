import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { Button, Form, Input, Modal, MultilineInput } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { createOwnSkill, readOwnSkillRevision, reviseOwnSkill } from './creatorSkills';
import { skillPackageFiles } from './workPackages';
import './CreatorSkillEditor.css';

/** The skill an editor opens on. Without one it creates a skill of the user's own. */
export type CreatorSkillTarget = {
  skillId: string;
  latestRevisionId: string | null;
  revisionNumber: number;
  key?: string | undefined;
  name: string;
  description: string;
};

function failure(cause: unknown) {
  if (!(cause instanceof ApiError)) return copy('保存失败');
  if (cause.status === 409) return copy('这个技能在别处更新过，请重新打开再编辑。');
  if (cause.status === 400) return copy('这个技能带有附件，暂不支持在这里编辑。');
  return copy('保存失败');
}

export function CreatorSkillEditor({
  skill,
  onClose,
  onSaved
}: {
  skill: CreatorSkillTarget | null;
  onClose(): void;
  onSaved(skillId: string): void;
}) {
  const client = useQueryClient();
  const form = useId();
  const tabs = useId();
  const opened = skill?.latestRevisionId ?? null;
  const revision = useQuery({
    queryKey: ['own-skill-revision', opened],
    enabled: opened !== null,
    retry: false,
    queryFn: ({ signal }) => readOwnSkillRevision(opened!, signal)
  });
  const entry = revision.data?.manifest?.instructionTemplate ?? '';
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  // What the user typed belongs to the revision they opened; the entry arriving never replaces it.
  const [typed, setTyped] = useState<{ for: string | null; text: string }>({ for: null, text: '' });
  const instruction = typed.for === opened ? typed.text : entry;
  const setInstruction = (text: string) => setTyped({ for: opened, text });
  const [view, setView] = useState<'form' | 'source'>('form');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const loaded = opened === null || !!revision.data;
  const dirty =
    !skill ||
    name.trim() !== skill.name.trim() ||
    description.trim() !== skill.description.trim() ||
    instruction.trim() !== entry.trim();
  const valid = loaded && !!name.trim() && !!instruction.trim();

  async function submit() {
    if (pending.current || !valid || !dirty) return;
    pending.current = true;
    setSaving(true);
    setError('');
    const input = { name: name.trim(), description: description.trim(), instruction };
    try {
      let saved = skill?.skillId;
      if (skill)
        await reviseOwnSkill({
          ...input,
          skillId: skill.skillId,
          expectedLatestRevisionId: skill.latestRevisionId
        });
      else saved = (await createOwnSkill(input)).id;
      await client.invalidateQueries({ queryKey: ['authored-skill-registry'] });
      if (saved) onSaved(saved);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  const manifest = revision.data?.manifest;
  if (skill && (manifest?.entry || manifest?.assets?.length)) {
    const attachments = manifest.assets?.filter((asset) => asset.path !== manifest.entry) ?? [];
    return (
      <Modal
        open
        title={copy('技能文件')}
        onCancel={onClose}
        overlaySize="compact"
        footer={
          <Button type="primary" onClick={onClose}>
            {copy('完成')}
          </Button>
        }
      >
        <StatusNotice as="p" tone="info">
          {copy('这个技能带有附件，暂不支持在这里编辑。')}
        </StatusNotice>
        <dl className="capability-import-facts">
          <div>
            <dt>{copy('技能')}</dt>
            <dd>{skill.name}</dd>
          </div>
          {manifest.entry && (
            <div>
              <dt>{copy('指令')}</dt>
              <dd>{manifest.entry}</dd>
            </div>
          )}
          {attachments.map((asset) => (
            <div key={asset.path}>
              <dt>{copy('附件')}</dt>
              <dd>{asset.path}</dd>
            </div>
          ))}
        </dl>
      </Modal>
    );
  }

  // The package as a save writes it: a changed entry makes the next revision, a profile edit keeps the current one.
  const files = skillPackageFiles({
    key: skill?.key,
    title: name.trim() || copy('技能'),
    description,
    instruction,
    revision: skill ? skill.revisionNumber + (instruction.trim() !== entry.trim() ? 1 : 0) : 1
  });
  const file = (content: string, label: string) => (
    <section className="creator-skill-file" aria-label={label}>
      <h3>{label}</h3>
      <pre>{content}</pre>
    </section>
  );

  return (
    <Modal
      open
      title={copy(skill ? '编辑技能' : '新建技能')}
      onCancel={onClose}
      overlaySize="form"
      closable={!saving}
      mask={{ closable: !saving }}
      keyboard={!saving}
      footer={
        <>
          <Button type="text" onClick={onClose} disabled={saving}>
            {copy('取消')}
          </Button>
          <Button
            type="primary"
            htmlType="submit"
            form={form}
            loading={saving}
            disabled={!valid || !dirty}
          >
            {copy('保存')}
          </Button>
        </>
      }
    >
      <div className="creator-skill-editor">
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {revision.isError && (
          <LoadFailure title={copy('无法读取技能内容')} onRetry={revision.refetch} />
        )}
        <ViewTabs
          id={tabs}
          appearance="segmented"
          label={copy('编辑视图')}
          value={view}
          onChange={setView}
          items={[
            { key: 'form', label: copy('表单') },
            { key: 'source', label: 'keeco.yaml' }
          ]}
        />
        {/* The form stays mounted under the source view: the save button submits it from either. */}
        <Form id={form} layout="vertical" onFinish={() => void submit()} hidden={view !== 'form'}>
          <Form.Item label={copy('名称')} required htmlFor={form + '-name'}>
            <Input
              id={form + '-name'}
              value={name}
              maxLength={200}
              onChange={(event) => setName(event.target.value)}
            />
          </Form.Item>
          <Form.Item label={copy('描述')} htmlFor={form + '-description'}>
            <Input
              id={form + '-description'}
              value={description}
              maxLength={2000}
              onChange={(event) => setDescription(event.target.value)}
            />
          </Form.Item>
          <Form.Item label={copy('指令')} required htmlFor={form + '-instruction'}>
            <MultilineInput
              id={form + '-instruction'}
              monospace
              value={instruction}
              rows={14}
              maxLength={60000}
              onChange={(event) => setInstruction(event.target.value)}
            />
          </Form.Item>
        </Form>
        {view === 'source' && (
          <div className="creator-skill-source">
            {file(files['keeco.yaml']!, 'keeco.yaml')}
            {file(files['SKILL.md']!, 'SKILL.md')}
          </div>
        )}
      </div>
    </Modal>
  );
}

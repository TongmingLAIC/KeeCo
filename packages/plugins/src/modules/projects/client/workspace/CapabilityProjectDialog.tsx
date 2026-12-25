import type { CapabilityProjectSeed } from '@keeco/shared/pluginUI/sessionWorkspace';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Modal, MultilineInput, StatusNotice, TextInput } from '@keeco/components/basic';
import { createClientIdempotencyKey } from '@keeco/shared/api';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  announceProjectsChanged,
  createWorkspaceProject,
  projectHref,
  resolveDefaultWorkspace
} from '../projectApi';
import { ProjectPicker, projectMessage } from '../session/ProjectControls';
import { capabilityApi } from './capabilityApi';
import './ProjectCapability.css';

export function CapabilityProjectDialog({
  onClose,
  seed,
  canAuthor
}: {
  onClose(): void;
  canAuthor: boolean;
  seed?: CapabilityProjectSeed;
}) {
  const navigate = useNavigate();
  const [name, setName] = useState(
    () =>
      (seed?.source.kind === 'skill' ? 'my-skill-' : 'my-tool-') +
      Math.random().toString(16).slice(2, 8)
  );
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState('');
  const key = useRef('');
  const valid = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name);
  function open(id: string, prompt?: string) {
    navigate(projectHref(id) + '&capability=1', {
      state: prompt ? { launchPrompt: prompt } : null
    });
  }
  async function create() {
    if (!valid || busy) return;
    setError('');
    setBusy(true);
    try {
      let id = created;
      if (!id) {
        const { folderName } = await resolveDefaultWorkspace(name);
        key.current ||= createClientIdempotencyKey('capability-project');
        const { project } = await createWorkspaceProject({
          name,
          description: '',
          folderName,
          commandKey: key.current
        });
        id = project.id;
        setCreated(id);
        announceProjectsChanged();
      }
      await capabilityApi(id).init(name, description.trim(), seed?.source);
      open(
        id,
        description.trim()
          ? copy(
              '请在当前项目文件夹中实现以下能力。先确认 keeco.yaml 中的操作和输入输出，补齐 tests/ 下的用例，再修改实现。需要技能时写入 skills/。用 project.capability.verify 检查项目并离线运行用例，修复失败项后复测，不要安装或发布。'
            ) +
              '\n' +
              description.trim()
          : undefined
      );
    } catch (cause) {
      setError(projectMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={seed ? copy('转为项目') : copy('能力项目')}
      overlaySize="compact"
      onCancel={onClose}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      footer={
        <>
          {created ? (
            <Button disabled={busy} onClick={() => open(created)}>
              {copy('打开已建项目')}
            </Button>
          ) : seed ? null : (
            <ProjectPicker
              projectId={null}
              disabled={busy}
              triggerLabel={copy('打开已有项目')}
              label={copy('打开已有项目')}
              onSelect={(project) => {
                if (!project) return;
                if (project.localFolder) open(project.id);
                else setError(copy('请先为项目关联本机文件夹。'));
              }}
            />
          )}
          <Button type="primary" loading={busy} disabled={!valid} onClick={() => void create()}>
            {created ? copy('重试初始化') : copy('创建并打开')}
          </Button>
        </>
      }
    >
      <div className="capability-fields">
        {seed && (
          <p>
            {copy('将「{{name}}」复制到新项目，原作品和已安装版本保持不变。', { name: seed.title })}
          </p>
        )}
        {canAuthor && !seed && (
          <label className="capability-field">
            {copy('希望它做什么？')}
            <MultilineInput
              rows={4}
              value={description}
              maxLength={2000}
              disabled={busy}
              placeholder={copy('可选，描述要开发的工具或技能。进入会话后可以继续修改。')}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
        )}
        <label className="capability-field">
          {seed ? copy('项目文件夹名称') : copy('项目标识')}
          <TextInput
            value={name}
            maxLength={63}
            disabled={busy || !!created}
            placeholder="my-tool"
            onChange={(e) => {
              setName(e.target.value);
              key.current = '';
            }}
          />
        </label>
        <small>{copy('用小写字母开头，可包含数字和短横线。项目将保存到默认工作区。')}</small>
        {error && (
          <StatusNotice tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}

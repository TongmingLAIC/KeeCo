import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Checkbox, Form, Input, Modal } from '@keeco/components/basic';
import { apiCommand, createClientIdempotencyKey } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export interface DraftEvidence {
  key: string;
  label: string;
  text: string;
}

export function AgentDraftConversation({
  agentId,
  agentName = '智能体',
  version,
  prompt,
  evidence,
  dirty
}: {
  agentId: string;
  agentName?: string;
  version: number;
  prompt: string;
  evidence: DraftEvidence[];
  dirty: boolean;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const command = useRef('');
  async function launch() {
    if (pending || dirty) return;
    setPending(true);
    setError('');
    try {
      const result = await apiCommand<{ sessionId: string }>(
        '/api/v1/agents/draft/conversations',
        { expectedVersion: version, commandKey: command.current },
        { query: { agentId } }
      );
      const excerpts = evidence
        .filter((item) => selected.includes(item.key))
        .map((item) => item.label + '\n' + item.text);
      const launchPrompt = [
        `请优化${agentName}的系统提示词，保留当前模型与能力。`,
        `当前草稿（修订 ${version}）\n${prompt}`,
        ...excerpts
      ].join('\n\n');
      try {
        sessionStorage.setItem(
          `keeco:agent-draft-brief:${result.sessionId}`,
          JSON.stringify({
            agentName,
            draftVersion: version,
            draft: prompt,
            excerpts
          })
        );
      } catch {
        /* The session still opens when storage is unavailable. */
      }
      navigate('/session/' + encodeURIComponent(result.sessionId), { state: { launchPrompt } });
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message.trim() : '';
      setError(raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy('无法打开草稿会话'));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <Button
        type="text"
        disabled={dirty}
        title={dirty ? interfaceCopy('先保存当前草稿') : undefined}
        onClick={() => {
          setSelected([]);
          setError('');
          command.current = createClientIdempotencyKey('agent-draft');
          setOpen(true);
        }}
      >
        {interfaceCopy('在 KeeCo 中优化')}
      </Button>
      <Modal
        open={open}
        title={interfaceCopy('带入草稿会话')}
        overlaySize="form"
        okText={interfaceCopy('打开主会话')}
        confirmLoading={pending}
        onOk={() => void launch()}
        onCancel={() => {
          if (!pending) setOpen(false);
        }}
      >
        <p>
          {interfaceCopy('草稿修订 {{v0}}', { v0: version })} · {interfaceCopy('当前系统提示词')}
        </p>
        <p>{prompt}</p>
        {evidence.map((item) => (
          <div key={item.key}>
            <Checkbox
              disabled={pending}
              checked={selected.includes(item.key)}
              onChange={(event) =>
                setSelected((keys) =>
                  event.target.checked
                    ? [...keys, item.key]
                    : keys.filter((key) => key !== item.key)
                )
              }
            >
              {interfaceCopy(item.label)} · {item.text}
            </Checkbox>
          </div>
        ))}
        <p>{interfaceCopy('仅勾选的调试内容会带入输入框。发送前可以修改。')}</p>
        {error ? <Alert type="error" title={error} /> : null}
      </Modal>
    </>
  );
}

export interface DraftReview {
  sessionId: string;
  agentId: string;
  tenantId: string;
  version: number;
  text?: string;
}

export function AgentDraftReview({
  target,
  agentId,
  tenantId,
  version,
  prompt,
  onClose,
  onSaved
}: {
  target: DraftReview;
  agentId: string;
  tenantId: string;
  version: number;
  prompt: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [value, setValue] = useState(target.text ?? prompt);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const matches =
    target.agentId === agentId && target.tenantId === tenantId && target.version === version;
  async function apply() {
    if (!matches || pending) return;
    setPending(true);
    setError('');
    try {
      await apiCommand(
        '/api/v1/agents/draft/conversations/apply',
        { sessionId: target.sessionId, expectedVersion: target.version, prompt: value },
        { query: { agentId } }
      );
      await onSaved();
      onClose();
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message.trim() : '';
      setError(raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy('草稿修改失败'));
    } finally {
      setPending(false);
    }
  }
  return (
    <Modal
      open
      title={interfaceCopy('核对草稿修改')}
      overlaySize="form"
      okText={interfaceCopy('写入当前草稿')}
      confirmLoading={pending}
      okButtonProps={{ disabled: !matches || !value.trim() || value.trim() === prompt }}
      onOk={() => void apply()}
      onCancel={() => {
        if (!pending) onClose();
      }}
    >
      <Form layout="vertical">
        <Form.Item label={interfaceCopy('当前系统提示词')}>
          <p>{prompt}</p>
        </Form.Item>
        <Form.Item label={interfaceCopy('拟写入的系统提示词')}>
          <Input.TextArea
            aria-label={interfaceCopy('拟写入的系统提示词')}
            value={value}
            maxLength={8000}
            autoSize={{ minRows: 4, maxRows: 12 }}
            onChange={(event) => setValue(event.target.value)}
          />
        </Form.Item>
      </Form>
      {!matches || error ? (
        <Alert type="error" title={error || interfaceCopy('目标或草稿修订已变化，请重新核对。')} />
      ) : null}
    </Modal>
  );
}

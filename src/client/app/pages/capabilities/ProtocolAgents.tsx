import { useId, useRef, useState } from 'react';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Network, Terminal } from 'lucide-react';
import { Alert, Button, Form, Input, Modal, MultilineInput } from '@keeco/components/basic';
import {
  CapabilityList,
  CapabilityListItem
} from '@keeco/components/advanced/market/CapabilityList';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { hostNavigate } from '@keeco/shared/pluginUI/hostNavigate';
import { protocolAgentsPath, type useProtocolAgents } from '@keeco/shared/api/protocolAgents';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { agentMentionNavigationState } from '@keeco/shared/pluginUI/agentLaunchNavigation';
import { protocolAgentSummarySchema, type ProtocolAgentSummary } from '@keeco/contracts';

type Directory = ReturnType<typeof useProtocolAgents>;
export function AgentProtocolDialog({
  protocol,
  directory,
  onClose,
  onAdded
}: {
  protocol: ProtocolAgentSummary['protocol'];
  directory: Directory;
  onClose(): void;
  onAdded(): void;
}) {
  const client = useQueryClient();
  const form = useId();
  const [name, setName] = useState('');
  const [source, setSource] = useState('');
  const [args, setArgs] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const mobile = useMobileForm();
  const a2a = protocol === 'A2A';
  async function submit() {
    if (pending.current || !source.trim()) return;
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      const body = {
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(a2a
          ? { protocol, cardUrl: source.trim() }
          : {
              protocol,
              command: source.trim(),
              args: args.split(/\r?\n/).filter((line) => line.length > 0)
            })
      };
      const agent = protocolAgentSummarySchema.parse(await apiCommand(protocolAgentsPath, body));
      await client.cancelQueries({ queryKey: directory.key });
      client.setQueryData<ProtocolAgentSummary[]>(directory.key, (previous = []) => [
        ...previous.filter((row) => row.id !== agent.id),
        agent
      ]);
      void client.invalidateQueries({ queryKey: directory.key });
      onAdded();
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.status === 422
          ? cause.originalMessage
          : copy('接入失败，请检查配置和桌面宿主连接后重试。')
      );
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return (
    <Modal
      open
      title={copy(a2a ? '接入远程智能体' : '接入本机智能体')}
      onCancel={onClose}
      overlaySize="prompt"
      closable={!saving}
      maskClosable={!saving}
      keyboard={!saving}
      footer={
        <>
          <Button className="keeco-decision-cancel" onClick={onClose} disabled={saving}>
            {copy('取消')}
          </Button>
          <Button
            type="primary"
            htmlType="submit"
            form={form}
            loading={saving}
            disabled={!source.trim()}
          >
            {copy('接入')}
          </Button>
        </>
      }
    >
      <Form
        id={form}
        layout={mobile ? 'vertical' : 'horizontal'}
        labelCol={mobile ? undefined : { flex: '136px' }}
        labelAlign="left"
        labelWrap
        colon={false}
        onFinish={() => void submit()}
      >
        <Form.Item
          label={copy(a2a ? 'Agent Card 地址' : '本地启动命令')}
          required
          extra={a2a ? copy('支持同源的 A2A 1.0 JSON-RPC 接口。') : undefined}
          htmlFor={form + '-source'}
        >
          <Input
            id={form + '-source'}
            autoFocus
            required
            type={a2a ? 'url' : 'text'}
            value={source}
            onChange={(e) => setSource(e.target.value)}
            placeholder={
              a2a ? 'https://example.com/.well-known/agent-card.json' : '/usr/local/bin/my-agent'
            }
          />
        </Form.Item>
        {!a2a && (
          <Form.Item
            label={copy('启动参数')}
            htmlFor={form + '-args'}
            extra={copy('每行一个参数，参数中的空格会保留。')}
          >
            <MultilineInput
              id={form + '-args'}
              value={args}
              rows={3}
              onChange={(e) => setArgs(e.target.value)}
              placeholder={'--profile\nmy profile'}
            />
          </Form.Item>
        )}
        <Form.Item label={copy('显示名称（可选）')} htmlFor={form + '-name'}>
          <Input
            id={form + '-name'}
            maxLength={160}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={copy(a2a ? '使用 Agent Card 中的名称' : '使用启动程序名称')}
          />
        </Form.Item>
        {a2a && <Form.Item label={copy('接入方式')}>{protocol}</Form.Item>}
        {error && <Alert type="error" showIcon title={error} />}
      </Form>
    </Modal>
  );
}

export function ProtocolAgentsList({
  agents,
  directory
}: {
  agents: ProtocolAgentSummary[];
  directory: Directory;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [removing, setRemoving] = useState<ProtocolAgentSummary>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    if (!removing || busy) return;
    setBusy(true);
    setError('');
    try {
      await apiCommand(protocolAgentsPath + '/' + removing.id + '/remove');
      await client.invalidateQueries({ queryKey: directory.key });
      setRemoving(undefined);
    } catch {
      setError(copy('移除失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }
  if (!agents.length) return null;
  return (
    <CapabilityList title={copy('已接入的智能体')}>
      {agents.map((agent) => (
        <CapabilityListItem
          key={agent.id}
          name={agent.name}
          icon={agent.protocol === 'A2A' ? <Network /> : <Terminal />}
          meta={agent.protocol}
          actions={
            <>
              <Button
                onClick={() => {
                  const state = agentMentionNavigationState({
                    id: 'external:registered:' + agent.id,
                    name: agent.name
                  });
                  // Inside the market main tab the private router owns no /session route.
                  if (!hostNavigate('/session', state)) navigate('/session', { state });
                }}
              >
                {copy('发起会话')}
              </Button>
              <Button
                type="text"
                aria-label={copy('移除') + ' ' + agent.name}
                onClick={() => {
                  setError('');
                  setRemoving(agent);
                }}
              >
                {copy('移除')}
              </Button>
            </>
          }
        />
      ))}
      {removing && (
        <Modal
          open
          title={copy('移除智能体') + ' · ' + removing.name}
          okText={copy('移除')}
          cancelText={copy('取消')}
          confirmLoading={busy}
          onOk={() => void remove()}
          onCancel={() => {
            if (!busy) setRemoving(undefined);
          }}
        >
          <p>{copy('移除后可以重新接入此智能体。')}</p>
          <dl className="capability-import-facts">
            <div>
              <dt>{copy('接入方式')}</dt>
              <dd>{removing.protocol}</dd>
            </div>
          </dl>
          {error && <Alert type="error" title={error} />}
        </Modal>
      )}
    </CapabilityList>
  );
}

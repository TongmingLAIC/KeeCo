import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { LocalizedTextInput } from '@keeco/components/advanced/LocalizedTextInput';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  Alert,
  Button,
  Descriptions,
  Flex,
  Form,
  Modal,
  PrimaryActionButton,
  StatusNotice,
  Result,
  Tag,
  Typography
} from '@keeco/components/basic';
import { Bot, Rocket } from 'lucide-react';
import { useEffect, useState } from 'react';
import { AgentPublishFlowError, type AgentPublishProgress } from '../model/agentPublishFlow';
import './PublishAgentModal.css';

const { Paragraph, Text } = Typography;

interface PublishAgentFormValues {
  releaseNotes?: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
}

interface PublishAgentModalProps {
  open: boolean;
  agentName: string;
  memoryEnabled: boolean;
  sandboxEnabled: boolean;
  enterprise?: boolean;
  onClose: () => void;
  /**
   * T7 用于会话: activates the caller's OWN private use configuration — a
   * separate `audience:'personal'` release plus the installation pin. It is
   * NOT an install of the store release this modal just created.
   */
  onUsePersonal?: () => Promise<void>;
  onPublish: (input: {
    releaseNotes: string;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    onProgress: (progress: AgentPublishProgress) => void;
  }) => Promise<unknown>;
}

export function PublishAgentModal({
  open,
  agentName,
  memoryEnabled,
  sandboxEnabled,
  enterprise = false,
  onClose,
  onPublish,
  onUsePersonal
}: PublishAgentModalProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [form] = Form.useForm<PublishAgentFormValues>();
  const [progress, setProgress] = useState<AgentPublishProgress>();
  const [error, setError] = useState<string>();
  const [published, setPublished] = useState(false);
  const [opening, setOpening] = useState(false);
  const publishing = Boolean(progress) && !published;

  useEffect(() => {
    if (open) return;
    form.resetFields();
    setProgress(undefined);
    setError(undefined);
    setPublished(false);
  }, [form, open]);

  async function publish() {
    await form.validateFields();
    const values = form.getFieldsValue(true) as PublishAgentFormValues;
    setError(undefined);
    setProgress({ stage: 'saving', title: interfaceCopy('正在保存当前配置') });
    try {
      await onPublish({
        releaseNotes: values.releaseNotes ?? '',
        i18n: values.i18n,
        onProgress: setProgress
      });
      setPublished(true);
      setProgress(undefined);
    } catch (publishError) {
      setProgress(undefined);
      setError(presentPublishError(publishError));
    }
  }

  const notes = (
    <Form form={form} layout="vertical" requiredMark={false}>
      <Form.Item
        name="releaseNotes"
        noStyle={enterprise}
        label={enterprise ? undefined : interfaceCopy('发布说明（可选）')}
      >
        <LocalizedTextInput
          field="releaseNotes"
          label={interfaceCopy('版本说明')}
          {...(enterprise ? { translationLabel: interfaceCopy('多语言设置') } : {})}
          multiline
        />
      </Form.Item>
    </Form>
  );
  const feedback = (
    <>
      {progress ? <Alert type="info" showIcon title={progress.title} /> : null}
      {error ? (
        <Alert type="error" showIcon title={interfaceCopy('发布没有完成')} description={error} />
      ) : null}
    </>
  );
  const notice = interfaceCopy('发布会保存当前配置。成员可见范围保持原设置。');
  const memory = memoryEnabled ? interfaceCopy('记忆已配置') : interfaceCopy('未配置记忆');
  const sandbox = sandboxEnabled ? interfaceCopy('沙箱已开启') : interfaceCopy('沙箱未开启');
  return (
    <Modal
      open={open}
      className={enterprise ? 'enterprise-agent-publish' : undefined}
      title={
        enterprise ? (
          <span className="record-overlay-title">
            <span aria-hidden>
              <Bot size={21} />
            </span>
            <span>{interfaceCopy('发布智能体')}</span>
          </span>
        ) : (
          interfaceCopy('发布智能体')
        )
      }
      overlaySize={enterprise ? 'standard' : 'compact'}
      closable={!publishing}
      mask={{ closable: !publishing }}
      keyboard={!publishing}
      onCancel={publishing ? undefined : onClose}
      footer={
        published
          ? null
          : [
              <Button key="cancel" disabled={publishing} onClick={onClose}>
                {interfaceCopy('取消')}
              </Button>,
              <PrimaryActionButton
                key="publish"
                icon={enterprise ? undefined : <Rocket size={15} />}
                loading={publishing}
                disabled={publishing}
                onClick={() => void publish()}
              >
                {interfaceCopy('确认发布')}
              </PrimaryActionButton>
            ]
      }
      destroyOnHidden
    >
      {published ? (
        <Result
          status="success"
          title={interfaceCopy('发布完成')}
          subTitle={
            enterprise
              ? interfaceCopy('可在「版本与发布」中调整成员使用范围。')
              : interfaceCopy('商店可见范围保持原设置。')
          }
          extra={
            <>
              {onUsePersonal ? (
                <PrimaryActionButton
                  loading={opening}
                  aria-label={interfaceCopy('用于会话')}
                  disabled={opening}
                  onClick={async () => {
                    setOpening(true);
                    setError(undefined);
                    try {
                      await onUsePersonal();
                    } catch (useError) {
                      setError(presentPublishError(useError));
                    } finally {
                      setOpening(false);
                    }
                  }}
                >
                  {interfaceCopy('用于会话')}
                </PrimaryActionButton>
              ) : null}
              <Button onClick={onClose}>{interfaceCopy('完成')}</Button>
              {error ? <Alert type="error" showIcon title={error} /> : null}
            </>
          }
        />
      ) : enterprise ? (
        <div className="agent-publish-summary">
          <FieldGrid
            columns={1}
            items={[
              { label: interfaceCopy('智能体'), value: agentName },
              {
                label: interfaceCopy('发布目标'),
                value: <span className="agent-publish-target">{interfaceCopy('正式版本')}</span>
              },
              {
                label: interfaceCopy('运行插件'),
                value: (
                  <Flex gap="small" wrap>
                    <span>{sandbox}</span>
                    <span>{memory}</span>
                  </Flex>
                )
              },
              { label: interfaceCopy('发布说明'), value: notes }
            ]}
          />
          <StatusNotice tone="info">{notice}</StatusNotice>
          {feedback}
        </div>
      ) : (
        <Flex vertical gap="middle">
          <div>
            <Text strong>{agentName}</Text>
            <Paragraph type="secondary">{notice}</Paragraph>
          </div>

          <Descriptions
            size="small"
            column={1}
            items={[
              {
                key: 'target',
                label: interfaceCopy('发布目标'),
                children: <Tag color="success">{interfaceCopy('正式版本')}</Tag>
              },
              {
                key: 'runtime',
                label: interfaceCopy('运行插件'),
                children: (
                  <Flex gap="small" wrap>
                    <Tag color={memoryEnabled ? 'processing' : 'default'}>{memory}</Tag>
                    <Tag color={sandboxEnabled ? 'processing' : 'default'}>{sandbox}</Tag>
                  </Flex>
                )
              }
            ]}
          />

          {notes}
          {feedback}
        </Flex>
      )}
    </Modal>
  );
}

function presentPublishError(error: unknown) {
  if (error instanceof AgentPublishFlowError) return error.message;
  if (error instanceof ApiError) {
    if (apiProblemCode(error) === 'agent_release_revoked')
      return interfaceCopy('此版本已撤销，请更新配置并发布新版本。');
    // The server names the exact unsupported semantics after the prefix;
    // surface them verbatim with the fix suggestion instead of the bare code.
    if (apiProblemCode(error) === 'native_execution_unsupported')
      return `${interfaceCopy('本机运行时尚不支持当前声明中的这些能力')}: ${nativeUnsupportedDetail(error)}。${interfaceCopy('请移除这些能力或改用支持的等价配置后重试；已发布版本不会受到影响。')}`;
    // 404 = this host never mounted the publish step. A capability boundary,
    // not a transient fault — say so instead of hinting at a retry.
    if (error.isNotFound)
      return interfaceCopy(
        '当前宿主没有提供此发布步骤所需的服务能力，无法在这里完成发布；已发布版本不受影响。'
      );
    // Network failure or server fault: retrying may help; published releases
    // stay untouched either way.
    if (error.status === 0 || error.status >= 500)
      return interfaceCopy('请稍后重试；当前已发布版本不会受到影响。');
    // Every other failure carries a server-readable reason; show it verbatim
    // instead of collapsing it into a generic retry hint.
    const detail = error.message.trim();
    if (detail && /[\u4e00-\u9fff]/u.test(detail)) return detail;
  }
  return interfaceCopy('请稍后重试；当前已发布版本不会受到影响。');
}

/** Keep the named conformance failures from the enriched server message;
 * other native_execution_unsupported variants keep their own server reason. */
function nativeUnsupportedDetail(error: ApiError) {
  const message = error.message.trim();
  const prefix = 'native declaration requests runtime semantics that are not implemented:';
  if (message.startsWith(prefix)) return message.slice(prefix.length).trim() || message;
  return message;
}

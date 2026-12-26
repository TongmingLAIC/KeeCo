import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { localizedAssetField } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LocalizedTextInput } from '@keeco/components/advanced/LocalizedTextInput';

import { i18n as assetI18n } from '@keeco/shared/i18n';
import { PrimaryActionButton } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import {
  Alert,
  App,
  Button,
  ConfirmActionButton,
  Drawer,
  Empty,
  Form,
  Input,
  Modal,
  Radio,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { Rocket, ShieldCheck, Workflow } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  workflowAuthoring,
  type WorkflowAuthoring
} from '@keeco/shared/pluginUI/workflowAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import {
  type WorkflowProductionRelease,
  type WorkflowProductionRuntimeRevision,
  type WorkflowReleaseChannel
} from '@keeco/shared/api/types/workflow';
import { formatFullDateTime } from '@keeco/shared/domain';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { WorkflowReleaseRun } from './WorkflowReleaseRun';

const { Text } = Typography;
const { TextArea } = Input;

interface WorkflowReleaseFormValues {
  channel: WorkflowReleaseChannel;
  releaseNotes: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  rolloutConstraints?: string;
  environmentId: string;
}

const CHANNEL_LABELS: Record<WorkflowReleaseChannel, string> = {
  stable: '正式发布',
  beta: '测试发布',
  canary: '灰度发布'
};

function publishErrorMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : '';
  const code = error instanceof ApiError ? apiProblemCode(error) : detail;
  if (code === 'agent_release_revoked')
    return interfaceCopy('此版本已撤销，请更新配置并发布新版本。');
  if (code?.startsWith('evidence_missing.'))
    return code === 'evidence_missing.safety'
      ? '这份工作流要求安全校验，但尚未提供对应的校验记录。完成校验后才能正式发布。'
      : '这份工作流要求的校验尚未全部完成，请补齐对应校验记录后再发布。';
  if (code === 'plugin_definition_mismatch')
    return '节点引用的插件版本已变化，请在对应节点重新选择插件并保存后发布。';
  if (/^workflow_plugin_(resolution|provider)_/.test(code ?? ''))
    return '工作流引用的插件尚未准备完成，请检查插件是否已安装、可用，再重新发布。';
  if (/^[a-z][a-z0-9_]+$/.test(detail)) return '工作流暂时无法发布，请检查工作流配置后重试。';
  return /[\u3400-\u9fff]/u.test(detail) ? detail : '工作流发布失败，请检查模型和插件配置后重试。';
}

export function WorkflowReleaseDrawer({
  enterprise = false,
  open,
  workflowId,
  workflowName,
  prepareCandidate,
  onReleaseChanged,
  onClose
}: {
  enterprise?: boolean;
  open: boolean;
  workflowId: string;
  workflowName?: string;
  prepareCandidate: () => ReturnType<WorkflowAuthoring['workflowApi']['createProductionCandidate']>;
  onReleaseChanged?: () => Promise<void>;
  onClose: () => void;
}) {
  if (!workflowAuthoring) return open ? <UnavailableSurface /> : null;
  const { workflowApi } = workflowAuthoring;
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message, modal } = App.useApp();
  const [form] = Form.useForm<WorkflowReleaseFormValues>();
  const [releases, setReleases] = useState<WorkflowProductionRelease[]>([]);
  const [publishError, setPublishError] = useState<string>();
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyFailed, setHistoryFailed] = useState(false);
  const historyRequest = useRef(0);
  const [publishing, setPublishing] = useState(false);
  const [revokingId, setRevokingId] = useState<string>();
  const [progress, setProgress] = useState<string>();
  const [runtime, setRuntime] = useState<WorkflowProductionRuntimeRevision>();
  const [runReleaseId, setRunReleaseId] = useState<string>();
  const loadReleases = useCallback(async () => {
    const request = ++historyRequest.current;
    setLoadingHistory(true);
    setHistoryFailed(false);
    try {
      const history = await workflowApi.listProductionReleases(workflowId);
      if (request === historyRequest.current) setReleases(history);
    } catch {
      if (request === historyRequest.current) setHistoryFailed(true);
    } finally {
      if (request === historyRequest.current) setLoadingHistory(false);
    }
  }, [workflowId]);

  useEffect(() => {
    if (!open) return;
    form.setFieldsValue({
      channel: form.getFieldValue('channel') ?? 'stable',
      environmentId: form.getFieldValue('environmentId') || 'production'
    });
    void loadReleases();
    return () => {
      historyRequest.current += 1;
    };
  }, [form, loadReleases, open]);

  async function publish() {
    try {
      await form.validateFields();
      const values = form.getFieldsValue(true) as WorkflowReleaseFormValues;
      setPublishError(undefined);
      setPublishing(true);
      setRuntime(undefined);
      setProgress('正在保存当前工作流');
      const candidate = await prepareCandidate();
      setProgress('正在检查工作流');
      const evidence = await workflowApi.validateProductionCandidate(
        workflowId,
        candidate.candidate.id
      );
      const failed = evidence.find(({ result }) => result !== 'passed');
      if (failed) {
        throw new Error(
          failed.findings[0]?.message || failed.reasonCodes[0] || `生产校验未通过：${failed.suite}`
        );
      }
      setProgress('正在准备发布');
      const admission = await workflowApi.admitProductionCandidate(
        workflowId,
        candidate.candidate.id
      );
      if (admission.decision.outcome !== 'approved' || !admission.revision) {
        throw new Error(admission.decision.reasonCodes[0] || '生产准入未通过');
      }
      setProgress('正在发布');
      const publication = await workflowApi.createProductionRelease(workflowId, {
        revisionId: admission.revision.id,
        channel: values.channel,
        releaseNotes: values.releaseNotes ?? '',
        i18n: values.i18n,
        rolloutConstraints: (values.rolloutConstraints ?? '')
          .split('\n')
          .map((value) => value.trim())
          .filter(Boolean),
        environmentId: values.environmentId.trim(),
        executionMode: 'auto'
      });
      setRuntime(publication.runtimeRevision);
      setProgress(undefined);
      form.setFieldValue('releaseNotes', '');
      form.setFieldValue('rolloutConstraints', '');
      await Promise.all([loadReleases(), onReleaseChanged?.()]);
      message.success('工作流已发布，可开始使用');
    } catch (error) {
      if (isFormValidationError(error)) return;
      setProgress(undefined);
      setPublishError(publishErrorMessage(error));
    } finally {
      setPublishing(false);
    }
  }

  async function revoke(release: WorkflowProductionRelease) {
    setRevokingId(release.id);
    try {
      await workflowApi.revokeProductionRelease(workflowId, release.id, 'operator_rollback');
      setRunReleaseId((selected) => (selected === release.id ? undefined : selected));
      setRuntime((previous) => (previous?.workflowReleaseId === release.id ? undefined : previous));
      message.success('该工作流发布已撤销，后续运行将不再接纳');
      await Promise.all([loadReleases(), onReleaseChanged?.()]);
    } catch (error) {
      const raw = error instanceof Error ? error.message.trim() : '';
      message.error(
        raw && /[\u4e00-\u9fff]/u.test(raw)
          ? raw
          : interfaceCopy('撤销失败，请确认发布仍处于生效状态')
      );
      throw error;
    } finally {
      setRevokingId(undefined);
    }
  }

  function closeDrawer() {
    setRunReleaseId(undefined);
    onClose();
  }

  function releaseIdentity(release: WorkflowProductionRelease) {
    return (
      <Space orientation="vertical" size="small">
        <Text strong>{workflowName || workflowId}</Text>
        <Text type="secondary">
          {CHANNEL_LABELS[release.channel]} · {formatFullDateTime(release.createdAt)}
        </Text>
      </Space>
    );
  }

  const publishButton = (
    <PrimaryActionButton
      icon={<ShieldCheck size={15} />}
      loading={publishing}
      onClick={() => void publish()}
    >
      {interfaceCopy('校验并发布')}
    </PrimaryActionButton>
  );
  return (
    <Drawer
      open={open}
      onClose={closeDrawer}
      overlaySize="standard"
      title={
        enterprise ? (
          <span className="workflow-enterprise-settings-title">
            <Rocket size={20} aria-hidden />
            {interfaceCopy('发布工作流')}
          </span>
        ) : (
          interfaceCopy('发布工作流')
        )
      }
      rootClassName={enterprise ? 'workflow-enterprise-release' : undefined}
      footer={
        enterprise ? (
          <div className="workflow-enterprise-settings-actions">
            <Button onClick={closeDrawer}>{interfaceCopy('取消')}</Button>
            {publishButton}
          </div>
        ) : undefined
      }
      className="agent-workbench-release-drawer"
    >
      {enterprise ? (
        <div className="workflow-enterprise-release-summary">
          <strong>{workflowName || interfaceCopy('发布当前内容')}</strong>
          <span>{interfaceCopy('发布前会检查工作流是否可用。发布后，新执行将使用本次内容。')}</span>
        </div>
      ) : (
        <Alert
          type="info"
          showIcon
          title={workflowName || interfaceCopy('发布当前内容')}
          description={interfaceCopy('发布前会检查工作流是否可用。发布后，新执行将使用本次内容。')}
        />
      )}
      <section className="agent-workbench-release-form">
        <Space>
          <Rocket size={18} />
          <Text strong>{interfaceCopy('发布当前工作流')}</Text>
        </Space>
        <Form
          form={form}
          layout={enterprise ? 'horizontal' : 'vertical'}
          labelAlign="left"
          labelCol={enterprise ? { span: 7 } : undefined}
          colon={enterprise ? false : undefined}
          initialValues={{ channel: 'stable', environmentId: 'production' }}
          requiredMark={false}
        >
          <Disclosure open={enterprise || undefined}>
            <Disclosure.Summary>{interfaceCopy('高级发布设置')}</Disclosure.Summary>
            <Form.Item name="channel" label={interfaceCopy('发布方式')}>
              <Radio.Group
                optionType="button"
                buttonStyle="solid"
                options={Object.entries(CHANNEL_LABELS).map(([value, label]) => ({ value, label }))}
              />
            </Form.Item>
          </Disclosure>
          <Form.Item name="releaseNotes" label={interfaceCopy('更新说明')}>
            <LocalizedTextInput
              field="releaseNotes"
              label={interfaceCopy('版本说明')}
              translationLabel={interfaceCopy('多语言版本说明')}
              multiline
            />
          </Form.Item>
          <Disclosure open={enterprise || undefined}>
            <Disclosure.Summary>{interfaceCopy('发布范围与环境')}</Disclosure.Summary>
            <Form.Item name="rolloutConstraints" label={interfaceCopy('发布范围规则')}>
              <TextArea
                autoSize={{ minRows: 2, maxRows: 5 }}
                placeholder={interfaceCopy('每行一条；留空时使用默认范围')}
              />
            </Form.Item>
            <Form.Item
              name="environmentId"
              label={interfaceCopy('运行环境')}
              rules={[{ required: true, whitespace: true, message: '请输入运行环境' }]}
            >
              <Input placeholder="production" maxLength={128} />
            </Form.Item>
          </Disclosure>
          {progress ? <Alert type="info" showIcon title={progress} /> : null}
          {publishError ? (
            <Alert
              type="error"
              showIcon
              title={interfaceCopy('工作流尚未发布')}
              description={publishError}
            />
          ) : null}
          {runtime ? (
            <Alert
              type="success"
              showIcon
              title={interfaceCopy('工作流已发布')}
              description={interfaceCopy('新执行将使用已发布内容。')}
            />
          ) : null}
          {!enterprise && publishButton}
        </Form>
      </section>
      <section className="agent-workbench-release-form">
        <Space>
          <Text strong>{interfaceCopy('发布记录')}</Text>
          <Tag>
            {releases.length} {interfaceCopy(' 个')}
          </Tag>
        </Space>
        {loadingHistory ? (
          <ContentLoadingIsolation>
            <ContentState busy title={interfaceCopy('读取中')} />
          </ContentLoadingIsolation>
        ) : historyFailed ? (
          <Alert
            type="error"
            showIcon
            title={interfaceCopy('发布记录读取失败')}
            action={<Button onClick={() => void loadReleases()}>{interfaceCopy('重试')}</Button>}
          />
        ) : releases.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={interfaceCopy('暂无发布记录')} />
        ) : (
          <div className="agent-workbench-release-items">
            {releases.map((release) => (
              <div
                key={release.id}
                className="agent-workbench-release-item agent-workbench-workflow-release-item"
              >
                <div>
                  <Space>
                    <Tag color={release.channel === 'stable' ? 'green' : 'blue'}>
                      {CHANNEL_LABELS[release.channel]}
                    </Tag>
                    {release.revoked ? <Tag>{interfaceCopy('已撤销')}</Tag> : null}
                  </Space>
                  <Text type="secondary">
                    {`${localizedAssetField(release, 'releaseNotes', assetI18n.language) || '无更新说明'} · 发布人 ${release.createdBy} · ${formatFullDateTime(
                      release.createdAt
                    )}${
                      release.revoked
                        ? ` · 撤销：${release.revocationReasonCode || '未说明'} · ${
                            release.revokedBy ? `撤销人 ${release.revokedBy} · ` : ''
                          }${release.revokedAt ? formatFullDateTime(release.revokedAt) : '时间未知'}`
                        : ''
                    }`}
                  </Text>
                </div>
                {release.revoked ? null : (
                  <Space>
                    {release.runtimeRevisionId ? (
                      <Button onClick={() => setRunReleaseId(release.id)}>
                        {interfaceCopy('运行此版本')}
                      </Button>
                    ) : null}
                    {enterprise ? (
                      <ConfirmActionButton
                        type="link"
                        danger
                        confirmationTone="danger"
                        confirmTitle={
                          <span className="workflow-enterprise-revoke-title">
                            {interfaceCopy('撤销工作流发布')}
                          </span>
                        }
                        confirmContent={
                          <div className="workflow-enterprise-revoke-content">
                            <p>{interfaceCopy('新执行将不再使用该发布，历史记录仍会保留。')}</p>
                            <dl>
                              <div>
                                <dt>工作流</dt>
                                <dd>{workflowName || workflowId}</dd>
                              </div>
                              <div>
                                <dt>版本</dt>
                                <dd>
                                  {CHANNEL_LABELS[release.channel]} ·{' '}
                                  {formatFullDateTime(release.createdAt)}
                                </dd>
                              </div>
                            </dl>
                          </div>
                        }
                        confirmLabel={interfaceCopy('确认撤销')}
                        onConfirm={() => revoke(release)}
                      >
                        {interfaceCopy('撤销')}
                      </ConfirmActionButton>
                    ) : (
                      <Button
                        danger
                        type="link"
                        loading={revokingId === release.id}
                        onClick={() =>
                          modal.confirm({
                            title: interfaceCopy('撤销工作流发布'),
                            content: (
                              <>
                                {releaseIdentity(release)}
                                <p>{interfaceCopy('新执行将不再使用该发布，历史记录仍会保留。')}</p>
                              </>
                            ),
                            okText: interfaceCopy('确认撤销'),
                            okButtonProps: { danger: true },
                            cancelText: interfaceCopy('取消'),
                            onOk: () => revoke(release)
                          })
                        }
                      >
                        {interfaceCopy('撤销')}
                      </Button>
                    )}
                  </Space>
                )}
                {open && !release.revoked && runReleaseId === release.id ? (
                  <Modal
                    open
                    centered
                    className={
                      enterprise ? 'enterprise-foreground workflow-enterprise-run' : undefined
                    }
                    title={
                      enterprise ? (
                        <span className="workflow-enterprise-settings-title">
                          <Workflow size={20} aria-hidden />
                          {interfaceCopy('运行工作流')}
                        </span>
                      ) : (
                        interfaceCopy('运行工作流')
                      )
                    }
                    overlaySize="standard"
                    footer={null}
                    onCancel={() => setRunReleaseId(undefined)}
                  >
                    {enterprise ? (
                      <div className="workflow-enterprise-run-content">
                        <dl>
                          <div>
                            <dt>名称</dt>
                            <dd>{workflowName || workflowId}</dd>
                          </div>
                          <div>
                            <dt>发布版本</dt>
                            <dd>
                              {CHANNEL_LABELS[release.channel]} ·{' '}
                              {formatFullDateTime(release.createdAt)}
                            </dd>
                          </div>
                        </dl>
                        <WorkflowReleaseRun
                          release={release}
                          onSessionOpened={closeDrawer}
                          onDismiss={() => setRunReleaseId(undefined)}
                        />
                      </div>
                    ) : (
                      <Space orientation="vertical" size="large" style={{ width: '100%' }}>
                        {releaseIdentity(release)}
                        <WorkflowReleaseRun release={release} onSessionOpened={closeDrawer} />
                      </Space>
                    )}
                  </Modal>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>
    </Drawer>
  );
}

function isFormValidationError(value: unknown): value is { errorFields: unknown[] } {
  return Boolean(value && typeof value === 'object' && 'errorFields' in value);
}

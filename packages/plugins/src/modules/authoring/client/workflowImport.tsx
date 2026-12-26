import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  Col,
  Collapse,
  Form,
  Input,
  Radio,
  Row,
  Space,
  Tag,
  Typography,
  Upload,
  type UploadFile,
  type UploadProps
} from '@keeco/components/basic';
import { FileJson, UploadCloud } from 'lucide-react';
import { useState } from 'react';
import type { ImportWorkflowResult, WorkflowImportSource } from '@keeco/shared/api/types/workflow';
import { importDiagnosticLabel, importResolutionMessage } from '@keeco/shared/importDiagnostics';
import type { WorkflowSpec } from '@keeco/contracts/graph-definition';
import { useImportWorkflow } from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import {
  buildWorkflowKey,
  validAuthoringKey
} from '@keeco/plugins/authoring/client/agentWorkflow/authoringIdentity';
import { createInitialWorkflowSpec } from '@keeco/plugins/authoring/client/agentWorkflow/model/agentDraftFactory';
import { workflowFailureText } from '@keeco/plugins/authoring/client/agentWorkflow/model/workflowParseFailure';
import './workflowImport.css';

const { Paragraph, Text } = Typography;
const { Dragger } = Upload;

const MAX_EXTERNAL_EXPORT_BYTES = 700_000;

type UploadBeforeFile = Parameters<NonNullable<UploadProps['beforeUpload']>>[0];
type WorkflowImportKind = WorkflowImportSource['kind'];

interface ImportWorkflowValues {
  sourceKind: WorkflowImportKind;
  name: string;
  key?: string;
  description?: string;
}

export function buildExternalWorkflowImportSource(
  kind: WorkflowImportKind,
  raw: string,
  spec: WorkflowSpec
): WorkflowImportSource {
  const payload = {
    export: encodeBase64(raw),
    scaffold: {
      metadata: spec.metadata,
      executionRequirements: spec.executionRequirements,
      evaluationPolicy: spec.evaluationPolicy,
      observabilityPolicy: spec.observabilityPolicy,
      dependencyRequirements: spec.dependencyRequirements,
      graph: {
        schemas:
          kind === 'bisheng'
            ? [
                {
                  name: 'Value',
                  schema: {
                    type: 'string' as const,
                    enum: [],
                    properties: [],
                    required: []
                  }
                }
              ]
            : [],
        limits: spec.graph.limits
      }
    }
  };
  return kind === 'coze'
    ? { kind: 'coze', version: 'coze.canvas/v1', coze: payload }
    : { kind: 'bisheng', version: 'bisheng.flow/v1', bisheng: payload };
}

export function ExternalWorkflowImportForm({
  onImported,
  onCancel
}: {
  onImported(workflowId: string): void;
  onCancel?: () => void;
}) {
  const { message } = App.useApp();
  const [form] = Form.useForm<ImportWorkflowValues>();
  const importWorkflow = useImportWorkflow();
  const [exportText, setExportText] = useState('');
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [result, setResult] = useState<ImportWorkflowResult>();

  const pageDraft = useManagementFormDraft(true, importWorkflow.isPending);
  function resetResult() {
    pageDraft.changed();
    setResult(undefined);
  }

  async function readExport(file: UploadBeforeFile) {
    if (file.size > MAX_EXTERNAL_EXPORT_BYTES) {
      void message.error('文件超过 700KB，请导出单个工作流后重试');
      return Upload.LIST_IGNORE;
    }
    try {
      const raw = await file.text();
      const decoded: unknown = JSON.parse(raw);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error('导出文件的内容必须是一个 JSON 对象');
      }
      setExportText(raw);
      setFileList([
        {
          uid: file.uid,
          name: file.name,
          size: file.size,
          type: file.type,
          status: 'done',
          originFileObj: file
        }
      ]);
      if (!form.getFieldValue('name')) {
        form.setFieldValue('name', file.name.replace(/\.json$/i, ''));
      }
      resetResult();
    } catch (error) {
      void message.error(workflowFailureText(error, '导出文件不是有效的 JSON'));
    }
    return Upload.LIST_IGNORE;
  }

  async function submit() {
    try {
      const values = await form.validateFields();
      if (!exportText) {
        void message.error('请先上传导出文件');
        return;
      }
      const name = values.name.trim();
      const spec = createInitialWorkflowSpec({
        key: values.key?.trim() || buildWorkflowKey(name),
        name,
        goal:
          values.description?.trim() ||
          `从 ${values.sourceKind === 'coze' ? 'Coze' : 'BISHENG'} 导入的工作流`,
        sandbox: false
      });
      const imported = await importWorkflow.mutateAsync({
        name,
        source: buildExternalWorkflowImportSource(values.sourceKind, exportText, spec)
      });
      setResult(imported);
      if (imported.status === 'imported' && imported.workflow) {
        const workflowId = imported.workflow.id;
        void message.success('工作流导入完成');
        pageDraft.saved(() => onImported(workflowId));
        return;
      }
      void message.warning('导出内容中有无法自动转换的部分');
    } catch (error) {
      if (!isFormValidationError(error)) {
        void message.error(workflowFailureText(error, '工作流导入失败'));
      }
    }
  }

  return (
    <div className="workflow-import-form">
      <Form<ImportWorkflowValues>
        form={form}
        layout={onCancel ? 'horizontal' : 'vertical'}
        labelAlign={onCancel ? 'left' : undefined}
        colon={onCancel ? false : undefined}
        labelCol={onCancel ? { xs: { span: 24 }, sm: { span: 7 } } : undefined}
        requiredMark={false}
        initialValues={{ sourceKind: 'coze' }}
        onValuesChange={resetResult}
      >
        {onCancel && <p className="workflow-import-help">导入后请核对关联的企业模型和插件。</p>}
        <Form.Item
          name="sourceKind"
          label="来源平台"
          extra={
            onCancel ? undefined : '上传从对应平台导出的工作流 JSON；本平台不会连接或修改来源平台。'
          }
        >
          <Radio.Group buttonStyle="solid">
            <Radio.Button value="coze">Coze</Radio.Button>
            <Radio.Button value="bisheng">BISHENG</Radio.Button>
          </Radio.Group>
        </Form.Item>

        <Form.Item label="导出文件" required>
          <Dragger
            accept=".json,application/json"
            multiple={false}
            maxCount={1}
            fileList={fileList}
            beforeUpload={(file) => readExport(file)}
            onRemove={() => {
              setExportText('');
              setFileList([]);
              resetResult();
              return true;
            }}
            className="agent-create-upload"
          >
            {onCancel ? (
              <span className="workflow-import-file">
                <UploadCloud size={18} aria-hidden />
                点击或拖入 JSON 文件，最大 700KB
              </span>
            ) : (
              <>
                <UploadCloud size={24} aria-hidden />
                <Paragraph>点击或拖入 JSON 导出文件</Paragraph>
                <Text type="secondary">单个文件，最大 700KB</Text>
              </>
            )}
          </Dragger>
        </Form.Item>

        <Row gutter={[16, 0]}>
          <Col xs={24} md={12}>
            <Form.Item
              className="workflow-import-property"
              label="名称"
              name="name"
              rules={[
                { required: true, whitespace: true, message: '请输入工作流名称' },
                { max: 256, message: '名称不能超过 256 个字符' }
              ]}
            >
              <Input placeholder="例如：客户问题分流" />
            </Form.Item>
          </Col>
          <Col xs={24} md={12}>
            <Form.Item className="workflow-import-property" label="说明" name="description">
              <Input placeholder="选填，导入后可在工作流画布修改" />
            </Form.Item>
          </Col>
        </Row>

        {result?.status === 'needs_resolution' ? (
          <WorkflowImportDiagnostics result={result} />
        ) : null}

        <Collapse
          ghost
          className="agent-create-advanced"
          items={[
            {
              key: 'advanced',
              label: '高级设置',
              children: <WorkflowKeyField />
            }
          ]}
        />

        <div className="agent-create-actions">
          {onCancel && (
            <Button onClick={onCancel} disabled={importWorkflow.isPending}>
              取消
            </Button>
          )}
          <Button
            type="primary"
            icon={<FileJson size={15} />}
            loading={importWorkflow.isPending}
            onClick={() => void submit()}
          >
            校验并导入
          </Button>
        </div>
      </Form>
    </div>
  );
}

function WorkflowKeyField() {
  return (
    <Form.Item
      label="工作流标识符"
      name="key"
      extra="留空自动生成。用于接口调用与审计，创建后不可修改。"
      rules={[
        {
          validator: (_rule, value: string | undefined) => {
            const candidate = value?.trim();
            if (!candidate || validAuthoringKey(candidate)) return Promise.resolve();
            return Promise.reject(new Error('只能使用小写字母、数字、连字符和下划线'));
          }
        }
      ]}
    >
      <Input placeholder="留空自动生成" />
    </Form.Item>
  );
}

export function WorkflowImportDiagnostics({ result }: { result: ImportWorkflowResult }) {
  return (
    <div className="agent-create-import-result" aria-live="polite">
      {result.diagnosticCodes.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          title="导入诊断"
          description={
            <Space size={[4, 4]} wrap>
              {result.diagnosticCodes.map((code) => (
                <Tag key={code}>{importDiagnosticLabel(code)}</Tag>
              ))}
            </Space>
          }
        />
      ) : null}
      {result.resolutionItems.length > 0 ? (
        <div className="agent-create-diagnostic-list">
          {result.resolutionItems.map((item) => (
            <div
              className="agent-create-diagnostic-item"
              key={`${item.code}:${item.path}:${item.sourceElementId}`}
            >
              <div className="agent-create-diagnostic">
                <Text strong>{importResolutionMessage(item.code, item.message)}</Text>
                {item.path ? <Text code>{item.path}</Text> : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function encodeBase64(value: string) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16_384) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
  }
  return btoa(binary);
}

function isFormValidationError(error: unknown): error is { errorFields: unknown[] } {
  return Boolean(error && typeof error === 'object' && 'errorFields' in error);
}

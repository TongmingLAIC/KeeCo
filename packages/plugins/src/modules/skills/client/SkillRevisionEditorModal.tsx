import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { assetLocalization } from '@keeco/contracts';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { InboxOutlined } from '@ant-design/icons';
import { ApiError, type TenantSkillView } from '@keeco/shared/api';
import { tenantSkillsApi } from '@keeco/plugins/skills/client/api/endpoints';
import {
  useCreateTenantSkillRevision,
  useUploadTenantSkillAsset
} from '@keeco/plugins/skills/client/hooks/skills';
import {
  Alert,
  App,
  Button,
  Card,
  Form,
  FormSection,
  FormFull,
  Input,
  Modal,
  Select,
  Upload
} from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { useEffect, useRef, useState } from 'react';
import {
  SKILL_ASSET_MEDIA_TYPES,
  SKILL_INSTRUCTION_LIMIT_BYTES,
  byteSize,
  buildSkillRevisionManifest,
  inferSkillAssetDraft,
  skillRevisionUploadPlan,
  validateSkillRevisionDraft,
  type SkillRevisionDraftValues,
  type UploadedSkillAssetMeta
} from './skillRevisionDraft';

function revisionErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '请稍后重试';
}

const KIND_LABELS: Record<'reference' | 'code', string> = {
  reference: '参考资料',
  code: '脚本'
};

interface SkillRevisionEditorModalProps {
  open: boolean;
  inline?: boolean;
  skill: TenantSkillView | null;
  onClose: () => void;
}

/**
 * Append one immutable revision: the draft uploads every blob through the
 * content-addressed asset channel, then submits the manifest v2 closure that
 * pins exactly those digests. The server recomputes the closure, so a
 * mid-flight edit can never publish a manifest that drifts from its bytes.
 */
export default function SkillRevisionEditorModal({
  open,
  inline = false,
  skill,
  onClose
}: SkillRevisionEditorModalProps) {
  const compact = useMobileForm();
  const horizontal = inline && !compact;
  const { message } = App.useApp();
  const [form] = Form.useForm<SkillRevisionDraftValues>();
  const instructionBytes = byteSize(Form.useWatch('instruction', form) ?? '');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [missing, setMissing] = useState<{
    digest: string;
    path: string;
    mediaType: string;
  } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [baseRevision, setBaseRevision] = useState<{ id: string | null; number: number }>({
    id: null,
    number: 0
  });
  const [submitting, setSubmitting] = useState(false);
  const [dirty, setDirty] = useState(false);
  const pageDraft = useManagementFormDraft(open, submitting);
  const loadedSkillId = useRef<string | undefined>(undefined);
  const uploadAsset = useUploadTenantSkillAsset();
  const createRevision = useCreateTenantSkillRevision();

  useEffect(() => {
    if (!open || !skill) {
      loadedSkillId.current = undefined;
      return;
    }
    if (loadedSkillId.current === skill.id) return;
    form.resetFields();
    setDirty(false);
    setLoadError('');
    setMissing(null);
    setBaseRevision({ id: skill.latestRevisionId ?? null, number: skill.latestRevisionNumber });
    if (!skill.latestRevisionId) {
      loadedSkillId.current = skill.id;
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError('');
    void (async () => {
      const revision = await tenantSkillsApi.getSkillRevision(skill.latestRevisionId!);
      const manifest = revision.manifest;
      if (!manifest) throw new Error('技能正文尚未生成');
      const digests = new Set([
        ...(manifest.assets ?? []).map((asset) => asset.contentDigest),
        manifest.inputSchemaDigest,
        manifest.outputSchemaDigest
      ]);
      const contents = new Map(
        await Promise.all(
          Array.from(digests, async (digest) => {
            try {
              return [
                digest,
                await tenantSkillsApi.readSkillAsset(digest, skill.latestRevisionId, skill.tenantId)
              ] as const;
            } catch (error) {
              if (active && error instanceof ApiError && [404, 422].includes(error.status)) {
                const asset = manifest.assets?.find((item) => item.contentDigest === digest);
                const path =
                  asset?.path ??
                  (manifest.inputSchemaDigest === digest ? '输入 Schema' : '输出 Schema');
                setMissing({ digest, path, mediaType: asset?.mediaType ?? 'application/json' });
              }
              throw error;
            }
          })
        )
      );
      const instruction = manifest.assets?.find((asset) => asset.path === manifest.entry);
      const values: SkillRevisionDraftValues = {
        instruction: instruction
          ? contents.get(instruction.contentDigest)!
          : (manifest.instructionTemplate ?? ''),
        inputSchema: contents.get(manifest.inputSchemaDigest)!,
        outputSchema: contents.get(manifest.outputSchemaDigest)!,
        pluginKeys: manifest.pluginKeys ?? [],
        operations: manifest.operations,
        assets: (manifest.assets ?? [])
          .filter((asset) => asset.kind !== 'instruction')
          .map((asset) => ({
            path: asset.path,
            kind: asset.kind as 'reference' | 'code',
            mediaType: asset.mediaType,
            content: contents.get(asset.contentDigest)!
          }))
      };
      if (active) {
        form.setFieldsValue(values);
        loadedSkillId.current = skill.id;
      }
    })()
      .catch((error: unknown) => {
        if (active) setLoadError(revisionErrorMessage(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, skill, form, loadAttempt]);

  function closeEditor() {
    if (submitting) return;
    onClose();
    if (inline) return;
    form.resetFields();
    setDirty(false);
  }

  async function submitRevision() {
    if (!skill || loading || loadError || submitting) return;
    let values: SkillRevisionDraftValues;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    const draftError = validateSkillRevisionDraft(values);
    if (draftError) {
      void message.error(draftError);
      return;
    }

    setSubmitting(true);
    const progressKey = 'skill-revision-upload';
    try {
      const plan = skillRevisionUploadPlan(values);
      const uploaded: UploadedSkillAssetMeta[] = [];
      const storedByContent = new Map<string, UploadedSkillAssetMeta>();
      for (let index = 0; index < plan.length; index += 1) {
        const item = plan[index]!;
        const existing = storedByContent.get(item.content);
        if (existing) {
          uploaded.push(existing);
          continue;
        }
        void message.open({
          key: progressKey,
          type: 'loading',
          content: `正在上传 ${item.label}（${index + 1}/${plan.length}）`
        });
        const stored = await uploadAsset.mutateAsync({
          content: item.content,
          enterpriseId: skill.tenantId,
          mediaType: item.mediaType
        });
        storedByContent.set(item.content, stored);
        uploaded.push(stored);
      }
      const [instruction, inputSchema, outputSchema, ...assets] = uploaded;
      const manifest = buildSkillRevisionManifest(values, {
        instruction: instruction!,
        inputSchema: inputSchema!,
        outputSchema: outputSchema!,
        assets
      });
      const saved = await createRevision.mutateAsync({
        skillId: skill.id,
        enterpriseId: skill.tenantId,
        expectedLatestRevisionId: baseRevision.id,
        manifest: { ...manifest, ...assetLocalization(skill) }
      });
      void message.open({
        key: progressKey,
        type: 'success',
        content: `内容版本 ${saved.revisionNumber} 已保存，新的选用使用该版本`
      });
      pageDraft.saved(onClose);
      form.resetFields();
      setDirty(false);
    } catch (error) {
      void message.open({
        key: progressKey,
        type: 'error',
        content: `保存失败：${revisionErrorMessage(error)}`
      });
    } finally {
      setSubmitting(false);
    }
  }

  const fields = (
    <>
      {!inline && baseRevision.id && (
        <p className="keeco-skill-revision-base">
          基于内容版本 {baseRevision.number || '—'}
          {dirty && <span> · 未保存修改</span>}
        </p>
      )}
      {loadError ? (
        <Alert
          type="error"
          title={loadError}
          action={
            <>
              <Button
                disabled={submitting}
                onClick={() => setLoadAttempt((attempt) => attempt + 1)}
              >
                重试
              </Button>
              {missing && (
                <Upload
                  showUploadList={false}
                  disabled={submitting}
                  beforeUpload={(file) => {
                    setSubmitting(true);
                    void tenantSkillsApi
                      .uploadSkillAsset(file, missing.mediaType, {
                        expectedDigest: missing.digest,
                        enterpriseId: skill?.tenantId
                      })
                      .then(() => setLoadAttempt((attempt) => attempt + 1))
                      .catch((error: unknown) => setLoadError(revisionErrorMessage(error)))
                      .finally(() => setSubmitting(false));
                    return false;
                  }}
                >
                  <Button disabled={submitting}>恢复原文件 · {missing.path}</Button>
                </Upload>
              )}
            </>
          }
        />
      ) : null}
      <Form
        form={form}
        layout={horizontal ? 'horizontal' : 'vertical'}
        colon={false}
        labelAlign="left"
        labelCol={horizontal ? { flex: '24%' } : undefined}
        wrapperCol={horizontal ? { flex: '1' } : undefined}
        onValuesChange={() => {
          setDirty(true);
          pageDraft.changed();
        }}
        initialValues={{
          pluginKeys: [],
          operations: ['invoke'],
          assets: [],
          inputSchema: '{"type":"object"}',
          outputSchema: '{"type":"object"}'
        }}
        disabled={submitting || loading || Boolean(loadError)}
      >
        {inline && (
          <>
            <Form.Item label="基于版本">
              {baseRevision.id ? '第 ' + baseRevision.number + ' 版' : '首次编写'}
              {dirty && <span> · 未保存修改</span>}
            </Form.Item>
            <Form.Item label="当前文件">
              <Input readOnly value="SKILL.md" />
            </Form.Item>
          </>
        )}
        <Form.Item
          name="instruction"
          label={inline ? '技能正文' : '指令正文（SKILL.md）'}
          extra={
            !inline &&
            `内容大小 ${instructionBytes.toLocaleString()} 字节 · 上限 ${SKILL_INSTRUCTION_LIMIT_BYTES / 1024} KB`
          }
          validateFirst
          rules={[
            { required: true, message: '请填写指令正文' },
            {
              max: SKILL_INSTRUCTION_LIMIT_BYTES,
              transform: (value: string) => byteSize(value ?? ''),
              type: 'number',
              message: '指令正文不能超过 64 KB'
            }
          ]}
        >
          <Input.TextArea
            rows={inline ? 4 : 10}
            placeholder={
              '面向模型的执行说明，建议包含：\n## 何时使用\n## 输入\n## 步骤\n## 输出\n## 边界'
            }
          />
        </Form.Item>
        {inline && (
          <>
            <Form.Item label="内容大小">
              <span role="status">{instructionBytes.toLocaleString()} 字节</span>
            </Form.Item>
            <Form.Item label="内容上限">{SKILL_INSTRUCTION_LIMIT_BYTES / 1024} KB</Form.Item>
          </>
        )}
        <Disclosure>
          <Disclosure.Summary>高级设置</Disclosure.Summary>
          <Form.Item
            name="inputSchema"
            label="输入 Schema（JSON）"
            rules={[
              { required: true, message: '请填写输入 Schema' },
              {
                validator: (_, value: string) => {
                  if (!value) return Promise.resolve();
                  try {
                    JSON.parse(value);
                    return Promise.resolve();
                  } catch {
                    return Promise.reject(new Error('输入 Schema 必须是合法 JSON'));
                  }
                }
              }
            ]}
          >
            <Input.TextArea
              rows={5}
              placeholder='{"type":"object","properties":{},"required":[]}'
            />
          </Form.Item>
          <Form.Item
            name="outputSchema"
            label="输出 Schema（JSON）"
            rules={[
              { required: true, message: '请填写输出 Schema' },
              {
                validator: (_, value: string) => {
                  if (!value) return Promise.resolve();
                  try {
                    JSON.parse(value);
                    return Promise.resolve();
                  } catch {
                    return Promise.reject(new Error('输出 Schema 必须是合法 JSON'));
                  }
                }
              }
            ]}
          >
            <Input.TextArea rows={5} placeholder='{"type":"object","properties":{}}' />
          </Form.Item>
          <Form.Item
            name="operations"
            label="操作（operations）"
            extra="该技能对运行时暴露的操作名，至少一个，如 invoke、summarize"
            rules={[{ required: true, message: '至少声明一个操作' }]}
          >
            <Select mode="tags" placeholder="输入或选择操作名" tokenSeparators={[',', ' ']} />
          </Form.Item>
          <Form.Item
            name="pluginKeys"
            label="插件依赖（pluginKeys）"
            extra="可选：该技能运行所需的插件绑定键，发布解析时与 Agent 插件授权求交集"
          >
            <Select mode="tags" placeholder="如 web_search.query" tokenSeparators={[',', ' ']} />
          </Form.Item>
        </Disclosure>
        <Form.Item
          label={inline ? '附加资产' : '附加资产（参考资料 / 脚本）'}
          style={{ marginBottom: 0 }}
        >
          <Form.List name="assets">
            {(fields, { add, remove }) => (
              <>
                {fields.map((field) => (
                  <AssetDraftRow
                    key={field.key}
                    field={field}
                    onRemove={() => remove(field.name)}
                  />
                ))}
                <div className="keeco-skill-asset-add">
                  <Button
                    type="dashed"
                    onClick={() => add({ kind: 'reference', mediaType: 'text/markdown' })}
                  >
                    + 添加参考资料
                  </Button>
                  <Button
                    type="dashed"
                    onClick={() => add({ kind: 'code', mediaType: 'text/x-python' })}
                  >
                    + 添加脚本
                  </Button>
                </div>
              </>
            )}
          </Form.List>
        </Form.Item>
        <StatusNotice as="p" tone="info" className="keeco-skill-revision-note">
          保存后将生成新的内容版本。历史版本仍可查看。
        </StatusNotice>
      </Form>
    </>
  );
  if (inline) {
    return (
      <section className="skill-revision-editor" aria-label="编辑技能正文">
        {fields}
        <footer className="enterprise-detail-actions">
          <Button onClick={closeEditor} disabled={submitting}>
            取消
          </Button>
          <Button
            type="primary"
            loading={submitting}
            disabled={loading || Boolean(loadError)}
            onClick={() => void submitRevision()}
          >
            保存新版本
          </Button>
        </footer>
      </section>
    );
  }
  return (
    <Modal
      title={skill ? `编辑技能正文 · ${skill.name}` : '编辑技能正文'}
      open={open}
      overlaySize="standard"
      okText="保存新版本"
      cancelText="取消"
      confirmLoading={submitting || loading}
      okButtonProps={{ disabled: Boolean(loadError) }}
      mask={{ closable: !submitting }}
      onCancel={closeEditor}
      onOk={() => {
        void submitRevision();
      }}
    >
      {fields}
    </Modal>
  );
}

function AssetDraftRow({
  field,
  onRemove
}: {
  field: { name: number; key: number };
  onRemove: () => void;
}) {
  const form = Form.useFormInstance();
  const kind = (Form.useWatch(['assets', field.name, 'kind'], form) ?? 'reference') as
    'reference' | 'code';
  const mediaOptions = SKILL_ASSET_MEDIA_TYPES[kind] ?? SKILL_ASSET_MEDIA_TYPES.reference;

  /** Read one text file into this row, inferring path/kind/media type. */
  function attachFile(file: File) {
    const hint = inferSkillAssetDraft(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result ?? '');
      const currentPath = form.getFieldValue(['assets', field.name, 'path']);
      if (!currentPath) form.setFieldValue(['assets', field.name, 'path'], hint.path);
      form.setFieldValue(['assets', field.name, 'kind'], hint.kind);
      form.setFieldValue(['assets', field.name, 'mediaType'], hint.mediaType);
      form.setFieldValue(['assets', field.name, 'content'], content);
    };
    reader.readAsText(file);
  }

  return (
    <Card size="small" style={{ marginBottom: 12 }}>
      <FormSection columns={3} compact>
        <Form.Item
          name={[field.name, 'path']}
          rules={[
            { required: true, message: '资产路径必填' },
            {
              pattern: /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/,
              message: '仅限字母、数字、点、下划线、短横线与目录分隔'
            }
          ]}
        >
          <Input placeholder="如 references/api.md 或 scripts/render.py" />
        </Form.Item>
        <Form.Item
          name={[field.name, 'kind']}
          rules={[{ required: true, message: '请选择种类' }]}
          initialValue="reference"
        >
          <Select
            style={{ width: '100%' }}
            options={[
              { value: 'reference', label: KIND_LABELS.reference },
              { value: 'code', label: KIND_LABELS.code }
            ]}
          />
        </Form.Item>
        <Form.Item
          name={[field.name, 'mediaType']}
          rules={[{ required: true, message: '请选择媒体类型' }]}
          initialValue="text/markdown"
        >
          <Select
            style={{ width: '100%' }}
            options={mediaOptions.map((value) => ({ value, label: value }))}
          />
        </Form.Item>
        <FormFull>
          <ConfirmActionButton type="text" onConfirm={onRemove}>
            移除
          </ConfirmActionButton>
        </FormFull>
      </FormSection>
      <Form.Item
        name={[field.name, 'content']}
        style={{ marginBottom: 8 }}
        rules={[{ required: true, message: '资产内容必填' }]}
      >
        <Input.TextArea rows={4} placeholder="粘贴资产正文，或通过下方区域导入文本文件" />
      </Form.Item>
      <Upload.Dragger
        multiple={false}
        maxCount={1}
        showUploadList={false}
        beforeUpload={(file) => {
          attachFile(file);
          return false;
        }}
      >
        <p className="ant-upload-drag-icon">
          <InboxOutlined />
        </p>
        <p className="ant-upload-text">点击或拖入文本文件，自动填充路径、类型与正文</p>
      </Upload.Dragger>
    </Card>
  );
}

export { SkillRevisionEditorModal };

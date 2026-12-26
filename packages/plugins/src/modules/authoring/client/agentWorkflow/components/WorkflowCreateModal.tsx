import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  App,
  Button,
  Drawer,
  Modal,
  Form,
  Input,
  Select,
  Tooltip,
  FormSection
} from '@keeco/components/basic';
import {
  AssetFallbackLocaleField,
  AssetTranslationField
} from '@keeco/components/advanced/LocalizedTextInput';
import { localizedAsset, assetLocalization, type AssetLocalization } from '@keeco/contracts';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import type { Workflow } from '@keeco/shared/api/types/workflow';
import { ApiError } from '@keeco/shared/api';
import { useCreateWorkflow } from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import { buildWorkflowKey } from '../authoringIdentity';
import { createInitialWorkflowSpec } from '../model/agentDraftFactory';
import { workflowFailureText } from '../model/workflowParseFailure';
import { useContext, useState } from 'react';
import { ChevronDown, Workflow as WorkflowIcon } from 'lucide-react';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';

const WORKFLOW_TAG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/;

interface WorkflowCreateFormValues extends Omit<AssetLocalization, 'name' | 'description'> {
  name: import('@keeco/contracts').AssetText;
  description?: import('@keeco/contracts').AssetText;
  tags?: string[];
}

export interface WorkflowCreateModalProps {
  presentation?: 'modal' | 'drawer';
  open: boolean;
  onCancel: () => void;
  onCreated: (workflow: Workflow) => void;
}

function normalizeWorkflowTags(tags: readonly string[] | undefined): string[] {
  return [
    ...new Set((tags ?? []).map((tag) => tag.trim().toLowerCase()).filter((tag) => tag.length > 0))
  ];
}

export function WorkflowCreateModal({
  presentation = 'drawer',
  open,
  onCancel,
  onCreated
}: WorkflowCreateModalProps) {
  const modal = presentation === 'modal';
  const mobile = useMobileForm();
  const horizontal = modal && !mobile;
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [form] = Form.useForm<WorkflowCreateFormValues>();
  const { message } = App.useApp();
  const createWorkflow = useCreateWorkflow();
  const [showTranslations, setShowTranslations] = useState(false);
  const tenantName = useContext(ManagementToolbarContext)?.name || '';

  function close() {
    if (createWorkflow.isPending) return;
    form.resetFields();
    if (modal) setShowTranslations(false);
    onCancel();
  }

  async function submit(values: WorkflowCreateFormValues) {
    const localized = assetLocalization(values);
    const localization = {
      ...localized,
      name: localized.name?.trim(),
      description: localized.description?.trim()
    };
    const name = localizedAsset(localization, 'zh-CN').name;
    const description = localizedAsset(localization, 'zh-CN').description;
    const tags = normalizeWorkflowTags(values.tags);

    try {
      const workflow = await createWorkflow.mutateAsync({
        name: localization.name!,
        spec: createInitialWorkflowSpec({
          ...localization,
          key: buildWorkflowKey(name),
          name: localization.name!,
          goal: description,
          tags,
          sandbox: false
        })
      });
      form.resetFields();
      void message.success('工作流已创建');
      onCreated(workflow);
    } catch (error) {
      if (error instanceof ApiError) {
        void message.error(workflowFailureText(error, '工作流创建失败'));
        return;
      }
      void message.error(workflowFailureText(error, '工作流创建失败'));
    }
  }

  const translationFields = (['zh-CN', 'en'] as const).flatMap((locale) =>
    (['name', 'description'] as const).map((field) => (
      <AssetTranslationField
        key={`${locale}-${field}`}
        locale={locale}
        field={field}
        label={`${field === 'name' ? interfaceCopy('显示名称') : interfaceCopy('描述')} · ${
          locale === 'en' ? interfaceCopy('English') : interfaceCopy('简体中文')
        }`}
      >
        {field === 'name' ? (
          <Input maxLength={200} />
        ) : (
          <Input.TextArea autoSize={{ minRows: 1, maxRows: 6 }} maxLength={8000} />
        )}
      </AssetTranslationField>
    ))
  );

  const footer = (
    <div className="workflow-create-footer">
      <Tooltip title={interfaceCopy('功能准备中')}>
        {/* Design affordance without a defined target yet (Figma 179:1221);
            rendered disabled until the requirement-intake flow exists. */}
        <span>
          <Button variant="outlined" disabled>
            {interfaceCopy('在 KeeCo 中描述需求')}
          </Button>
        </span>
      </Tooltip>
      <div className="workflow-create-footer-actions">
        <Button
          type={modal ? 'default' : 'link'}
          disabled={createWorkflow.isPending}
          onClick={close}
        >
          {interfaceCopy('取消')}
        </Button>
        <Button type="primary" loading={createWorkflow.isPending} onClick={() => form.submit()}>
          {interfaceCopy('创建并编辑')}
        </Button>
      </div>
    </div>
  );

  const translationToggle = (
    <Button
      type={modal ? 'default' : 'text'}
      inline={!modal}
      className="workflow-create-localization-toggle"
      onClick={() => setShowTranslations(true)}
    >
      {interfaceCopy('名称与目标的多语言')}
      {modal && <ChevronDown size={16} aria-hidden />}
    </Button>
  );
  const fields = (
    <>
      <p className="workflow-create-scope">
        {[tenantName, interfaceCopy('企业资源')].filter(Boolean).join(' · ')}
      </p>
      <Form<WorkflowCreateFormValues>
        form={form}
        layout={horizontal ? 'horizontal' : 'vertical'}
        labelCol={
          horizontal ? { flex: '31%', className: 'workflow-create-label-column' } : undefined
        }
        labelAlign={horizontal ? 'left' : undefined}
        labelWrap={horizontal}
        classNames={modal ? { label: 'workflow-create-label' } : undefined}
        colon={modal ? false : undefined}
        preserve={false}
        onFinish={(values) => void submit(values)}
      >
        <FormSection columns={1}>
          <Form.Item
            name="name"
            label={interfaceCopy('名称')}
            rules={[{ required: true, whitespace: true }, { max: 200 }]}
          >
            <Input maxLength={200} />
          </Form.Item>
          <Form.Item name="description" label={interfaceCopy('目标')}>
            <Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} maxLength={8000} />
          </Form.Item>
          <Form.Item
            name="tags"
            label={interfaceCopy('标签')}
            rules={[
              {
                validator: async (_, value?: string[]) => {
                  const tags = normalizeWorkflowTags(value);
                  if (tags.length > 12) throw new Error('最多添加 12 个标签');
                  if (tags.some((tag) => !WORKFLOW_TAG_PATTERN.test(tag))) {
                    throw new Error('标签只能使用小写字母、数字、短横线或下划线');
                  }
                }
              }
            ]}
          >
            <Select
              aria-label={interfaceCopy('标签')}
              mode="tags"
              maxCount={12}
              open={false}
              placeholder={interfaceCopy('例如：finance、approval')}
              tokenSeparators={[',', '，']}
            />
          </Form.Item>
          {showTranslations ? (
            <>
              <AssetFallbackLocaleField />
              {translationFields}
            </>
          ) : modal ? (
            <Form.Item label={interfaceCopy('编辑语言')}>{translationToggle}</Form.Item>
          ) : (
            translationToggle
          )}
        </FormSection>
      </Form>
    </>
  );
  if (modal) {
    return (
      <Modal
        open={open}
        className="workflow-create-modal"
        classNames={{
          container: 'workflow-create-container',
          header: 'workflow-create-header',
          close: 'workflow-create-close',
          body: 'workflow-create-body',
          footer: 'workflow-create-actions'
        }}
        title={
          <div className="workflow-create-title">
            <WorkflowIcon size={20} aria-hidden />
            {interfaceCopy('新建工作流')}
          </div>
        }
        overlaySize="standard"
        onCancel={close}
        closable={!createWorkflow.isPending}
        destroyOnHidden
        footer={footer}
      >
        {fields}
      </Modal>
    );
  }

  return (
    <Drawer
      open={open}
      headerHidden
      aria-label={interfaceCopy('新建工作流')}
      rootClassName="workflow-creation"
      classNames={{ body: 'workflow-create-body', footer: 'workflow-create-actions' }}
      overlaySize="standard"
      destroyOnHidden
      onClose={close}
      footer={footer}
    >
      <div className="workflow-create-drawer">
        <div className="workflow-create-heading">
          <h2 tabIndex={-1} className="workflow-create-title">
            {interfaceCopy('新建工作流')}
          </h2>
          <Button type="link" onClick={close} disabled={createWorkflow.isPending}>
            {interfaceCopy('关闭')}
          </Button>
        </div>
        {fields}
      </div>
    </Drawer>
  );
}

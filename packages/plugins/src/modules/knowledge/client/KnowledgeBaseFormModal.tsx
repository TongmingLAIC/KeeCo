import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Form, Input, Modal, Select, Switch } from '@keeco/components/basic';
import { useEffect } from 'react';
import type { KnowledgeBase } from '@keeco/shared/api/types/knowledge';

export interface KnowledgeBaseFormValues {
  name: string;
  description: string;
  enabled: boolean;
  visibility?: 'private' | 'tenant';
}

export function KnowledgeBaseFormModal({
  open,
  editing,
  submitting,
  allowSharedCreation = false,
  onClose,
  onSubmit
}: {
  open: boolean;
  editing: KnowledgeBase | null;
  submitting: boolean;
  allowSharedCreation?: boolean;
  onClose: () => void;
  onSubmit: (values: KnowledgeBaseFormValues) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [form] = Form.useForm<KnowledgeBaseFormValues>();

  useEffect(() => {
    if (!open) return;
    form.setFieldsValue({
      name: editing?.name ?? '',
      description: editing?.description ?? '',
      enabled: editing?.enabled ?? true,
      visibility: editing?.visibility ?? 'private'
    });
  }, [editing, form, open]);

  return (
    <Modal
      title={editing ? interfaceCopy('编辑知识库') : interfaceCopy('新建知识库')}
      open={open}
      onCancel={onClose}
      onOk={() => form.submit()}
      confirmLoading={submitting}
      cancelButtonProps={{ variant: 'outlined' }}
      okText={interfaceCopy('保存')}
      cancelText={interfaceCopy('取消')}
      destroyOnHidden
    >
      <Form
        form={form}
        layout="vertical"
        requiredMark={false}
        onFinish={(values) => onSubmit(values)}
      >
        <Form.Item
          name="name"
          label={interfaceCopy('名称')}
          rules={[
            { required: true, whitespace: true, message: '请输入知识库名称' },
            { max: 80, message: '名称不超过 80 个字符' }
          ]}
        >
          <Input placeholder={interfaceCopy('例如：产品使用手册')} maxLength={80} />
        </Form.Item>
        {!editing && allowSharedCreation && (
          <Form.Item name="visibility" label={interfaceCopy('知识库可见范围')}>
            <Select
              disabled={submitting}
              options={[
                {
                  value: 'private',
                  label: [interfaceCopy('个人私有'), interfaceCopy('仅自己可见')].join(' · ')
                },
                {
                  value: 'tenant',
                  label: [interfaceCopy('企业共享'), interfaceCopy('企业成员可见')].join(' · ')
                }
              ]}
            />
          </Form.Item>
        )}
        <Form.Item
          name="description"
          label={interfaceCopy('描述')}
          rules={[{ max: 300, message: '描述不超过 300 个字符' }]}
        >
          <Input.TextArea
            placeholder={interfaceCopy('这个知识库存放什么内容、给谁使用')}
            rows={4}
            maxLength={300}
          />
        </Form.Item>
        {editing ? (
          <Form.Item name="enabled" label={interfaceCopy('状态')} valuePropName="checked">
            <Switch checkedChildren="启用" unCheckedChildren="停用" />
          </Form.Item>
        ) : null}
      </Form>
    </Modal>
  );
}

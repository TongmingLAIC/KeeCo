import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { localizedAsset, assetLocalization, type AssetLocalization } from '@keeco/contracts';
import { App, Button, Form, Modal } from '@keeco/components/basic';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUpdateTenantSkillProfile } from '@keeco/plugins/skills/client/hooks/skills';
import type { TenantSkillView } from '@keeco/shared/api';
import { AssetLocalizationFields } from '@keeco/components/advanced/AssetLocalizationFields';

export function SkillProfileEditor({ skill }: { skill: TenantSkillView }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<AssetLocalization>();
  const update = useUpdateTenantSkillProfile();
  const { message } = App.useApp();
  const { i18n } = useTranslation();
  const en = i18n.language?.startsWith('en');
  async function save() {
    let values: AssetLocalization;
    try {
      await form.validateFields();
      values = form.getFieldsValue(true);
    } catch {
      return;
    }
    try {
      await update.mutateAsync({ id: skill.id, ...assetLocalization(values) });
      setOpen(false);
      void message.success(en ? 'Asset information saved.' : '资产信息已保存。');
    } catch (error) {
      void message.error(
        error instanceof Error ? error.message : en ? 'Save failed.' : '保存失败。'
      );
    }
  }
  return (
    <>
      <Button
        type="text"
        disabled={skill.status !== 'active'}
        onClick={() => {
          form.resetFields();
          form.setFieldsValue(assetLocalization(skill));
          setOpen(true);
        }}
      >
        {en ? 'Edit names and descriptions' : interfaceCopy('编辑名称与描述')}
      </Button>
      <Modal
        open={open}
        title={en ? 'Edit skill details' : interfaceCopy('编辑技能资料')}
        overlaySize="standard"
        confirmLoading={update.isPending}
        onOk={() => void save()}
        onCancel={() => {
          if (!update.isPending) setOpen(false);
        }}
      >
        <Form form={form} layout="vertical" disabled={update.isPending}>
          <AssetLocalizationFields
            placeholderName={localizedAsset(skill, i18n.language).name}
            translationLabel={en ? 'Translations' : interfaceCopy('多语言名称与描述')}
          />
        </Form>
      </Modal>
    </>
  );
}

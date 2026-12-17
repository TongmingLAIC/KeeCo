import { Form, InlineTabs, Input } from '@keeco/components/basic';
import { useTranslation } from 'react-i18next';
import {
  AssetFallbackLocaleField,
  AssetTranslationField,
  TranslationFields
} from './LocalizedTextInput';

/** Standard fields remain usable without translations; one i18n object owns all localized text. */
export function AssetLocalizationFields({
  placeholderName,
  translationLabel,
  layout = 'stack'
}: {
  placeholderName?: string;
  translationLabel?: string;
  layout?: 'stack' | 'model';
}) {
  const { i18n } = useTranslation();
  const en = i18n.language.startsWith('en');
  const nameLabel = layout === 'model' ? (en ? 'Display name' : '显示名称') : en ? 'Name' : '名称';
  const description = (
    <Form.Item
      className="asset-localization-description"
      name="description"
      label={en ? 'Description' : '描述'}
    >
      <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} maxLength={8000} />
    </Form.Item>
  );
  const translations = (['zh-CN', 'en'] as const).map((item) => (
    <div key={item}>
      {(['name', 'description'] as const).map((field) => (
        <AssetTranslationField
          key={`${item}-${field}`}
          locale={item}
          field={field}
          label={`${field === 'name' ? (en ? 'Display name' : '显示名称') : en ? 'Description' : '描述'} · ${item === 'en' ? 'English' : '简体中文'}`}
        >
          {field === 'name' ? (
            <Input maxLength={200} />
          ) : (
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 6 }} maxLength={8000} />
          )}
        </AssetTranslationField>
      ))}
    </div>
  ));
  if (layout !== 'model') {
    return (
      <>
        <Form.Item
          name="name"
          label={nameLabel}
          rules={[{ required: true, whitespace: true }, { max: 200 }]}
        >
          <Input maxLength={200} placeholder={placeholderName} />
        </Form.Item>
        {description}
        <TranslationFields label={translationLabel}>
          <AssetFallbackLocaleField label={en ? 'Fallback language' : '回退语言'} />
          {translations}
        </TranslationFields>
      </>
    );
  }
  return (
    <>
      <div className="model-catalog-localization-pair">
        <Form.Item
          name="name"
          label={nameLabel}
          rules={[{ required: true, whitespace: true }, { max: 200 }]}
        >
          <Input maxLength={200} placeholder={placeholderName} />
        </Form.Item>
        <AssetFallbackLocaleField label={en ? 'Fallback language' : '回退语言'} required />
      </div>
      {description}
      <InlineTabs
        aria-label={en ? 'Language' : '语言'}
        defaultActiveKey="zh-CN"
        items={(['zh-CN', 'en'] as const).map((locale, index) => ({
          key: locale,
          label: locale === 'en' ? 'English' : '简体中文',
          forceRender: true,
          children: translations[index]
        }))}
      />
    </>
  );
}

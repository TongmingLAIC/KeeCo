import { Form, Input, Select, Typography } from '@keeco/components/basic';
import type { AssetI18n } from '@keeco/contracts';
import { useId, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { Disclosure } from '@keeco/components/basic/Disclosure';

const languages = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en' }
];

/** Register the complete owner so untouched forms never create partial i18n metadata. */
export function AssetFallbackLocaleField({
  translationPath = ['i18n'],
  label = '回退语言',
  disabled,
  required
}: {
  translationPath?: (string | number)[];
  label?: string;
  disabled?: boolean | undefined;
  required?: boolean;
}) {
  const form = Form.useFormInstance();
  return (
    <Form.Item
      name={translationPath}
      label={label}
      required={required}
      initialValue={
        form.getFieldValue(translationPath) === undefined
          ? { defaultLocale: 'zh-CN', translations: {} }
          : undefined
      }
      getValueProps={(value?: AssetI18n) => ({ value: value?.defaultLocale ?? 'zh-CN' })}
      getValueFromEvent={(defaultLocale: string) => {
        const current = form.getFieldValue(translationPath) as AssetI18n | undefined;
        return { ...current, defaultLocale, translations: current?.translations ?? {} };
      }}
    >
      <Select options={languages} disabled={disabled} />
    </Form.Item>
  );
}

/** Translation edits publish a complete owner before the form's synchronous change callback. */
export function AssetTranslationField({
  translationPath = ['i18n'],
  locale,
  field,
  label,
  children
}: {
  translationPath?: (string | number)[];
  locale: string;
  field: string;
  label?: string;
  children: ReactElement;
}) {
  const form = Form.useFormInstance();
  const inputId = useId();
  return (
    <Form.Item
      name={translationPath}
      label={label}
      htmlFor={inputId}
      noStyle={label === undefined}
      getValueProps={(value?: AssetI18n) => ({
        id: inputId,
        value: value?.translations?.[locale]?.[field] ?? ''
      })}
      getValueFromEvent={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const current = form.getFieldValue(translationPath) as AssetI18n | undefined;
        return {
          ...current,
          defaultLocale: current?.defaultLocale ?? 'zh-CN',
          translations: {
            ...current?.translations,
            [locale]: { ...current?.translations[locale], [field]: event.target.value }
          }
        };
      }}
    >
      {children}
    </Form.Item>
  );
}

export function TranslationFields({
  label,
  children
}: {
  label?: string | undefined;
  children: ReactNode;
}) {
  if (!label) return <>{children}</>;
  return (
    <Disclosure className="asset-translation-fields">
      <Disclosure.Summary>{label}</Disclosure.Summary>
      {children}
    </Disclosure>
  );
}

/** Standard text and its owner's translations are edited independently. */
export function LocalizedTextInput({
  value,
  onChange,
  label,
  translationLabel,
  field = 'name',
  translationPath = ['i18n'],
  i18n,
  onI18nChange,
  maxLength = 8000,
  multiline = false,
  disabled
}: {
  value?: string;
  onChange?: (value: string) => void;
  label: string;
  translationLabel?: string;
  field?: string;
  translationPath?: (string | number)[];
  i18n?: AssetI18n | undefined;
  onI18nChange?: (value: AssetI18n) => void;
  maxLength?: number;
  multiline?: boolean;
  disabled?: boolean;
}) {
  const Component = multiline ? Input.TextArea : Input;
  return (
    <div>
      <Component
        aria-label={`${label} · 标准字段`}
        value={value ?? ''}
        disabled={disabled}
        maxLength={maxLength}
        onChange={(event) => onChange?.(event.target.value)}
      />
      <TranslationFields label={translationLabel}>
        {onI18nChange ? (
          <Select
            aria-label={`${label} · 回退语言`}
            options={languages}
            disabled={disabled}
            value={i18n?.defaultLocale ?? 'zh-CN'}
            onChange={(defaultLocale) =>
              onI18nChange({ ...i18n, defaultLocale, translations: i18n?.translations ?? {} })
            }
          />
        ) : (
          <AssetFallbackLocaleField translationPath={translationPath} disabled={disabled} />
        )}
        {languages.map(({ label: language, value: locale }) => (
          <div key={locale}>
            <Typography.Text type="secondary">{language}</Typography.Text>
            {onI18nChange ? (
              <Component
                aria-label={`${label} · ${language}`}
                disabled={disabled}
                maxLength={maxLength}
                value={i18n?.translations[locale]?.[field] ?? ''}
                onChange={(event) =>
                  onI18nChange({
                    defaultLocale: i18n?.defaultLocale ?? 'zh-CN',
                    translations: {
                      ...i18n?.translations,
                      [locale]: { ...i18n?.translations[locale], [field]: event.target.value }
                    }
                  })
                }
              />
            ) : (
              <AssetTranslationField
                translationPath={translationPath}
                locale={locale}
                field={field}
              >
                <Component
                  aria-label={`${label} · ${language}`}
                  disabled={disabled}
                  maxLength={maxLength}
                />
              </AssetTranslationField>
            )}
          </div>
        ))}
      </TranslationFields>
    </div>
  );
}

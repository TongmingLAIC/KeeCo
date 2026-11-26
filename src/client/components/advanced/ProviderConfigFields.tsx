import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import { ProviderKeyField } from './ProviderConnectionFields';
import type { ProviderView } from '@keeco/shared/api';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Form, Input, InputNumber, Select } from '@keeco/components/basic';
import type { ReactNode } from 'react';
import { FormFull, FormHelpText, FormSection } from '../basic/FormLayout';

export interface ProviderFormValues {
  providerKey: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  rpmLimit?: number;
  tpmLimit?: number;
  /** Daily spend ceiling in micro-units; 0 means unlimited. */
  spendLimitMicros?: number;
  status?: 'active' | 'disabled';
}

export interface ProviderConfigFieldsProps {
  /** Trusted saved aliases do not need to be edited in personal settings. */
  hideProviderKey?: boolean;
  /** When true, providerKey is disabled and status can be shown. */
  editing?: boolean;
  showStatus?: boolean;
  /** Require API key (typically create mode). */
  requireApiKey?: boolean;
  /**
   * When true, RPM/TPM are optional and `0` means unlimited (admin default).
   * When false, both are required with min 1.
   */
  limitsOptional?: boolean;
  providerKeyPlaceholder?: string;
  namePlaceholder?: string;
  baseUrlPlaceholder?: string;
  saved?: ProviderView;
  apiKeyExtra?: ReactNode;
  prefixFields?: ReactNode;
  suffixFields?: ReactNode;
}

/** Accepts only http(s) absolute URLs; Ant Design `type: 'url'` also allows typo schemes like `hhhttps://`. */
export function isHttpOrHttpsUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim()) && isProviderEndpoint(value);
}

export function nonnegativeInteger(value?: number) {
  const numeric = Number(value ?? 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.floor(numeric);
}

export function buildProviderMutation(values: ProviderFormValues): {
  providerKey: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  rpmLimit: number | null;
  tpmLimit: number | null;
  spendLimitMicros: number | null;
  status?: ProviderFormValues['status'];
} {
  return {
    providerKey: values.providerKey.trim(),
    name: values.name.trim(),
    baseUrl: values.baseUrl.trim().replace(/\/+$/, ''),
    apiKey: values.apiKey?.trim() ?? '',
    // The form displays 0 for unlimited; the API uses null, including when
    // clearing an existing limit (omitting the field would preserve it).
    rpmLimit: nonnegativeInteger(values.rpmLimit) || null,
    tpmLimit: nonnegativeInteger(values.tpmLimit) || null,
    // The spend ceiling uses the same zero-means-unlimited convention. Sending
    // null (never omitting) is what lets an administrator remove an existing cap.
    spendLimitMicros: nonnegativeInteger(values.spendLimitMicros) || null,
    ...(values.status ? { status: values.status } : {})
  };
}

/**
 * Shared provider create/edit field block used by admin drawers and employee modals.
 * Parent owns Form / DrawerForm / Modal shell and submit wiring.
 */
export function ProviderConfigFields({
  editing = false,
  hideProviderKey = false,
  showStatus = false,
  requireApiKey = !editing,
  limitsOptional = true,
  providerKeyPlaceholder = 'zai-official',
  namePlaceholder = '智谱官方',
  baseUrlPlaceholder = 'https://api.example.com/v1',
  saved,
  apiKeyExtra,
  prefixFields,
  suffixFields
}: ProviderConfigFieldsProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <>
      {prefixFields}

      {/*供应商标识 |显示名称 */}
      <FormSection>
        <Form.Item
          label={interfaceCopy('供应商标识')}
          name="providerKey"
          hidden={hideProviderKey}
          rules={[
            { required: true, message: '请输入供应商标识' },
            {
              pattern: /^[a-z0-9][a-z0-9._-]{1,63}$/,
              message: '仅允许 2-64 位小写字母、数字、点、下划线和连字符'
            }
          ]}
        >
          <Input disabled={editing} placeholder={providerKeyPlaceholder} />
        </Form.Item>
        <Form.Item
          label={interfaceCopy('显示名称')}
          name="name"
          rules={[{ required: true, message: '请输入供应商名称' }]}
        >
          <Input placeholder={namePlaceholder} />
        </Form.Item>
        {!editing && !hideProviderKey ? (
          <FormFull>
            <FormHelpText>
              标识使用 2–64 位小写字母、数字、点、下划线或连字符，创建后不可修改。
            </FormHelpText>
          </FormFull>
        ) : null}
      </FormSection>

      {/* 连接地址 / API Key — full-width each; helper copy renders as its own
          grid row so it keeps the same symmetric spacing as other help text. */}
      <FormSection>
        <FormFull>
          <Form.Item
            label={interfaceCopy('连接地址')}
            name="baseUrl"
            rules={[
              { required: true, message: '请输入连接地址' },
              {
                validator: async (_, value) => {
                  if (!isHttpOrHttpsUrl(String(value ?? ''))) {
                    throw new Error(interfaceCopy('请填写 HTTP(S) 地址，不含密钥、查询参数或片段'));
                  }
                }
              }
            ]}
          >
            <Input placeholder={baseUrlPlaceholder} spellCheck={false} />
          </Form.Item>
        </FormFull>
        <FormFull>
          <FormHelpText>{interfaceCopy('包含 API 版本路径；变更后需重新检测。')}</FormHelpText>
        </FormFull>
        <FormFull>
          <ProviderKeyField saved={saved} required={requireApiKey} />
        </FormFull>
        {apiKeyExtra ? (
          <FormFull>
            <FormHelpText>{apiKeyExtra}</FormHelpText>
          </FormFull>
        ) : null}
      </FormSection>

      {/* RPM | TPM | daily spend ceiling — with note below */}
      <FormSection title={interfaceCopy('调用限制')}>
        <Form.Item
          label={interfaceCopy('每分钟请求上限（RPM）')}
          name="rpmLimit"
          rules={limitsOptional ? [] : [{ required: true, message: '请输入 RPM' }]}
        >
          <InputNumber min={limitsOptional ? 0 : 1} precision={0} style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item
          label={interfaceCopy('每分钟 Token 上限（TPM）')}
          name="tpmLimit"
          rules={limitsOptional ? [] : [{ required: true, message: '请输入 TPM' }]}
        >
          <InputNumber min={limitsOptional ? 0 : 1} precision={0} style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item
          label={interfaceCopy('每日费用上限（微单位）')}
          name="spendLimitMicros"
          rules={limitsOptional ? [] : [{ required: true, message: '请输入每日费用上限' }]}
        >
          <InputNumber min={0} precision={0} style={{ width: '100%' }} />
        </Form.Item>
        <FormFull>
          <FormHelpText>
            {limitsOptional
              ? 'RPM、TPM 与每日费用上限中，0 表示不限。费用上限以计价货币的百万分之一为单位，达到后拒绝新的调用。'
              : '费用上限以计价货币的百万分之一为单位，达到后拒绝新的调用。'}
          </FormHelpText>
        </FormFull>
      </FormSection>

      {/* 状态 — full-width, shown in edit mode */}
      {showStatus ? (
        <FormSection>
          <FormFull>
            <Form.Item
              label={interfaceCopy('状态')}
              name="status"
              rules={[{ required: true, message: '请选择状态' }]}
            >
              <Select
                options={[
                  { label: interfaceCopy('启用'), value: 'active' },
                  { label: interfaceCopy('停用'), value: 'disabled' }
                ]}
              />
            </Form.Item>
          </FormFull>
        </FormSection>
      ) : null}

      {suffixFields}
    </>
  );
}

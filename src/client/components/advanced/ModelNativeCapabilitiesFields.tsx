import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Alert, Collapse, Form, Input, Select, Switch } from '@keeco/components/basic';
import { useState } from 'react';
import { modelParameterProfileSchema } from '@keeco/contracts/omniroute/model-parameters';
import type {
  ModelParameterProfile,
  ModelProtocol,
  ModelProtocolCapability
} from '@keeco/shared/api';
import { MEDIA_INFERENCE_INTERFACES } from '@keeco/shared/domain';

const interfaces: Array<{
  protocol: ModelProtocol;
  label: string;
  options: Array<{ label: string; value: ModelProtocolCapability['webSearch'] }>;
}> = [
  {
    protocol: 'openai.responses',
    label: 'OpenAI Responses',
    options: [{ label: 'Web Search', value: 'web_search' }]
  },
  {
    protocol: 'anthropic.messages',
    label: 'Anthropic Messages',
    options: [{ label: 'Web Search（20250305）', value: 'web_search_20250305' }]
  },
  {
    protocol: 'gemini.generate_content',
    label: 'Gemini GenerateContent',
    options: [{ label: 'Google Search', value: 'google_search' }]
  },
  {
    protocol: 'openai.chat',
    get label() {
      return interfaceCopy('OpenAI Chat 兼容接口');
    },
    options: [
      { label: 'web_search_options', value: 'web_search_options' },
      {
        get label() {
          return interfaceCopy('enable_search（通义兼容）');
        },
        value: 'enable_search'
      },
      { label: 'Web Search Tool（GLM）', value: 'web_search_tool' }
    ]
  }
];

const parameterProtocols: Array<{ protocol: ModelProtocol; label: string }> = [
  {
    protocol: 'openai.chat',
    get label() {
      return interfaceCopy('OpenAI Chat 兼容接口');
    }
  },
  { protocol: 'openai.responses', label: 'OpenAI Responses' },
  { protocol: 'anthropic.messages', label: 'Anthropic Messages' },
  { protocol: 'gemini.generate_content', label: 'Gemini GenerateContent' },
  { protocol: 'ark.chat', label: 'Ark Chat Completions' }
];

export function ModelParameterProfileEditor({
  label,
  value,
  inherited,
  onChange
}: {
  label?: string;
  value?: ModelParameterProfile | null;
  inherited?: ModelParameterProfile;
  onChange?: (value?: ModelParameterProfile | null) => void;
}) {
  useInterfaceLanguage();
  const [draft, setDraft] = useState<{ text: string; parsed: typeof value }>();

  return (
    <Input.TextArea
      aria-label={label ?? interfaceCopy('模型参数 DSL')}
      value={
        draft && draft.parsed === value ? draft.text : value ? JSON.stringify(value, null, 2) : ''
      }
      rows={12}
      spellCheck={false}
      placeholder={JSON.stringify(
        inherited ?? { revision: 'model-parameters.v1', controls: [] },
        null,
        2
      )}
      onChange={(event) => {
        const text = event.target.value;
        let parsed: typeof value;
        if (text.trim()) {
          try {
            const result = modelParameterProfileSchema.safeParse(JSON.parse(text));
            parsed = result.success ? result.data : null;
          } catch {
            parsed = null;
          }
        }
        setDraft({ text, parsed });
        onChange?.(parsed);
      }}
    />
  );
}

export function ModelNativeCapabilitiesFields() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <>
      <Alert
        type="info"
        showIcon
        title={interfaceCopy('模型原生能力')}
        description={interfaceCopy(
          '修改将影响所有绑定此资产的模型。请按模型官方接口填写；各企业可单独启用或停用。'
        )}
      />
      {MEDIA_INFERENCE_INTERFACES.map(({ protocol, label }) => (
        <Form.Item
          key={protocol}
          name={['protocolCapabilities', protocol, 'nonStreaming']}
          label={label + interfaceCopy('原生接口')}
          valuePropName="checked"
        >
          <Switch />
        </Form.Item>
      ))}
      {interfaces.map(({ protocol, label, options }) => (
        <Form.Item
          key={protocol}
          name={['protocolCapabilities', protocol, 'webSearch']}
          label={interfaceCopy('{{v0}} · 联网搜索', { v0: label })}
        >
          <Select
            placeholder={interfaceCopy('未声明')}
            options={[{ label: interfaceCopy('未声明'), value: '' }, ...options]}
          />
        </Form.Item>
      ))}
      <Collapse
        size="small"
        items={[
          {
            key: 'model-parameter-profiles',
            label: interfaceCopy('模型参数 DSL'),
            children: (
              <>
                {parameterProtocols.map(({ protocol, label }) => (
                  <Form.Item
                    key={protocol}
                    name={['protocolCapabilities', protocol, 'parameterProfile']}
                    label={interfaceCopy('{{v0}} · 参数 Profile', { v0: label })}
                    rules={[
                      {
                        validator: (_, profile) =>
                          profile === null
                            ? Promise.reject(
                                new Error(
                                  interfaceCopy(
                                    '模型参数配置无效，请检查协议、控件、选项和绑定字段。'
                                  )
                                )
                              )
                            : Promise.resolve()
                      }
                    ]}
                  >
                    <ModelParameterProfileEditor />
                  </Form.Item>
                ))}
              </>
            )
          }
        ]}
      />
    </>
  );
}

export function modelWebSearchSummary(
  capabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>
) {
  return (
    interfaces
      .filter(({ protocol }) => Boolean(capabilities?.[protocol]?.webSearch))
      .map(({ protocol, label }) => `${label} · ${capabilities?.[protocol]?.webSearch}`)
      .join('；') || '资产未声明'
  );
}

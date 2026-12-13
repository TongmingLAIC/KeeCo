import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Form, InputNumber, Select, Space, Typography } from '@keeco/components/basic';
import type {
  InferencePrice,
  ModelProtocol,
  ModelProtocolCapability
} from '../../shared/api/types';
import { MEDIA_INFERENCE_INTERFACES } from '../../shared/domain/protocolRouteGraph';

type Prices = Partial<Record<ModelProtocol, InferencePrice>>;

export function normalizeInferencePricing(values?: Prices): Prices {
  return Object.fromEntries(
    Object.entries(values ?? {}).filter(([, price]) => price?.unit)
  ) as Prices;
}

export function ModelInferencePricingFields({
  capabilities
}: {
  capabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const interfaces = MEDIA_INFERENCE_INTERFACES.filter(
    ({ protocol }) => capabilities?.[protocol]?.nonStreaming === true
  );
  if (!interfaces.length) return null;
  return (
    <Space orientation="vertical" style={{ width: '100%' }} size="middle">
      <Typography.Text type="secondary">
        {interfaceCopy('非语言接口按下列单位计费，币种沿用模型价格设置。未配置的接口不能调用。')}
      </Typography.Text>
      {interfaces.map(({ protocol, label }) => (
        <InterfacePriceFields key={protocol} protocol={protocol} label={label} />
      ))}
    </Space>
  );
}

function InterfacePriceFields({ protocol, label }: { protocol: ModelProtocol; label: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const unit = Form.useWatch(['inferencePricing', protocol, 'unit']) as
    InferencePrice['unit'] | undefined;
  const arkVideo = protocol === 'ark.video';
  const options: Array<{ label: string; value: InferencePrice['unit'] }> = arkVideo
    ? []
    : [{ label: interfaceCopy('每次成功请求'), value: 'request' }];
  const perSecondVideo = ['video.generations', 'omniroute.video-job', 'runway.video'].includes(
    protocol
  );
  if (perSecondVideo) options.push({ label: interfaceCopy('每秒视频'), value: 'video_second' });
  if (protocol.startsWith('openai.images.'))
    options.push({ label: interfaceCopy('每张图片'), value: 'image' });
  if (protocol === 'openai.audio.speech') {
    options.push({ label: interfaceCopy('每个输入字符'), value: 'input_character' });
  } else if (!perSecondVideo) {
    options.push({ label: interfaceCopy('按已有 Token 分段价格'), value: 'token' });
  }
  if (protocol === 'openai.audio.transcriptions' || protocol === 'openai.audio.translations') {
    options.push({ label: interfaceCopy('每秒音频'), value: 'audio_second' });
  }
  if (protocol === 'cohere.rerank')
    options.push({ label: interfaceCopy('每个搜索单位'), value: 'search_unit' });
  const needsReservation = unit === 'token' || unit === 'audio_second' || unit === 'search_unit';
  return (
    <div>
      <Form.Item
        name={['inferencePricing', protocol, 'unit']}
        label={interfaceCopy('{{v0}}计费单位', { v0: label })}
      >
        <Select allowClear placeholder={interfaceCopy('尚未配置')} options={options} />
      </Form.Item>
      {unit && unit !== 'token' ? (
        <Form.Item
          name={['inferencePricing', protocol, 'pricePerUnit']}
          label={interfaceCopy('每单位价格')}
          rules={[{ required: true, message: '请填写价格，免费接口请明确填写 0' }]}
        >
          <InputNumber stringMode min="0" precision={8} style={{ width: '100%' }} />
        </Form.Item>
      ) : null}
      {needsReservation ? (
        <Form.Item
          name={['inferencePricing', protocol, 'reserveQuantity']}
          label={interfaceCopy('每次请求预留用量')}
          extra={interfaceCopy('用于调用前预留费用，按上游最大请求量配置；最终按实际回执结算。')}
          rules={[{ required: true, message: '请配置大于 0 的预留用量' }]}
        >
          <InputNumber
            stringMode
            min="0.001"
            max="1000000000"
            precision={3}
            style={{ width: '100%' }}
          />
        </Form.Item>
      ) : null}
      {unit && unit !== 'token' ? (
        <Form.Item
          name={['inferencePricing', protocol, 'reserveTokens']}
          label={interfaceCopy('预留 Token')}
          extra={interfaceCopy('上游同时提供 Token 计量时配置，用于请求前检查租户 Token 额度。')}
        >
          <InputNumber min={0} max={1000000000} precision={0} style={{ width: '100%' }} />
        </Form.Item>
      ) : null}
    </div>
  );
}

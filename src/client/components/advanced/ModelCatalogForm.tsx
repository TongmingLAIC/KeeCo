import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { AssetLocalization } from '@keeco/contracts';
import {
  readsModelDirectoryOnSelection,
  requiresManualModelRegistration
} from '@keeco/contracts/omniroute/model-service-setup';
import { AssetLocalizationFields } from './AssetLocalizationFields';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import {
  Alert,
  Button,
  Col,
  Form,
  FieldActions,
  Input,
  InputNumber,
  QueryState,
  Row,
  Select,
  Space,
  Switch,
  type FormInstance,
  type FormProps,
  type SelectProps
} from '@keeco/components/basic';
import { Plus, Trash2 } from 'lucide-react';
import { Children, type ReactNode } from 'react';
import type {
  ApiError,
  InferencePrice,
  ModelProtocol,
  ModelSource,
  ModelSpecView
} from '../../shared/api';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { modelConnectionOptions, modelTypeLabel } from '@keeco/shared/modelConfiguration';
import { resolveModelProviderLogo } from '@keeco/shared/brandLogos';
import { MEDIA_INFERENCE_INTERFACES } from '../../shared/domain/protocolRouteGraph';
import { formatTokenWindow } from '../../shared/format';
import {
  DEFAULT_MODEL_PRICE_INPUT_UNIT,
  MODEL_PRICE_INPUT_OPTIONS,
  modelPriceFromPer1k,
  modelPriceInputOption,
  modelPriceToPer1k,
  type ModelPriceInputUnit
} from '../../shared/modelPricing';
import { FormFull, FormSection } from '../basic/FormLayout';
import './ModelCatalogForm.css';
import { mixedCatalogCurrencies, type CatalogPriceFormSource } from './modelCatalogPricing';
import { ModelInferencePricingFields } from './ModelInferencePricingFields';

export interface ModelCatalogPriceTierValues {
  minInputTokens?: number;
  maxInputTokens?: number | null;
  minOutputTokens?: number;
  maxOutputTokens?: number | null;
  inputPrice?: number;
  outputPrice?: number;
  implicitCacheHitPrice?: number;
  explicitCacheReadPrice?: number;
  cacheCreationPrice?: number;
  reasoningOutputPrice?: number;
  imageOutputPrice?: number;
}

export interface ModelCatalogFormValues extends AssetLocalization {
  webSearchEnabled?: boolean;
  inferencePricing?: Partial<Record<ModelProtocol, InferencePrice>>;
  publicModelId?: string;
  modelSpecId?: string;
  providerId?: string;
  upstreamModelId?: string;
  upstreamModelName?: string;
  baseModelName?: string;
  modelVendor?: string;
  modelSource?: ModelSource;
  modelTypes?: string[];
  capabilities?: string[];
  contextLength?: string | number;
  maxOutputTokens?: number | null;
  /** @deprecated prefer priceTiers[0]; kept for employee self-maas forms */
  inputPrice?: number;
  inputPriceUnit?: ModelPriceInputUnit;
  outputPrice?: number;
  outputPriceUnit?: ModelPriceInputUnit;
  cachePrice?: number;
  cachePriceUnit?: ModelPriceInputUnit;
  implicitCacheHitPrice?: number;
  implicitCacheHitPriceUnit?: ModelPriceInputUnit;
  explicitCacheReadPrice?: number;
  explicitCacheReadPriceUnit?: ModelPriceInputUnit;
  explicitCacheCreate5mPrice?: number;
  explicitCacheCreate5mPriceUnit?: ModelPriceInputUnit;
  explicitCacheCreate1hPrice?: number;
  explicitCacheCreate1hPriceUnit?: ModelPriceInputUnit;
  priceUnit?: ModelPriceInputUnit;
  priceTiers?: ModelCatalogPriceTierValues[];
}

export interface ModelCatalogProviderOption {
  value: string;
  label: ReactNode;
  baseUrl?: string;
  searchLabel?: string;
  searchText?: string;
}

export type ModelCatalogFormSection = 'asset' | 'channel' | 'pricing';

export interface ModelCatalogFormProps<T extends object> {
  form: FormInstance<T>;
  providerOptions: ModelCatalogProviderOption[];
  onFinish?: FormProps<T>['onFinish'];
  onValuesChange?: FormProps<T>['onValuesChange'];
  extraConfigFields?: ReactNode;
  providerPlaceholder?: string;
  configSubtitle?: string;
  upstreamModelIdLabel?: string;
  upstreamModelIdPlaceholder?: string;
  checkingModel?: boolean;
  onCheckModel?: () => void;
  modelSpecs?: readonly ModelSpecView[];
  modelSpecsQuery?: {
    data: readonly ModelSpecView[] | undefined;
    isLoading: boolean;
    error: ApiError | null;
    refetch: () => unknown;
  };
  onModelSpecChange?: (modelSpecId: string | undefined, spec: ModelSpecView | undefined) => void;
  onProviderChange?: (providerId: string | undefined) => void;
  /** Admin catalog uses input-length tiers; employee self-maas keeps flat rates. */
  priceMode?: 'flat' | 'tiers';
  pricingSource?: CatalogPriceFormSource;
  /** When set, only render these sections (for detail-page scoped edit). */
  sections?: readonly ModelCatalogFormSection[];
  /** Steps or a surrounding editor may already label the active section. */
  showSectionTitles?: boolean;
  renderAssetDetails?: (spec: ModelSpecView | undefined, fields: ReactNode) => ReactNode;
  /**
   * When true, render section fields only (parent owns the Ant Design Form).
   * Used by multi-step create pages.
   */
  omitFormWrapper?: boolean;
}

export const MODEL_PROTOCOL_OPTIONS = [
  { label: 'OpenAI Chat Completions', value: 'openai.chat' as const },
  { label: 'OpenAI Embeddings', value: 'openai.embeddings' as const },
  { label: 'OpenAI Responses', value: 'openai.responses' as const },
  { label: 'Anthropic Messages', value: 'anthropic.messages' as const },
  { label: 'Gemini GenerateContent', value: 'gemini.generate_content' as const },
  { label: 'Ark Chat Completions', value: 'ark.chat' as const },
  ...MEDIA_INFERENCE_INTERFACES.map(({ protocol, label }) => ({ label, value: protocol }))
];

export const MODEL_SOURCE_OPTIONS: Array<{ label: string; value: ModelSource }> = [
  {
    get label() {
      return interfaceCopy('开源');
    },
    value: 'open'
  },
  {
    get label() {
      return interfaceCopy('闭源');
    },
    value: 'closed'
  },
  {
    get label() {
      return interfaceCopy('未知');
    },
    value: 'unknown'
  }
];

function modelSpecSelectOptions(modelSpecs: readonly ModelSpecView[]) {
  return modelSpecs.map((spec) => ({
    value: spec.id,
    label: (
      <span className="model-catalog-reference-option">
        <BrandLogoAvatar
          logo={resolveModelProviderLogo(spec.publisher, spec.vendor)}
          label={spec.publisher || spec.vendor}
          className="model-catalog-brand-logo model-catalog-brand-logo-sm"
          imgClassName="model-catalog-brand-logo-img"
          fallbackClassName="model-catalog-brand-logo-fallback"
        />
        <span>
          <strong>{spec.baseModelName}</strong>
          <small>
            {spec.id} · {modelSpecStatusLabel(spec.status)}
          </small>
        </span>
        <em>{spec.publisher || spec.vendor}</em>
      </span>
    ),
    selectedLabel: <ModelSpecSelectedLabel spec={spec} />,
    searchText: [spec.id, spec.baseModelName, spec.officialName, spec.vendor, spec.publisher].join(
      ' '
    )
  }));
}

export function modelSpecCatalogDefaults(
  spec: ModelSpecView | undefined
): Partial<ModelCatalogFormValues> {
  return {
    modelSpecId: spec?.id,
    baseModelName: spec?.baseModelName,
    name: spec?.baseModelName ?? '',
    modelVendor: spec ? spec.publisher || spec.vendor : undefined,
    modelTypes: spec?.modelTypes ?? [],
    capabilities: spec?.modelFeatures ?? [],
    contextLength: spec ? formatTokenWindow(spec.contextWindow) : undefined,
    modelSource: spec?.modelSource
  };
}

export function modelSpecSelectionFields(
  spec: ModelSpecView | undefined
): Partial<ModelCatalogFormValues> {
  return {
    publicModelId: undefined,
    ...modelSpecCatalogDefaults(spec)
  };
}

const MODEL_PRICE_TIER_VALUE_FIELDS = [
  'inputPrice',
  'outputPrice',
  'implicitCacheHitPrice',
  'explicitCacheReadPrice',
  'cacheCreationPrice',
  'reasoningOutputPrice',
  'imageOutputPrice'
] as const satisfies ReadonlyArray<keyof ModelCatalogPriceTierValues>;

export function defaultModelCatalogPriceTierValue(
  minInputTokens = 0,
  maxOutputTokens: number | null = null
): ModelCatalogPriceTierValues {
  return {
    minInputTokens,
    maxInputTokens: null,
    minOutputTokens: 0,
    maxOutputTokens,
    inputPrice: 0,
    outputPrice: 0,
    implicitCacheHitPrice: 0,
    explicitCacheReadPrice: 0,
    cacheCreationPrice: 0,
    reasoningOutputPrice: 0,
    imageOutputPrice: 0
  };
}

export function convertModelCatalogPriceTiersUnit(
  tiers: readonly ModelCatalogPriceTierValues[],
  from: ModelPriceInputUnit,
  to: ModelPriceInputUnit
): ModelCatalogPriceTierValues[] {
  if (from === to) return tiers.map((tier) => ({ ...tier }));
  return tiers.map((tier) => {
    const converted = { ...tier };
    for (const field of MODEL_PRICE_TIER_VALUE_FIELDS) {
      if (tier[field] == null) continue;
      converted[field] = modelPriceFromPer1k(modelPriceToPer1k(tier[field], from), to);
    }
    return converted;
  });
}

export function ModelCatalogForm<T extends object>({
  form,
  providerOptions,
  onFinish,
  onValuesChange,
  extraConfigFields,
  providerPlaceholder = '选择供应商',
  configSubtitle,
  upstreamModelIdLabel = '上游模型 ID',
  upstreamModelIdPlaceholder = 'GLM-5.2 / qwen-plus-latest',
  checkingModel = false,
  onCheckModel,
  modelSpecs: suppliedModelSpecs = [],
  modelSpecsQuery,
  onModelSpecChange,
  onProviderChange,
  priceMode = 'flat',
  pricingSource,
  sections,
  showSectionTitles = true,
  renderAssetDetails,
  omitFormWrapper = false
}: ModelCatalogFormProps<T>) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const catalogForm = form as unknown as FormInstance<ModelCatalogFormValues>;
  const showSection = (section: ModelCatalogFormSection) => !sections || sections.includes(section);
  const specsUnavailable = Boolean(modelSpecsQuery?.error || modelSpecsQuery?.isLoading);
  const modelSpecs = specsUnavailable ? [] : (modelSpecsQuery?.data ?? suppliedModelSpecs);
  const selectedModelSpecId = Form.useWatch('modelSpecId', { form: catalogForm, preserve: true });
  const selectedModelSpec = modelSpecs.find((spec) => spec.id === selectedModelSpecId);
  const providerId = Form.useWatch('providerId', { form: catalogForm, preserve: true });
  const providerBaseUrl = providerOptions.find((option) => option.value === providerId)?.baseUrl;
  // A directory read only while configuring a connection cannot confirm an ID entered here.
  const manualRegistration =
    (providerBaseUrl && !modelConnectionOptions({ baseUrl: providerBaseUrl }).languages.length) ||
    requiresManualModelRegistration(providerBaseUrl) ||
    !readsModelDirectoryOnSelection(providerBaseUrl);
  const upstreamModelField = (
    <Form.Item
      name="upstreamModelId"
      noStyle
      rules={[{ required: true, message: '请输入模型 ID' }]}
    >
      <Input
        aria-label={upstreamModelIdLabel}
        placeholder={manualRegistration ? undefined : upstreamModelIdPlaceholder}
      />
    </Form.Item>
  );

  const handleModelSpecChange = (modelSpecId?: string) => {
    const spec = modelSpecs.find((item) => item.id === modelSpecId);
    catalogForm.setFieldsValue(modelSpecSelectionFields(spec));
    onModelSpecChange?.(modelSpecId, spec);
  };

  const currencies = mixedCatalogCurrencies(pricingSource);
  const handlePriceUnitChange = (previous: ModelPriceInputUnit, next: ModelPriceInputUnit) => {
    const tiers =
      (catalogForm.getFieldValue('priceTiers') as ModelCatalogPriceTierValues[] | undefined) ?? [];
    catalogForm.setFieldsValue({
      priceTiers: convertModelCatalogPriceTiersUnit(tiers, previous, next)
    });
  };

  const assetDetails = (
    <>
      {selectedModelSpec && (
        <FormFull>
          <ModelSpecSummary
            spec={selectedModelSpec}
            onReplace={() => {
              catalogForm.setFieldValue('modelSpecId', undefined);
              onModelSpecChange?.(undefined, undefined);
            }}
          />
        </FormFull>
      )}

      <FormFull>
        <AssetLocalizationFields placeholderName="Model" layout="model" />
      </FormFull>
    </>
  );
  const body = (
    <>
      {showSection('asset') ? (
        <FormSection title={showSectionTitles ? interfaceCopy('标准模型资产') : undefined} compact>
          <FormFull>
            <Form.Item
              label={interfaceCopy('标准模型资产')}
              name="modelSpecId"
              rules={[
                { required: true, message: '请选择标准模型资产' },
                {
                  validator: (_rule, value: string | undefined) =>
                    !value || modelSpecs.some((spec) => spec.id === String(value))
                      ? Promise.resolve()
                      : Promise.reject(new Error('该标准模型资产不存在，请重新选择'))
                }
              ]}
            >
              <Select
                showSearch={{ optionFilterProp: 'searchText' }}
                disabled={modelSpecs.length === 0}
                placeholder={
                  modelSpecs.length
                    ? interfaceCopy('搜索标准资产名称、发布者或基础模型')
                    : interfaceCopy('暂无可选模型资产')
                }
                className="model-catalog-reference-select"
                optionLabelProp="selectedLabel"
                options={modelSpecSelectOptions(modelSpecs)}
                onChange={handleModelSpecChange}
              />
            </Form.Item>
            <Form.Item name="publicModelId" hidden>
              <Input />
            </Form.Item>
          </FormFull>

          {modelSpecsQuery && specsUnavailable ? (
            <FormFull>
              <QueryState
                data={undefined}
                isLoading={modelSpecsQuery.isLoading}
                error={modelSpecsQuery.error}
                isEmpty={() => true}
                onRetry={() => {
                  void modelSpecsQuery.refetch();
                }}
              >
                {() => null}
              </QueryState>
            </FormFull>
          ) : modelSpecs.length === 0 ? (
            <FormFull>
              <Alert
                showIcon
                type="warning"
                title={interfaceCopy('暂无标准模型资产')}
                description={interfaceCopy('请联系平台超级管理员添加模型资产后再配置渠道模型。')}
              />
            </FormFull>
          ) : null}
          <Form.Item name="baseModelName" hidden>
            <Input />
          </Form.Item>
          {renderAssetDetails ? (
            <FormFull>{renderAssetDetails(selectedModelSpec, assetDetails)}</FormFull>
          ) : (
            assetDetails
          )}
          <Form.Item name="modelVendor" hidden>
            <Input />
          </Form.Item>
          <Form.Item name="modelSource" hidden>
            <Input />
          </Form.Item>
          <Form.Item name="modelTypes" hidden>
            <Select mode="multiple" />
          </Form.Item>
          <Form.Item name="capabilities" hidden>
            <Select mode="multiple" />
          </Form.Item>
          <Form.Item name="contextLength" hidden>
            <Input />
          </Form.Item>
        </FormSection>
      ) : null}

      {showSection('channel') ? (
        <FormSection
          title={showSectionTitles ? interfaceCopy('渠道模型') : undefined}
          description={configSubtitle}
        >
          <Form.Item
            label={interfaceCopy('供应商')}
            name="providerId"
            rules={[{ required: true, message: '请选择供应商' }]}
          >
            <Select
              showSearch={{ optionFilterProp: 'searchLabel' }}
              options={providerOptions}
              placeholder={providerPlaceholder}
              onChange={onProviderChange}
            />
          </Form.Item>
          <Form.Item
            label={upstreamModelIdLabel}
            required
            extra={manualRegistration ? interfaceCopy('填写模型 ID 或推理接入点 ID。') : undefined}
          >
            {!manualRegistration && onCheckModel ? (
              <FieldActions
                field={upstreamModelField}
                actions={
                  <Button loading={checkingModel} onClick={onCheckModel}>
                    {interfaceCopy('验证')}
                  </Button>
                }
              />
            ) : (
              upstreamModelField
            )}
          </Form.Item>
          <Form.Item
            label={interfaceCopy('上游模型名称')}
            name="upstreamModelName"
            rules={[{ required: true, message: '请输入上游模型名称' }]}
          >
            <Input placeholder={interfaceCopy('渠道返回或渠道文档中的模型名称')} />
          </Form.Item>
          <Form.Item
            name="maxOutputTokens"
            label={interfaceCopy('最大输出 Token 数')}
            rules={[{ type: 'integer', min: 1, max: 2147483647, message: '请输入正整数' }]}
          >
            <InputNumber
              min={1}
              max={2147483647}
              precision={0}
              placeholder={interfaceCopy('例如 131072')}
            />
          </Form.Item>
          <Form.Item
            name="webSearchEnabled"
            label={interfaceCopy('允许模型原生联网搜索')}
            valuePropName="checked"
            initialValue={true}
            extra={interfaceCopy('能力继承自标准模型资产；可用时由模型决定是否搜索。')}
          >
            <Switch />
          </Form.Item>
          {extraConfigFields}
        </FormSection>
      ) : null}

      {showSection('pricing') && priceMode === 'tiers' ? (
        <FormSection
          title={showSectionTitles ? interfaceCopy('分段价格') : undefined}
          description={interfaceCopy(
            '按输入与输出 Token 区间匹配价格；每组区间需连续，最后一档上限留空。'
          )}
          extra={
            <Form.Item
              label={interfaceCopy('价格单位')}
              name="priceUnit"
              rules={[{ required: true, message: '请选择计价单位' }]}
              className="model-catalog-price-unit"
            >
              <PriceUnitSelect
                mixed={Boolean(currencies)}
                style={{ width: '100%' }}
                beforeChange={handlePriceUnitChange}
              />
            </Form.Item>
          }
        >
          <FormFull>
            <Form.List name="priceTiers">
              {(fields, { add, remove }) => {
                const tiers =
                  (catalogForm.getFieldValue('priceTiers') as
                    ModelCatalogPriceTierValues[] | undefined) ?? [];
                const last = tiers.at(-1);
                const nextTier =
                  last?.maxOutputTokens != null
                    ? {
                        ...defaultModelCatalogPriceTierValue(Number(last.minInputTokens ?? 0)),
                        maxInputTokens: last.maxInputTokens ?? null,
                        minOutputTokens: Number(last.maxOutputTokens) + 1
                      }
                    : defaultModelCatalogPriceTierValue(Number(last?.maxInputTokens ?? 0));
                const cannotAppend =
                  last !== undefined && last.maxInputTokens == null && last.maxOutputTokens == null;
                return (
                  <div className="model-catalog-price-tiers">
                    <ModelPriceTierEditor
                      fields={fields}
                      onRemove={remove}
                      currencies={currencies}
                      allowMissing={Boolean(pricingSource)}
                    />
                    <Button
                      type="text"
                      style={{ justifySelf: 'start' }}
                      title={
                        cannotAppend ? interfaceCopy('请先设置当前分段的输入或输出上限') : undefined
                      }
                      icon={<Plus size={14} />}
                      disabled={cannotAppend}
                      onClick={() => add(nextTier)}
                    >
                      {interfaceCopy('添加价格分段')}
                    </Button>
                  </div>
                );
              }}
            </Form.List>
          </FormFull>
        </FormSection>
      ) : null}

      {showSection('pricing') && priceMode === 'flat' ? (
        <FormSection title={showSectionTitles ? interfaceCopy('价格配置') : undefined}>
          <PriceInput
            label={interfaceCopy('输入价格')}
            priceName="inputPrice"
            unitName="inputPriceUnit"
          />
          <PriceInput
            label={interfaceCopy('输出价格')}
            priceName="outputPrice"
            unitName="outputPriceUnit"
          />
          <PriceInput
            label={interfaceCopy('隐式缓存命中')}
            priceName="implicitCacheHitPrice"
            unitName="implicitCacheHitPriceUnit"
          />
          <PriceInput
            label={interfaceCopy('显式缓存读取')}
            priceName="explicitCacheReadPrice"
            unitName="explicitCacheReadPriceUnit"
          />
          <PriceInput
            label={interfaceCopy('显式缓存创建(5m)')}
            priceName="explicitCacheCreate5mPrice"
            unitName="explicitCacheCreate5mPriceUnit"
          />
          <PriceInput
            label={interfaceCopy('显式缓存创建(1h)')}
            priceName="explicitCacheCreate1hPrice"
            unitName="explicitCacheCreate1hPriceUnit"
          />
        </FormSection>
      ) : null}
      {showSection('pricing') ? (
        <ModelInferencePricingFields capabilities={selectedModelSpec?.protocolCapabilities} />
      ) : null}
    </>
  );

  if (omitFormWrapper) {
    return <div className="model-catalog-form">{body}</div>;
  }

  return (
    <Form<T>
      form={form}
      layout="vertical"
      onFinish={onFinish}
      onValuesChange={onValuesChange}
      className="model-catalog-form"
    >
      {body}
    </Form>
  );
}

interface ModelPriceTierField {
  key: number;
  name: number;
}

function ModelPriceTierEditor({
  fields,
  onRemove,
  currencies,
  allowMissing
}: {
  currencies: ReturnType<typeof mixedCatalogCurrencies>;
  allowMissing: boolean;
  fields: ModelPriceTierField[];
  onRemove: (index: number | number[]) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const priceUnit = usePriceUnitCaption();
  return (
    <div className="model-catalog-price-tier-list">
      {fields.map((field, index) => (
        <section
          key={field.key}
          className="model-catalog-price-tier"
          aria-label={interfaceCopy('价格分段 {{v0}}', { v0: index + 1 })}
        >
          <header className="model-catalog-price-tier-heading">
            <strong>{interfaceCopy('价格分段 {{v0}}', { v0: index + 1 })}</strong>
            {fields.length > 1 ? (
              <ConfirmActionButton
                type="text"
                aria-label={interfaceCopy('删除价格分段 {{v0}}', { v0: index + 1 })}
                icon={<Trash2 size={15} />}
                onConfirm={() => onRemove(field.name)}
              />
            ) : null}
          </header>
          <PriceTierGroup title={interfaceCopy('适用范围')} columns={4}>
            <PriceTierNumberInput
              field={field}
              name="minInputTokens"
              label={interfaceCopy('输入 Token 起点（含）')}
              required
              integer
            />
            <PriceTierNumberInput
              field={field}
              name="maxInputTokens"
              label={interfaceCopy('输入 Token 上限（不含）')}
              placeholder={interfaceCopy('无上限')}
              integer
            />
            <PriceTierNumberInput
              field={field}
              name="minOutputTokens"
              label={interfaceCopy('输出 Token 起点（含）')}
              required
              integer
            />
            <PriceTierNumberInput
              field={field}
              name="maxOutputTokens"
              label={interfaceCopy('输出 Token 上限（含）')}
              placeholder={interfaceCopy('无上限')}
              integer
            />
          </PriceTierGroup>
          <PriceTierGroup title={interfaceCopy('基础计费')} columns={4}>
            <PriceTierNumberInput
              field={field}
              name="inputPrice"
              currency={currencies?.inputCurrency}
              label={interfaceCopy('输入（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
            <PriceTierNumberInput
              field={field}
              name="outputPrice"
              currency={currencies?.outputCurrency}
              label={interfaceCopy('输出（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
            <PriceTierNumberInput
              field={field}
              name="reasoningOutputPrice"
              currency={currencies?.outputCurrency}
              label={interfaceCopy('推理输出（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
            <PriceTierNumberInput
              field={field}
              name="imageOutputPrice"
              currency={currencies?.outputCurrency}
              label={interfaceCopy('图片输出（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
          </PriceTierGroup>
          <PriceTierGroup title={interfaceCopy('缓存计费')} columns={3}>
            <PriceTierNumberInput
              field={field}
              name="implicitCacheHitPrice"
              currency={currencies?.cacheCurrency}
              label={interfaceCopy('隐式缓存命中（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
            <PriceTierNumberInput
              field={field}
              name="explicitCacheReadPrice"
              currency={currencies?.cacheCurrency}
              label={interfaceCopy('显式缓存读取（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
            <PriceTierNumberInput
              field={field}
              name="cacheCreationPrice"
              currency={currencies?.cacheCurrency}
              label={interfaceCopy('缓存创建（{{unit}}）', { unit: priceUnit })}
              required={!allowMissing}
            />
          </PriceTierGroup>
        </section>
      ))}
    </div>
  );
}

function usePriceUnitCaption() {
  const unit = Form.useWatch('priceUnit') as ModelPriceInputUnit | undefined;
  const option = modelPriceInputOption(unit);
  const scale = option.displayUnit === '1k' ? '千 Token' : '百万 Token';
  return `${option.currency === 'USD' ? '美元' : '元'} / ${scale}`;
}

function PriceTierGroup({
  title,
  columns,
  children
}: {
  title: string;
  columns: 3 | 4;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="model-catalog-price-group">
      <strong>{title}</strong>
      <Row gutter={[12, 12]} className="model-catalog-price-group-fields">
        {Children.toArray(children).map((child, index) => (
          <Col key={index} xs={24} md={12} xl={columns === 4 ? 6 : 8}>
            {child}
          </Col>
        ))}
      </Row>
    </div>
  );
}

function PriceTierNumberInput({
  field,
  name,
  label,
  required,
  integer,
  placeholder,
  currency
}: {
  field: ModelPriceTierField;
  name: keyof ModelCatalogPriceTierValues;
  label: string;
  required?: boolean;
  integer?: boolean;
  placeholder?: string;
  currency?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Form.Item
      label={currency ? `${label}（${currency}）` : label}
      name={[field.name, name]}
      className="model-catalog-price-field"
      rules={required ? [{ required: true, message: `请输入${label}` }] : undefined}
    >
      <InputNumber
        min={0}
        step={integer ? 1 : 0.0001}
        precision={integer ? 0 : 6}
        placeholder={placeholder}
        style={{ width: '100%' }}
      />
    </Form.Item>
  );
}

interface PriceUnitSelectProps extends Omit<
  SelectProps<ModelPriceInputUnit>,
  'onChange' | 'options'
> {
  mixed?: boolean;
  beforeChange: (previous: ModelPriceInputUnit, next: ModelPriceInputUnit) => void;
  onChange?: SelectProps<ModelPriceInputUnit>['onChange'];
}

function PriceUnitSelect({ mixed, beforeChange, onChange, value, ...props }: PriceUnitSelectProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Select<ModelPriceInputUnit>
      {...props}
      value={value}
      options={
        mixed
          ? MODEL_PRICE_INPUT_OPTIONS.filter(
              (option) => option.currency === modelPriceInputOption(value ?? undefined).currency
            ).map((option) => ({
              value: option.value,
              label: interfaceCopy(option.displayUnit === '1k' ? '每千 Token' : '每百万 Token')
            }))
          : MODEL_PRICE_INPUT_OPTIONS
      }
      onChange={(next, option) => {
        beforeChange(value ?? DEFAULT_MODEL_PRICE_INPUT_UNIT, next);
        onChange?.(next, option);
      }}
    />
  );
}

function PriceInput({
  label,
  priceName,
  unitName
}: {
  label: string;
  priceName: string | Array<string | number>;
  unitName: string | Array<string | number>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Form.Item label={label}>
      <Space.Compact block>
        <Form.Item name={priceName} noStyle>
          <InputNumber
            className="model-catalog-flat-price-input"
            min={0}
            step={0.0001}
            precision={4}
          />
        </Form.Item>
        <Form.Item name={unitName} noStyle rules={[{ required: true }]}>
          <Select
            popupMatchSelectWidth={false}
            getPopupContainer={(trigger) => trigger.parentElement ?? document.body}
            className="model-catalog-flat-price-unit"
            options={MODEL_PRICE_INPUT_OPTIONS.map(({ label: optionLabel, value }) => ({
              label: optionLabel,
              value
            }))}
          />
        </Form.Item>
      </Space.Compact>
    </Form.Item>
  );
}

function ModelSpecSelectedLabel({ spec }: { spec: ModelSpecView }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <span className="model-catalog-reference-selected-label">
      <BrandLogoAvatar
        logo={resolveModelProviderLogo(spec.publisher, spec.vendor)}
        label={spec.publisher || spec.vendor}
        className="model-catalog-brand-logo model-catalog-brand-logo-xs"
        imgClassName="model-catalog-brand-logo-img"
        fallbackClassName="model-catalog-brand-logo-fallback"
      />
      <strong>{spec.baseModelName}</strong>
      <small>{spec.id}</small>
      <em>{spec.publisher || spec.vendor}</em>
    </span>
  );
}

function ModelSpecSummary({ spec, onReplace }: { spec: ModelSpecView; onReplace: () => void }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const source =
    spec.modelSource === 'open'
      ? interfaceCopy('开源')
      : spec.modelSource === 'closed'
        ? interfaceCopy('闭源')
        : interfaceCopy('未知');
  const abilities = [
    ...new Set([
      ...spec.modelTypes.map(modelTypeLabel),
      ...spec.modalities.map(modelTypeLabel),
      ...spec.modelFeatures
    ])
  ];
  const context = spec.contextWindow
    ? `${formatTokenWindow(spec.contextWindow)} ${interfaceCopy('上下文')}`
    : interfaceCopy('上下文未公布');
  return (
    <article className="model-catalog-asset-summary">
      <header>
        <strong>{spec.officialName || spec.displayName || spec.baseModelName}</strong>
        <Button onClick={onReplace}>{interfaceCopy('更换')}</Button>
      </header>
      <p>{[spec.publisher || spec.vendor, source, context].filter(Boolean).join(' · ')}</p>
      <p>
        {interfaceCopy('基础模型')}：{spec.baseModelName}
      </p>
      <p className="model-catalog-abilities">
        {abilities.map((label) => (
          <span key={label}>{label}</span>
        ))}
      </p>
    </article>
  );
}

function modelSpecStatusLabel(status: ModelSpecView['status']) {
  switch (status) {
    case 'stable':
      return '稳定';
    case 'preview':
      return '预览';
    case 'deprecated':
      return '已弃用';
  }
}

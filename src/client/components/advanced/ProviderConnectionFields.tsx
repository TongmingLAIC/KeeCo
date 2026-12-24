import '@keeco/components/mobile/MobileModelHero.css';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useModelServiceCatalog } from '@keeco/shared/hooks/modelServices';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  EyeOff,
  KeyRound,
  LayoutGrid,
  SlidersHorizontal
} from 'lucide-react';
import { Button, Form, Input, UnifiedSearchInput } from '@keeco/components/basic';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { llmProviderLogoRecords, resolveModelProviderLogo } from '@keeco/shared/brandLogos';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { modelServiceLogo, modelServiceText } from '@keeco/shared/modelServicePresentation';
import { providerDirectoryChoices } from '@keeco/shared/modelConfiguration';
import add from '@keeco/shared/assets/modelSetup/add.svg';
import change from '@keeco/shared/assets/modelSetup/change.svg';
import eye from '@keeco/shared/assets/modelSetup/eye.svg';
import key from '@keeco/shared/assets/modelSetup/key.svg';
import more from '@keeco/shared/assets/modelSetup/more.svg';
import next from '@keeco/shared/assets/modelSetup/next.svg';
import openCustom from '@keeco/shared/assets/modelSetup/openCustom.svg';
import openDirectory from '@keeco/shared/assets/modelSetup/openDirectory.svg';
import type { ProviderView } from '@keeco/shared/api';
import './ProviderConnectionFields.css';

export function ModelSetupHeading({
  label,
  onBack,
  busy
}: {
  label: string;
  onBack?: () => void;
  busy?: boolean;
}) {
  return (
    <span className="model-setup-heading">
      {onBack ? (
        <Button
          type="text"
          icon={<ArrowLeft size={18} />}
          aria-label={interfaceCopy('返回选择模型')}
          onClick={onBack}
          disabled={busy}
        />
      ) : (
        <SpectrumIcon name="model" size={24} aria-hidden />
      )}
      {label}
    </span>
  );
}

export function ProviderMark({ name, address }: { name: string; address?: string }) {
  const preset = matchSetupProvider(address);
  const logo = preset
    ? (modelServiceLogo(preset.modelService.name, preset.presentation) ??
      llmProviderLogoRecords[preset.modelService.name])
    : undefined;
  return (
    <BrandLogoAvatar
      label={name}
      logo={logo ?? resolveModelProviderLogo(name)}
      className="provider-connection-mark"
    />
  );
}

export function ProviderDirectory({
  value,
  onOpenSettings,
  welcome = false,
  sharedSearch,
  includeOperations = false,
  disabled,
  onChange
}: {
  value?: string;
  onOpenSettings?: (destination: 'directory' | 'custom') => void;
  welcome?: boolean;
  sharedSearch?: string;
  includeOperations?: boolean;
  disabled?: boolean;
  onChange(id?: string): void;
}) {
  const registry = useModelServiceCatalog();
  const mobile = useMobileForm();
  const quick = mobile && !!onOpenSettings;
  const [search, setSearch] = useState('');
  const directory = useRef<HTMLElement>(null);
  const nextFocus = useRef<string | undefined>(undefined);
  const providers = providerDirectoryChoices(includeOperations, registry);
  const preset = providers.find((item) => item.id === value);
  const query = (sharedSearch ?? search).trim().toLowerCase();
  const choices = onOpenSettings
    ? providers.filter((item) => item.presentation?.featured).slice(0, welcome ? 7 : undefined)
    : providers.filter((item) =>
        [
          item.id,
          item.label,
          modelServiceText(item.label, item.labels),
          item.baseUrl,
          item.protocol,
          'suggestedModel' in item ? (item.suggestedModel ?? '') : '',
          ...(includeOperations
            ? registry
                .routesForEndpoint(item.modelService.id, item.modelService.endpoint)
                .flatMap(({ protocol, operations, operationSchemas }) => [
                  protocol,
                  ...Object.keys(operations),
                  ...Object.values(operationSchemas ?? {}).map(({ description }) => description)
                ])
            : [])
        ].some((term) => term.toLowerCase().includes(query))
      );

  useEffect(() => {
    if (nextFocus.current) {
      directory.current
        ?.querySelector<HTMLElement>(`[data-choice="${nextFocus.current}"]`)
        ?.focus();
      nextFocus.current = undefined;
    }
  }, [value]);

  const select = (id: string) => {
    nextFocus.current = 'change';
    onChange(id);
  };
  const customAction = {
    id: 'custom' as const,
    label: '自定义供应商',
    detail: '填写服务地址和接口格式',
    Icon: SlidersHorizontal
  };
  const showCustomFirst =
    sharedSearch !== undefined &&
    [
      customAction.id,
      customAction.label,
      interfaceCopy(customAction.label),
      customAction.detail,
      interfaceCopy(customAction.detail)
    ].some((term) => term.toLowerCase().includes(query));
  const trailingActions =
    sharedSearch === undefined
      ? [
          ...(onOpenSettings && !quick
            ? [
                {
                  id: 'directory' as const,
                  label: '更多供应商',
                  detail: '浏览全部供应商',
                  Icon: LayoutGrid
                }
              ]
            : []),
          ...(!welcome ? [customAction] : [])
        ]
      : [];
  const renderAction = ({
    id,
    label,
    detail,
    Icon
  }: {
    id: 'directory' | 'custom';
    label: string;
    detail: string;
    Icon: typeof SlidersHorizontal;
  }) => (
    <Button
      key={id}
      disabled={disabled}
      data-choice={id}
      variant="outlined"
      className="provider-directory-choice provider-directory-action"
      aria-label={interfaceCopy(label)}
      onClick={() => (onOpenSettings && !quick ? onOpenSettings(id) : select(id))}
    >
      <span className="provider-custom-icon">
        {welcome ? <img src={more} alt="" /> : <Icon size={19} aria-hidden />}
      </span>
      <span className="provider-directory-copy">
        <strong>{interfaceCopy(label)}</strong>
        <small>{interfaceCopy(detail)}</small>
      </span>
      {welcome ? (
        <img src={openDirectory} className="provider-directory-arrow" alt="" />
      ) : (
        <ChevronRight size={15} className="provider-directory-arrow" aria-hidden />
      )}
    </Button>
  );
  return (
    <section
      ref={directory}
      className="provider-directory-picker"
      aria-label={interfaceCopy('模型供应商')}
    >
      {quick && (
        <div className="mobile-model-hero">
          {value && <span>{interfaceCopy('配置模型')}</span>}
          <strong>
            {preset
              ? modelServiceText(preset.label, preset.labels)
              : interfaceCopy(value ? '自定义供应商' : '选择模型服务')}
          </strong>
          <small>{interfaceCopy(value ? '连接你的模型' : '选择提供 API Key 的服务商')}</small>
        </div>
      )}
      {quick && !value && (
        <div className="provider-mobile-header">
          <strong>{interfaceCopy('服务商')}</strong>
          <Button type="link" disabled={disabled} onClick={() => onOpenSettings('directory')}>
            {interfaceCopy('管理连接')}
            <ChevronRight size={14} aria-hidden />
          </Button>
        </div>
      )}
      {value ? (
        <div className="provider-directory-selected">
          {preset ? (
            <ProviderMark name={preset.label} address={preset.baseUrl} />
          ) : (
            <span className="provider-custom-icon">
              <SlidersHorizontal size={18} aria-hidden />
            </span>
          )}
          <div>
            <strong>
              {preset
                ? modelServiceText(preset.label, preset.labels)
                : interfaceCopy('自定义供应商')}
            </strong>
            {preset && <small>{preset.baseUrl}</small>}
          </div>
          <Button
            disabled={disabled}
            data-choice="change"
            type={welcome ? 'link' : 'default'}
            size="small"
            onClick={() => {
              nextFocus.current =
                welcome && value !== 'custom' && !choices.some((choice) => choice.id === value)
                  ? 'directory'
                  : value;
              onChange(undefined);
            }}
          >
            {interfaceCopy('更换供应商')}
            {welcome && <img src={change} alt="" />}
          </Button>
        </div>
      ) : (
        <>
          {welcome && <h2>{interfaceCopy('模型供应商')}</h2>}
          {!onOpenSettings && sharedSearch === undefined && (
            <div className="provider-directory-tools">
              <UnifiedSearchInput
                type="search"
                aria-label={interfaceCopy('搜索供应商')}
                placeholder={interfaceCopy('搜索供应商')}
                value={search}
                onChange={setSearch}
                allowClear
              />
            </div>
          )}
          {!choices.length && !showCustomFirst && (
            <StatusNotice as="span" tone="info" role="status">
              {interfaceCopy('没有匹配的供应商')}
            </StatusNotice>
          )}
          <div
            className={`provider-directory-grid${onOpenSettings ? ' provider-directory-quick' : ''}`}
          >
            {showCustomFirst && renderAction(customAction)}
            {choices.map((item) => (
              <Button
                key={item.id}
                disabled={disabled}
                data-choice={item.id}
                className="provider-directory-choice"
                variant="outlined"
                aria-label={modelServiceText(item.label, item.labels)}
                onClick={() => select(item.id)}
              >
                <ProviderMark name={item.label} address={item.baseUrl} />
                <span className="provider-directory-copy">
                  <strong>{modelServiceText(item.label, item.labels)}</strong>
                  <small title={item.baseUrl}>
                    {new URL(item.baseUrl).host}
                    {'route' in item && ` · ${item.protocol}`}
                  </small>
                </span>
                {welcome ? (
                  <img src={next} className="provider-directory-arrow" alt="" />
                ) : (
                  <ChevronRight size={15} className="provider-directory-arrow" aria-hidden />
                )}
              </Button>
            ))}
            {trailingActions.map(renderAction)}
          </div>
          {welcome && onOpenSettings && (
            <Button
              type="link"
              className="provider-directory-custom"
              data-choice="custom"
              disabled={disabled}
              onClick={() => onOpenSettings('custom')}
            >
              <img src={add} alt="" />
              {interfaceCopy(customAction.label)}
              <img src={openCustom} alt="" />
            </Button>
          )}
        </>
      )}
    </section>
  );
}

/** A saved credential belongs to one endpoint, not just one origin: /v1 and /v2 are different services. */
export function changedConnectionEndpoint(saved?: string, current?: string) {
  try {
    if (!saved || !current) return false;
    const endpoint = (value: string) => {
      const url = new URL(value);
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
    };
    return endpoint(saved) !== endpoint(current);
  } catch {
    return false;
  }
}

/** A page a Model service declares; its host stays visible because the declaration chose it. */
export function ProviderPageLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="provider-page-link" href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <small>{new URL(href).host}</small>
      <ExternalLink size={12} aria-hidden />
    </a>
  );
}

/** Declared help for a field, followed by the page it points to. */
export function ProviderFieldHelp({ text, link }: { text?: string | undefined; link?: ReactNode }) {
  if (!text && !link) return undefined;
  return (
    <span className="provider-field-help">
      {text && <span>{text}</span>}
      {link}
    </span>
  );
}

export function ProviderKeyField({
  saved,
  welcome = false,
  label = 'API Key',
  required = true,
  placeholder = '粘贴 API Key',
  help
}: {
  saved?: Pick<ProviderView, 'baseUrl' | 'credentialStatus' | 'apiKeyPreview'>;
  welcome?: boolean;
  label?: string;
  required?: boolean;
  placeholder?: string;
  /** Where to obtain the key; shown while no saved-key notice applies. */
  help?: ReactNode;
}) {
  const form = Form.useFormInstance();
  const baseUrl = Form.useWatch('baseUrl', { form, preserve: true });
  const changed = changedConnectionEndpoint(saved?.baseUrl, baseUrl);
  const [replacementFor, setReplacementFor] = useState<typeof saved>();
  const replacing = saved !== undefined && replacementFor === saved;
  const canKeep = saved?.credentialStatus === 'ok' && !changed;
  if (canKeep && !replacing)
    return (
      <Form.Item key="saved" label={label}>
        <div className="provider-credential-status">
          <KeyRound size={16} aria-hidden />
          <span>
            {saved?.apiKeyPreview && <code>{saved.apiKeyPreview}</code>}
            <small>{interfaceCopy('已加密保存')}</small>
          </span>
          <Button size="small" variant="outlined" onClick={() => setReplacementFor(saved)}>
            {interfaceCopy('更换密钥')}
          </Button>
        </div>
      </Form.Item>
    );
  return (
    <Form.Item
      key="input"
      label={label}
      name="apiKey"
      preserve={false}
      extra={
        changed ? (
          interfaceCopy('服务地址已变更，更换连接需要输入新密钥。')
        ) : canKeep ? (
          <Button
            type="link"
            inline
            onClick={() => {
              form.setFieldValue('apiKey', '');
              setReplacementFor(undefined);
            }}
          >
            {interfaceCopy('保留已有密钥')}
          </Button>
        ) : saved?.credentialStatus === 'unavailable' ? (
          interfaceCopy('无法读取已保存的密钥，请重新输入。')
        ) : (
          help
        )
      }
      rules={[
        {
          required: required || changed || replacing,
          whitespace: true,
          message: interfaceCopy('请填写 API Key')
        }
      ]}
    >
      <Input.Password
        autoComplete="new-password"
        placeholder={interfaceCopy(placeholder)}
        prefix={welcome && <img src={key} alt="" />}
        iconRender={
          welcome
            ? (visible) => (visible ? <EyeOff size={18} aria-hidden /> : <img src={eye} alt="" />)
            : undefined
        }
      />
    </Form.Item>
  );
}

export { ProviderAdministration } from './ProviderAdministration';

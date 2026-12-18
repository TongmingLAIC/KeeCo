import { ListItemButton } from '@keeco/components/basic';
import { resolveModelProviderLogo } from '@keeco/shared/brandLogos';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import personal from '@keeco/shared/assets/mobile/welcome/users.svg';
import enterprise from '@keeco/shared/assets/mobile/welcome/building2.svg';
import model from '@keeco/shared/assets/mobile/welcome/layers.svg';
import device from '@keeco/shared/assets/mobile/welcome/monitor.svg';
import chevron from '@keeco/shared/assets/mobile/chevronRight.svg';
import shield from '@keeco/shared/assets/mobile/welcome/shield-check.svg';
import pen from '@keeco/shared/assets/mobile/welcome/square-pen.svg';
import note from '@keeco/shared/assets/mobile/welcome/draft-note.svg';
import { glmWelcomeLogoUrl } from '@keeco/shared/assets/logos/mobileModels';

const options = {
  choice: [
    {
      step: 'personal',
      icon: personal,
      label: '个人使用',
      detail: '配置自己的模型，或连接已有设备'
    },
    {
      step: 'enterprise',
      icon: enterprise,
      label: '使用企业资源',
      detail: '通过企业邀请或连接码接入'
    }
  ],
  personal: [
    {
      step: 'model',
      icon: model,
      label: '在本机配置模型',
      detail: '选择服务商，填写 API Key',
      hint: '例如智谱 GLM、DeepSeek'
    },
    {
      step: 'device',
      icon: device,
      label: '连接已有设备',
      detail: '在另一台设备上打开 KeeCo',
      hint: '扫描或粘贴设备名片'
    }
  ]
} as const;

function Draft({ draft, ready = false }: { draft: string | undefined; ready?: boolean }) {
  if (!draft?.trim()) return null;
  return (
    <div className="welcome-draft">
      <strong>
        <img src={ready ? note : pen} alt="" />
        {interfaceCopy(ready ? '草稿 · 尚未发送' : '草稿已保留')}
      </strong>
      <p>{draft}</p>
    </div>
  );
}

export function MobileWelcomeChoices({
  step,
  draft,
  go
}: {
  step: keyof typeof options;
  draft: string | undefined;
  go(step: 'personal' | 'model' | 'device' | 'enterprise'): void;
}) {
  return (
    <>
      <div className="welcome-options">
        {options[step].map((item) => (
          <ListItemButton
            key={item.step}
            variant="row"
            aria-label={interfaceCopy(item.label)}
            onClick={() => go(item.step)}
          >
            <span className="welcome-option">
              <span className="welcome-option-icon">
                <img src={item.icon} alt="" />
              </span>
              <span>
                <strong>{interfaceCopy(item.label)}</strong>
                <small>{interfaceCopy(item.detail)}</small>
                {'hint' in item && <small>{interfaceCopy(item.hint)}</small>}
              </span>
              <img src={chevron} alt="" />
            </span>
          </ListItemButton>
        ))}
      </div>
      {step === 'choice' ? (
        <Draft draft={draft} />
      ) : (
        <p className="welcome-scope">
          <img src={shield} alt="" />
          {interfaceCopy('这些设置仅对当前用户生效')}
        </p>
      )}
    </>
  );
}

export function MobileWelcomeModel({
  service,
  draft,
  onChoose
}: {
  service: string;
  draft: string | undefined;
  onChoose(): void;
}) {
  const defaults = useUserDefaultModel();
  const name =
    defaults.data?.available && !defaults.isError ? defaults.data.displayName : undefined;
  const logo = resolveModelProviderLogo(name, service);
  return (
    <>
      <ListItemButton variant="row" onClick={onChoose}>
        <span className="welcome-model">
          <img
            src={
              logo?.key === 'zhipu' || logo?.key === 'chatglm' || /^glm-/i.test(name ?? '')
                ? glmWelcomeLogoUrl
                : logo?.src || model
            }
            alt=""
          />
          <span>
            <strong>{name || service || interfaceCopy('默认模型')}</strong>
            <small>
              {[name && service, interfaceCopy('当前用户')].filter(Boolean).join('   ·   ')}
            </small>
          </span>
          <span role="status">{interfaceCopy('已连接')}</span>
          <img src={chevron} alt="" />
        </span>
      </ListItemButton>
      <Draft draft={draft} ready />
    </>
  );
}

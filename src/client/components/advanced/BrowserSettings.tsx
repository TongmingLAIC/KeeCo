import { useId, useState } from 'react';
import { Bot, Globe, Keyboard, Monitor, Shield } from 'lucide-react';
import { Modal, Select, Switch } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { TextInput } from '@keeco/components/basic/TextFields';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  browserHomeAddress,
  browserSearchEngines,
  browserSearchHome
} from '@keeco/shared/browserAddress';
import {
  defaultBrowserPreferences,
  useBrowserPreferences,
  type BrowserPreferences
} from '@keeco/shared/browserPreferences';
import { AdvancedSettings, type AdvancedSettingsSection } from './AdvancedSettings';
import { SettingsRow, SettingsSection } from './PageSkeletons';
import './BrowserSettings.css';

/** Every editable setting is a local preference, shared by this account's browser tabs. */
export function BrowserSettings({ address, onClose }: { address: string; onClose: () => void }) {
  const { preferences, update } = useBrowserPreferences();
  const id = useId();
  const [homeDraft, setHomeDraft] = useState(preferences.homeAddress);
  const [homeError, setHomeError] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [beforeReset, setBeforeReset] = useState<BrowserPreferences | null>(null);
  const currentAddress = browserHomeAddress(address);
  function save(change: Partial<BrowserPreferences>) {
    const saved = update(change);
    setSaveFailed(!saved);
    if (saved) setBeforeReset(null);
    return saved;
  }
  function saveHome(value: string) {
    const homeAddress = value.trim() ? browserHomeAddress(value) : '';
    setHomeError(homeAddress === null);
    if (homeAddress !== null && save({ homeAddress })) setHomeDraft(homeAddress);
  }
  function toggle(
    key: 'fullAddress' | 'showHomeButton' | 'showAgentPointer' | 'showAgentActivity',
    label: string,
    description: string
  ) {
    return (
      <SettingsRow
        label={interfaceCopy(label)}
        description={interfaceCopy(description)}
        htmlFor={`${id}-${key}`}
      >
        <Switch
          id={`${id}-${key}`}
          aria-label={interfaceCopy(label)}
          checked={preferences[key]}
          onChange={(value) => save({ [key]: value })}
        />
      </SettingsRow>
    );
  }
  const sections: AdvancedSettingsSection[] = [
    {
      id: 'general',
      label: interfaceCopy('常规'),
      icon: <Globe size={18} />,
      keywords: [
        interfaceCopy('搜索引擎'),
        'Google Bing Baidu DuckDuckGo',
        interfaceCopy('百度'),
        interfaceCopy('主页与新标签页'),
        interfaceCopy('新标签页内容'),
        interfaceCopy('搜索首页'),
        interfaceCopy('空白页'),
        interfaceCopy('显示主页按钮'),
        interfaceCopy('主页地址')
      ],
      content: (
        <>
          <SettingsSection title={interfaceCopy('搜索引擎')}>
            <SettingsRow
              label={interfaceCopy('默认搜索引擎')}
              htmlFor={`${id}-engine`}
              description={interfaceCopy('用于地址栏和新标签页中的搜索。')}
            >
              <Select
                id={`${id}-engine`}
                aria-label={interfaceCopy('默认搜索引擎')}
                className="browser-settings-select"
                value={preferences.searchEngine}
                options={browserSearchEngines.map((value) => ({
                  value,
                  label: value === 'Baidu' ? interfaceCopy('百度') : value
                }))}
                onChange={(searchEngine) => save({ searchEngine })}
              />
            </SettingsRow>
          </SettingsSection>
          <SettingsSection title={interfaceCopy('主页与新标签页')}>
            <SettingsRow
              label={interfaceCopy('新标签页内容')}
              htmlFor={`${id}-new-tab`}
              description={interfaceCopy('选择搜索首页或简洁的空白页。')}
            >
              <Select
                id={`${id}-new-tab`}
                aria-label={interfaceCopy('新标签页内容')}
                className="browser-settings-select"
                value={preferences.newTabPage}
                options={[
                  { value: 'search', label: interfaceCopy('搜索首页') },
                  { value: 'blank', label: interfaceCopy('空白页') }
                ]}
                onChange={(newTabPage) => save({ newTabPage })}
              />
            </SettingsRow>
            {toggle('showHomeButton', '显示主页按钮', '在地址栏左侧显示主页入口。')}
            <form
              className="browser-settings-home"
              onSubmit={(event) => {
                event.preventDefault();
                saveHome(homeDraft);
              }}
            >
              <label htmlFor={`${id}-home`}>{interfaceCopy('主页地址')}</label>
              <p>{interfaceCopy('留空时打开默认搜索引擎的首页。')}</p>
              <div className="browser-settings-home-input">
                <TextInput
                  id={`${id}-home`}
                  aria-label={interfaceCopy('主页地址')}
                  aria-invalid={homeError || undefined}
                  aria-describedby={homeError ? `${id}-home-error` : undefined}
                  value={homeDraft}
                  maxLength={2048}
                  placeholder={browserSearchHome(preferences.searchEngine)}
                  autoComplete="off"
                  onChange={(event) => {
                    setHomeDraft(event.target.value);
                    setHomeError(false);
                  }}
                />
                <Button
                  htmlType="submit"
                  color="primary"
                  disabled={homeDraft === preferences.homeAddress}
                >
                  {interfaceCopy('保存')}
                </Button>
              </div>
              {homeError && (
                <StatusNotice id={`${id}-home-error`} tone="error" role="alert">
                  {interfaceCopy('请输入不含账号密码的 HTTP 或 HTTPS 网址。')}
                </StatusNotice>
              )}
              {currentAddress && (
                <Button
                  className="browser-settings-current-page"
                  onClick={() => saveHome(currentAddress)}
                >
                  {interfaceCopy('使用当前网页')}
                </Button>
              )}
            </form>
          </SettingsSection>
        </>
      )
    },
    {
      id: 'appearance',
      label: interfaceCopy('外观与显示'),
      icon: <Monitor size={18} />,
      keywords: [
        interfaceCopy('显示完整网址'),
        interfaceCopy('观看网页时的显示方式'),
        interfaceCopy('适应窗口'),
        interfaceCopy('按原始大小查看')
      ],
      content: (
        <SettingsSection>
          {toggle(
            'fullAddress',
            '显示完整网址',
            '在地址栏显示完整路径与参数；关闭时仅显示网站域名。'
          )}
          <SettingsRow
            label={interfaceCopy('观看网页时的显示方式')}
            htmlFor={`${id}-view`}
            description={interfaceCopy('应用于当前及后续网页。接管时自动适应窗口。')}
          >
            <Select
              id={`${id}-view`}
              aria-label={interfaceCopy('观看网页时的显示方式')}
              className="browser-settings-select"
              value={preferences.viewMode}
              options={[
                { value: 'fit', label: interfaceCopy('适应窗口') },
                { value: 'original', label: interfaceCopy('按原始大小查看') }
              ]}
              onChange={(viewMode) => save({ viewMode })}
            />
          </SettingsRow>
        </SettingsSection>
      )
    },
    {
      id: 'agent',
      label: interfaceCopy('智能体协作'),
      icon: <Bot size={18} />,
      keywords: [
        interfaceCopy('接管'),
        interfaceCopy('显示智能体光标'),
        interfaceCopy('显示详细操作状态')
      ],
      content: (
        <SettingsSection>
          {toggle('showAgentPointer', '显示智能体光标', '在网页中显示智能体的指针位置和点击提示。')}
          {toggle(
            'showAgentActivity',
            '显示详细操作状态',
            '在控制卡片中显示正在读取、点击、输入等具体动作。'
          )}
          <p className="browser-settings-note">
            {interfaceCopy('控制状态和接管按钮始终显示，你可以随时接管网页。')}
          </p>
        </SettingsSection>
      )
    },
    {
      id: 'privacy',
      label: interfaceCopy('隐私与重置'),
      icon: <Shield size={18} />,
      keywords: [
        'Cookie',
        interfaceCopy('登录状态'),
        interfaceCopy('本地存储'),
        interfaceCopy('网站数据与权限'),
        interfaceCopy('搜索内容'),
        interfaceCopy('偏好设置'),
        interfaceCopy('恢复默认设置')
      ],
      content: (
        <>
          <SettingsSection title={interfaceCopy('隐私与数据')}>
            <SettingsRow
              label={interfaceCopy('搜索内容')}
              description={interfaceCopy(
                '输入过程中不发送搜索建议请求，仅在提交搜索时访问所选搜索引擎。'
              )}
            >
              <span>{interfaceCopy('提交时发送')}</span>
            </SettingsRow>
            <SettingsRow
              label={interfaceCopy('偏好设置')}
              description={interfaceCopy('按账号保存在当前设备的应用存储中，不同步到其他设备。')}
            >
              <span>{interfaceCopy('保存在本机')}</span>
            </SettingsRow>
            <SettingsRow
              label={interfaceCopy('网站数据与权限')}
              description={interfaceCopy('Cookie、网站登录状态和站点权限暂不支持在此管理。')}
            >
              <span>{interfaceCopy('由浏览器会话管理')}</span>
            </SettingsRow>
          </SettingsSection>
          <SettingsSection title={interfaceCopy('恢复默认设置')}>
            <p className="browser-settings-note">
              {interfaceCopy(
                '重置搜索引擎、主页、显示与协作偏好；不会清除网站登录状态或会话记录。'
              )}
            </p>
            <div>
              <Button
                variant="outlined"
                onClick={() => {
                  const previous = preferences;
                  if (save({ ...defaultBrowserPreferences })) {
                    setHomeDraft('');
                    setHomeError(false);
                    setBeforeReset(previous);
                  }
                }}
              >
                {interfaceCopy('恢复默认设置')}
              </Button>
            </div>
            {beforeReset && (
              <StatusNotice
                role="status"
                tone="success"
                actions={
                  <Button
                    onClick={() => {
                      if (save(beforeReset)) {
                        setHomeDraft(beforeReset.homeAddress);
                        setHomeError(false);
                      }
                    }}
                  >
                    {interfaceCopy('撤销重置')}
                  </Button>
                }
              >
                {interfaceCopy('已恢复浏览器默认设置')}
              </StatusNotice>
            )}
          </SettingsSection>
        </>
      )
    },
    {
      id: 'keyboard',
      label: interfaceCopy('快捷键'),
      icon: <Keyboard size={18} />,
      keywords: [interfaceCopy('地址栏'), interfaceCopy('标签页'), 'Ctrl Command Escape'],
      content: (
        <SettingsSection>
          <p className="browser-settings-note">
            {interfaceCopy('以下快捷键在浏览器工作区中使用。')}
          </p>
          <SettingsRow label={interfaceCopy('选中地址栏')}>
            <kbd>⌘ / Ctrl + L</kbd>
          </SettingsRow>
          <SettingsRow label={interfaceCopy('取消地址栏编辑')}>
            <kbd>Esc</kbd>
          </SettingsRow>
          <SettingsRow
            label={interfaceCopy('切换标签页')}
            description={interfaceCopy('先将键盘焦点移到标签页。')}
          >
            <kbd>← / →</kbd>
          </SettingsRow>
          <SettingsRow label={interfaceCopy('跳到首个或末个标签页')}>
            <kbd>Home / End</kbd>
          </SettingsRow>
        </SettingsSection>
      )
    }
  ];
  return (
    <Modal
      open
      title={interfaceCopy('浏览器设置')}
      overlaySize="wide"
      bodyLayout="fixed"
      mobileFullscreen
      footer={
        <p className="browser-settings-scope">
          {interfaceCopy('用于当前设备的内置浏览器，修改后自动保存。主页地址需单独保存。')}
        </p>
      }
      onCancel={onClose}
      className="browser-settings-modal"
      classNames={{
        header: 'browser-settings-header',
        title: 'browser-settings-title',
        body: 'browser-settings-body',
        footer: 'browser-settings-footer'
      }}
    >
      {saveFailed && (
        <StatusNotice tone="error" role="alert">
          {interfaceCopy('浏览器设置未保存，请检查本地存储。')}
        </StatusNotice>
      )}
      <AdvancedSettings
        variant="dialog"
        className="browser-settings"
        title={interfaceCopy('浏览器设置')}
        sections={sections}
        searchLabel={interfaceCopy('搜索浏览器设置')}
        searchPlaceholder={interfaceCopy('搜索设置')}
        navLabel={interfaceCopy('浏览器设置分类')}
        emptyLabel={interfaceCopy('没有匹配的设置项')}
      />
    </Modal>
  );
}

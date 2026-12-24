import './BrowserToolbar.css';
import { useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  House,
  MoreHorizontal,
  RotateCw,
  Search,
  Settings
} from 'lucide-react';
import { Button } from '@keeco/components/basic/Controls';
import { Dropdown, type MenuProps } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  browserAddressTarget,
  browserSearchHome,
  parseBrowserUrl
} from '@keeco/shared/browserAddress';
import { useBrowserPreferences, type BrowserPreferences } from '@keeco/shared/browserPreferences';
import { BrowserSettings } from './BrowserSettings';

/** The input keeps the full URL available for selection, copying and editing. */
function displayAddress(address: string) {
  const url = parseBrowserUrl(address);
  if (!url) return address;
  if (url.protocol === 'https:') return url.host;
  if (url.protocol === 'http:') return url.origin;
  return address;
}

export function BrowserToolbar({
  address = '',
  onNavigate,
  onBack,
  onForward,
  onReload,
  canGoBack = false,
  canGoForward = false,
  loading = false,
  disabled = false,
  readOnly = false,
  newTab = false,
  pageMenuItems,
  children
}: {
  address?: string;
  onNavigate: (url: string) => void;
  onBack?: () => void;
  onForward?: () => void;
  onReload?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  newTab?: boolean;
  pageMenuItems?: MenuProps['items'];
  children?: ReactNode;
}) {
  const { preferences } = useBrowserPreferences();
  const [settingsOpen, setSettingsOpen] = useState(false);
  return (
    <div className="workspace-browser-toolbar">
      <nav className="workspace-browser-navigation" aria-label={interfaceCopy('浏览器导航')}>
        <Button
          variant="text"
          aria-label={interfaceCopy('后退')}
          title={interfaceCopy('后退')}
          disabled={disabled || readOnly || !canGoBack}
          onClick={onBack}
          icon={<ArrowLeft size={16} />}
        />
        <Button
          variant="text"
          aria-label={interfaceCopy('前进')}
          title={interfaceCopy('前进')}
          disabled={disabled || readOnly || !canGoForward}
          onClick={onForward}
          icon={<ArrowRight size={16} />}
        />
        <Button
          variant="text"
          className="workspace-browser-reload"
          aria-label={interfaceCopy('刷新')}
          aria-busy={loading}
          title={interfaceCopy(loading ? '正在打开网页' : '刷新')}
          disabled={loading || disabled || readOnly || !onReload}
          onClick={onReload}
          icon={
            <RotateCw
              size={15}
              className={loading ? 'workspace-browser-reload-spinner' : undefined}
            />
          }
        />
        {preferences.showHomeButton && (
          <Button
            variant="text"
            aria-label={interfaceCopy('打开主页')}
            title={interfaceCopy('打开主页')}
            disabled={disabled || readOnly}
            onClick={() =>
              onNavigate(preferences.homeAddress || browserSearchHome(preferences.searchEngine))
            }
            icon={<House size={16} />}
          />
        )}
      </nav>
      <BrowserAddress
        key={readOnly ? 'view' : 'edit'}
        address={address}
        disabled={disabled}
        readOnly={readOnly}
        newTab={newTab}
        preferences={preferences}
        onNavigate={onNavigate}
      />
      <div className="workspace-browser-tools">
        {children}
        <Dropdown
          trigger={['click']}
          menu={{
            items: [
              {
                key: 'settings',
                icon: <Settings size={15} />,
                label: interfaceCopy('浏览器设置'),
                onClick: () => setSettingsOpen(true)
              },
              ...(pageMenuItems?.length ? [{ type: 'divider' as const }, ...pageMenuItems] : [])
            ]
          }}
        >
          <Button
            size="small"
            variant="text"
            icon={<MoreHorizontal size={18} />}
            aria-label={interfaceCopy('更多操作')}
            title={interfaceCopy('更多操作')}
          />
        </Dropdown>
      </div>
      {settingsOpen && <BrowserSettings address={address} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

function BrowserAddress({
  address,
  onNavigate,
  disabled,
  readOnly,
  newTab,
  preferences
}: {
  address: string;
  onNavigate: (url: string) => void;
  disabled: boolean;
  readOnly: boolean;
  newTab: boolean;
  preferences: BrowserPreferences;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? address;
  const canSubmit = !disabled && !readOnly && !!value.trim();
  const target = draft !== null ? browserAddressTarget(draft, preferences.searchEngine) : null;
  const submitLabel =
    target?.kind === 'search'
      ? interfaceCopy('使用 {{engine}} 搜索', {
          engine:
            preferences.searchEngine === 'Baidu' ? interfaceCopy('百度') : preferences.searchEngine
        })
      : interfaceCopy('打开网页');
  return (
    <form
      data-workspace-address=""
      className="workspace-browser-location"
      data-has-address={Boolean(address)}
      onBlur={(event) => {
        input.current?.setCustomValidity('');
        if (!newTab && !event.currentTarget.contains(event.relatedTarget)) setDraft(null);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit) return;
        const destination = target ?? browserAddressTarget(value, preferences.searchEngine);
        if (!destination) {
          input.current?.setCustomValidity(interfaceCopy('请输入有效的 HTTP 或 HTTPS 网址。'));
          input.current?.reportValidity();
          return;
        }
        onNavigate(destination.url);
        if (!newTab) {
          setDraft(null);
          input.current?.blur();
        }
      }}
    >
      {address && (
        <span className="workspace-browser-site" aria-hidden="true" dir="ltr">
          {preferences.fullAddress ? address : displayAddress(address)}
        </span>
      )}
      <TextInput
        ref={input}
        aria-label={interfaceCopy('浏览器地址')}
        aria-keyshortcuts="Meta+L Control+L"
        placeholder={interfaceCopy('搜索 {{engine}} 或输入网址', {
          engine:
            preferences.searchEngine === 'Baidu' ? interfaceCopy('百度') : preferences.searchEngine
        })}
        value={value}
        dir="ltr"
        autoComplete="off"
        autoCapitalize="none"
        inputMode="search"
        spellCheck={false}
        autoFocus={newTab}
        disabled={disabled}
        readOnly={readOnly}
        onFocus={(event) => {
          setDraft(value);
          event.currentTarget.select();
        }}
        onChange={(event) => {
          input.current?.setCustomValidity('');
          setDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (
            event.key === 'Escape' &&
            !event.altKey &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            setDraft(null);
            const panel = event.currentTarget.closest<HTMLElement>(
              '[role="tabpanel"], [role="region"][tabindex="-1"]'
            );
            event.currentTarget.blur();
            panel?.focus({ preventScroll: true });
          }
        }}
      />
      {draft !== null && !readOnly && value.trim() && value !== address ? (
        <Button
          htmlType="submit"
          variant="text"
          aria-label={submitLabel}
          title={submitLabel}
          disabled={!canSubmit}
          icon={target?.kind === 'search' ? <Search size={16} /> : <ArrowRight size={16} />}
        />
      ) : null}
    </form>
  );
}

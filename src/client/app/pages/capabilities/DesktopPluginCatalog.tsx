import { useEffect, useRef } from 'react';
import {
  Button,
  FeatureAction,
  GlobalTagList,
  OverflowTagButton,
  Popover
} from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import collaboration from './artwork/collaboration.png';
import connection from './artwork/connection.svg';
import searchIcon from './artwork/search.svg';
import manageIcon from './artwork/manage.svg';
import './DesktopPluginCatalog.css';

export function PluginSearch({
  label,
  value,
  onChange
}: {
  label: string;
  value: string;
  onChange(value: string): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'k' ||
        (event.target instanceof Element &&
          event.target.closest('[role="dialog"], [role="menu"]')) ||
        !input.current?.getClientRects().length
      )
        return;
      event.preventDefault();
      input.current.select();
    };
    document.addEventListener('keydown', focus, true);
    return () => document.removeEventListener('keydown', focus, true);
  }, []);
  return (
    <div className="application-search plugin-search">
      <img src={searchIcon} alt="" />
      <UnifiedSearchInput
        presentation="catalog"
        reserveTrailingHint={!value}
        inputRef={input}
        showLeadingIcon={false}
        aria-label={label}
        aria-keyshortcuts="Meta+K Control+K"
        placeholder={label}
        value={value}
        onChange={onChange}
      />
      {!value && <kbd aria-hidden>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>}
    </div>
  );
}

export function CollaborationBanner({ active, onToggle }: { active: boolean; onToggle(): void }) {
  return (
    <FeatureAction
      image={collaboration}
      eyebrow={copy('协作插件')}
      title={copy('连接你的协作工具')}
      description={copy('在工作空间里使用白板、日历和团队消息。')}
      pressed={active}
      onClick={onToggle}
    />
  );
}

export function PluginViewToggle({ rows, onToggle }: { rows: boolean; onToggle(): void }) {
  return (
    <Button
      type="text"
      presentation="catalog-view"
      className="plugin-view-toggle"
      aria-pressed={rows}
      onClick={onToggle}
    >
      <img alt="" src={manageIcon} />
      {copy(rows ? '返回' : '管理')}
    </Button>
  );
}

export function PluginImportFooter({ onImport, busy }: { onImport(): void; busy: boolean }) {
  return (
    <div className="plugin-import-footer">
      <img alt="" src={connection} />
      <div>
        <strong>{copy('从文件导入插件')}</strong>
        <span>{copy('选择插件目录')}</span>
      </div>
      <Button type="text" presentation="catalog-import" disabled={busy} onClick={onImport}>
        {copy('导入插件')}
      </Button>
    </div>
  );
}

export function PluginTags({ keywords }: { keywords: string[] }) {
  return (
    <>
      <GlobalTagList labels={keywords.slice(0, 3)} size="small" />
      {keywords.length > 3 && (
        <Popover
          trigger={['hover', 'focus']}
          content={<GlobalTagList labels={keywords.slice(3)} size="small" />}
        >
          <OverflowTagButton count={keywords.length - 3} label={copy('其余标签')} />
        </Popover>
      )}
    </>
  );
}

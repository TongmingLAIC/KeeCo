import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Popover, UnifiedSearchInput } from '@keeco/components/basic';
import { ManagementShellButton as Button } from '@keeco/components/advanced/ManagementShellButton';
import { Search } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { adminNavigationGroups, type AdminNavigationItemDefinition } from '../navigation';
import { rebaseAdminHref } from '@keeco/shared/menu/consoleRoutes';

const platformPages = ['tenants', 'model-specs', 'instances', 'usage', 'login-hosts', 'branding'];
const enterprisePages = ['models', 'agent-center', 'workflows', 'users', 'usage', 'audit'];

export function EnterprisePageSearch({
  items,
  labels,
  shortcut
}: {
  items: AdminNavigationItemDefinition[];
  labels: Map<string, string>;
  shortcut: string;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const term = query.trim().toLowerCase();
  const groups = new Map(
    adminNavigationGroups.map((group) => [
      group.key,
      t(group.i18nKey, { defaultValue: group.label })
    ])
  );
  const frequentPages = items[0]?.view === 'center' ? platformPages : enterprisePages;
  const words = items[0]?.view === 'tenant' ? term.split(/\s+/) : [term];
  const results = term
    ? items.filter((item) => {
        const fields = [
          labels.get(item.key),
          item.fallbackLabel,
          groups.get(item.group),
          item.to.split('?')[0],
          ...(item.searchAliases ?? [])
        ];
        return words.every((word) => fields.some((value) => value?.toLowerCase().includes(word)));
      })
    : frequentPages.flatMap((key) => items.filter((item) => item.key === key));
  const pages = !term && !results.length ? items : results;
  const selected = pages[index];
  const href = (to: string) => rebaseAdminHref(to, location.pathname);

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) {
      setQuery('');
      setIndex(0);
    }
  }

  useEffect(() => {
    changeOpen(false);
  }, [location]);
  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setOpen(true);
      input.current?.select();
    };
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, []);
  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    document.getElementById(id + '-' + index)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, index, id, term]);

  return (
    <Popover
      placement="bottomRight"
      trigger="click"
      arrow={false}
      destroyOnHidden
      open={open}
      onOpenChange={changeOpen}
      afterOpenChange={(shown) => {
        if (shown) input.current?.focus();
      }}
      content={
        <div className="enterprise-quick-access">
          <UnifiedSearchInput
            inputRef={input}
            value={query}
            onChange={(value) => {
              setQuery(value);
              setIndex(0);
            }}
            role="combobox"
            aria-label={interfaceCopy('搜索管理页面')}
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={id}
            aria-activedescendant={selected ? id + '-' + index : undefined}
            placeholder={interfaceCopy('输入页面名称')}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape' || event.key === 'Tab') {
                if (event.key === 'Escape') event.preventDefault();
                event.stopPropagation();
                changeOpen(false);
                trigger.current?.focus();
              } else if (pages.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
                event.preventDefault();
                setIndex(
                  (index + (event.key === 'ArrowDown' ? 1 : -1) + pages.length) % pages.length
                );
              }
            }}
            onPressEnter={() => {
              if (!selected) return;
              changeOpen(false);
              trigger.current?.focus();
              navigate(href(selected.to));
            }}
          />
          <span className="enterprise-search-label">
            {interfaceCopy(term ? '搜索结果' : '常用页面')}
          </span>
          <div role="listbox" aria-label={interfaceCopy('管理页面')} id={id}>
            {pages.map(({ icon: Icon, ...item }, position) => (
              <Link
                key={item.key}
                id={id + '-' + position}
                role="option"
                aria-selected={position === index}
                tabIndex={-1}
                to={href(item.to)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  changeOpen(false);
                  trigger.current?.focus();
                }}
              >
                <Icon size={17} />
                <span>{labels.get(item.key)}</span>
                <small>{groups.get(item.group)}</small>
              </Link>
            ))}
          </div>
          {!pages.length && <p role="status">{interfaceCopy('没有匹配的管理页面')}</p>}
        </div>
      }
    >
      <Button
        ref={trigger}
        type="text"
        className="enterprise-search-trigger"
        aria-label={interfaceCopy('查找页面')}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={interfaceCopy('查找页面') + ' · ' + shortcut}
        icon={<Search size={17} aria-hidden />}
      >
        <span>{interfaceCopy('查找页面')}</span>
        <kbd aria-hidden>{shortcut}</kbd>
      </Button>
    </Popover>
  );
}

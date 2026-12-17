import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { BrowserToolbar } from '@keeco/components/advanced/BrowserToolbar';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { browserSearchUrl } from '@keeco/shared/browserAddress';
import { useBrowserPreferences } from '@keeco/shared/browserPreferences';
import { googleWordmarkUrl } from '@keeco/shared/assets/logos';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interactionsApi, type InteractionResourceSummary } from '@keeco/shared/api/interactions';
import { notifyBrowserPagesChanged } from './BrowserActivityIndicator';
import './InteractionView.css';

export function BrowserTabStart({
  onOpen,
  sessionId
}: {
  sessionId?: string | undefined;
  onOpen: (resource: InteractionResourceSummary) => boolean;
}) {
  const { preferences } = useBrowserPreferences();
  const engine =
    preferences.searchEngine === 'Baidu' ? interfaceCopy('百度') : preferences.searchEngine;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const mounted = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const navigate = async (url: string) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const resource = await interactionsApi.launch({
        kind: 'browser',
        url,
        ...(sessionId ? { sessionId } : {})
      });
      notifyBrowserPagesChanged();
      const address = resource.url ?? url;
      if (
        !mounted.current ||
        !onOpen({ ...resource, title: resource.title ?? address, url: address })
      )
        await interactionsApi.stop(resource.resourceId, 'browser-tab-closed-during-launch');
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : interfaceCopy('网页打开失败'));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <section className="ix-browser-launcher" aria-label={interfaceCopy('浏览器窗口')}>
      <BrowserToolbar
        onNavigate={(url) => void navigate(url)}
        loading={busy}
        disabled={busy}
        newTab
      />
      <div className="ix-browser-home">
        <div className="ix-browser-home-content">
          {preferences.newTabPage === 'search' && (
            <>
              {preferences.searchEngine === 'Google' ? (
                <img
                  className="ix-browser-google-logo"
                  src={googleWordmarkUrl}
                  alt="Google"
                  width={272}
                  height={92}
                />
              ) : (
                <h1 className="ix-browser-search-engine">{engine}</h1>
              )}
              <form
                className="ix-browser-google-search"
                role="search"
                aria-label={interfaceCopy('{{engine}} 搜索', { engine })}
                onSubmit={(event) => {
                  event.preventDefault();
                  if (query.trim() && !busy)
                    void navigate(browserSearchUrl(query, preferences.searchEngine));
                }}
              >
                <UnifiedSearchInput
                  presentation="prominent"
                  role="searchbox"
                  variant="outlined"
                  value={query}
                  onChange={setQuery}
                  allowClear={false}
                  autoComplete="off"
                  inputMode="search"
                  enterKeyHint="search"
                  disabled={busy}
                  placeholder={interfaceCopy('在 {{engine}} 上搜索', { engine })}
                  aria-label={interfaceCopy('{{engine}} 搜索', { engine })}
                  searchLabel={interfaceCopy('使用 {{engine}} 搜索', { engine })}
                  showSearchButton={!!query.trim()}
                  onSearch={(text) => {
                    if (text.trim())
                      void navigate(browserSearchUrl(text, preferences.searchEngine));
                  }}
                  onPressEnter={(event) => event.preventDefault()}
                />
              </form>
            </>
          )}
          {error && (
            <StatusNotice as="p" tone="error" className="sess-ix-error" role="alert">
              {error}
            </StatusNotice>
          )}
        </div>
      </div>
    </section>
  );
}

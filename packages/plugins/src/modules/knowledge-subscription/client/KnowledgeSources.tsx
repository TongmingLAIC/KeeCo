import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { scheduling } from './scheduling';
import { Circle } from 'lucide-react';
import { BriefGlyph as Glyph } from './BriefGlyph';
import checked from './video/checked.svg';
import { Button, Checkbox, Disclosure, Drawer, Input, StatusNotice } from '@keeco/components/basic';
import type { SubscriptionPlan, SubscriptionPlanDirectory } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useKnowledgeSource } from './KnowledgeSourceDialog';
import './KnowledgeSources.css';

type Props = {
  plan: Pick<SubscriptionPlan, 'name' | 'sources'>;
  directory: SubscriptionPlanDirectory;
  saveSources(values: string[]): Promise<boolean>;
  saving: boolean;
  error: string;
  close(): void;
  manage?(): void;
};

export function KnowledgeSources({
  plan,
  directory,
  saveSources,
  saving,
  error,
  close,
  manage
}: Props) {
  const id = useId();
  const [selected, setSelected] = useState(plan.sources);
  const client = useQueryClient();
  const source = useKnowledgeSource(async (name) => {
    setSelected([...selected, name]);
    await Promise.all(
      [
        '/api/v1/knowledge-subscription/plans',
        ...(scheduling ? [scheduling.resourceChoicesKey] : []),
        '/api/v1/knowledge-subscription/host-settings'
      ].map((key) => client.invalidateQueries({ queryKey: [key] }))
    );
  });
  const { preview, listing, selectedHosts, suggestedHosts } = source;
  const busy = saving || source.busy;
  const available = directory.customSources ?? [];
  const existing =
    preview &&
    available.find(
      (item) => item.listing === preview.listing && directory.sources.includes(item.name)
    );
  const full = selected.length >= 12;
  const rows = [...new Set([...plan.sources, ...directory.sources, ...selected])];
  const reset = () => {
    source.setPreview(undefined);
    source.setSelectedHosts([]);
    source.setError('');
    source.setName('');
  };
  return (
    <Drawer
      open
      title={copy('管理来源')}
      rootClassName="knowledge-overlay knowledge-sources"
      overlaySize="standard"
      closable={{ placement: 'end', closeIcon: <Glyph name="close" /> }}
      classNames={{
        mask: 'ks-mask',
        header: 'ks-heading',
        body: 'ks-content',
        title: 'ks-title',
        footer: 'ks-footer'
      }}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <div className="ks-controls">
          <Button presentation="secondary-surface" disabled={busy} onClick={close}>
            {copy('取消')}
          </Button>
          <Button
            presentation="catalog-primary"
            type="primary"
            loading={saving}
            disabled={
              source.busy ||
              !selected.length ||
              selected.some((name) => !directory.sources.includes(name))
            }
            onClick={async () => {
              if (await saveSources(selected)) close();
            }}
          >
            {copy('完成')}
          </Button>
        </div>
      }
    >
      <p className="ks-meta">
        {plan.name}
        <span>/</span>
        {copy('已选择 {{v0}} 个来源，最多可选 12 个', { v0: selected.length })}
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !preview && listing.trim()) void source.submit();
        }}
      >
        <label htmlFor={id}>{copy('添加公开网址')}</label>
        <div className="ks-url">
          <Input
            id={id}
            type="url"
            maxLength={2048}
            disabled={busy}
            placeholder={copy('栏目、RSS 或 Atom 网址')}
            prefix={<Glyph name="address" />}
            value={listing}
            onChange={(event) => {
              reset();
              source.setListing(event.target.value);
            }}
          />
          <Button
            presentation="secondary-surface"
            htmlType={preview ? 'button' : 'submit'}
            disabled={busy || !listing.trim()}
            loading={!preview && source.busy}
            onClick={preview ? reset : undefined}
          >
            {copy(preview ? '收起预览' : '预览')}
          </Button>
        </div>
      </form>
      {preview && (
        <section className="ks-preview" aria-live="polite">
          <div>
            <Glyph name="done" />
            <strong>{existing?.name || new URL(preview.listing).hostname}</strong>
            <small>{copy('公开栏目')}</small>
          </div>
          <ul className="ks-articles" aria-label={copy('可采集的文章')}>
            {preview.articles.map((article) => (
              <li key={article.url}>
                <a href={article.url} target="_blank" rel="noreferrer">
                  <span>{article.title}</span>
                  <Glyph name="open" />
                </a>
              </li>
            ))}
          </ul>
          {existing && (
            <div>
              {selected.includes(existing.name) ? (
                <span>{copy('已加入方案')}</span>
              ) : (
                <Button
                  type="primary"
                  disabled={busy || full}
                  onClick={() => setSelected([...selected, existing.name])}
                >
                  {copy('加入方案')}
                </Button>
              )}
            </div>
          )}
          {!existing && (
            <>
              <Input
                aria-label={copy('来源名称')}
                placeholder={copy('来源名称')}
                maxLength={100}
                value={source.name}
                disabled={busy}
                onChange={(e) => source.setName(e.target.value)}
              />
              {suggestedHosts.length > 0 && (
                <Disclosure>
                  <Disclosure.Summary className="knowledge-source-disclosure-summary">
                    {copy('文章配图域名')}
                  </Disclosure.Summary>
                  <p>
                    {copy('添加来源后，勾选的域名会立即加入配图 CDN 列表，供所有订阅方案使用。')}
                  </p>
                  {suggestedHosts.map((host) => (
                    <Checkbox
                      key={host}
                      disabled={busy}
                      checked={selectedHosts.includes(host)}
                      onChange={(e) =>
                        source.setSelectedHosts(
                          e.target.checked
                            ? [...selectedHosts, host]
                            : selectedHosts.filter((value) => value !== host)
                        )
                      }
                    >
                      {host}
                    </Checkbox>
                  ))}
                </Disclosure>
              )}
              <div>
                <small>{copy('来源将保存到列表，点击完成后更新方案。')}</small>
                <Button
                  type="primary"
                  disabled={saving || full || !source.name.trim()}
                  loading={source.busy}
                  onClick={() => void source.submit()}
                >
                  {copy('添加来源')}
                </Button>
              </div>
            </>
          )}
        </section>
      )}
      {source.error && <StatusNotice tone="error">{source.error}</StatusNotice>}
      <div className="ks-count">
        <strong>{copy('当前方案')}</strong>
        <span>{copy('{{v0}} 个来源', { v0: selected.length })}</span>
      </div>
      <div className="ks-rows">
        {rows.map((name, index) => {
          const active = selected.includes(name);
          const enabled = directory.sources.includes(name);
          const url = available.find((item) => item.name === name)?.listing;
          const hostname = url
            ? new URL(url).hostname
            : directory.builtinSources?.find((item) => item.name === name)?.hostname;
          const icon =
            (['web-source', 'ai-source', 'layers-source'] as const)[index] ?? 'globe-source';
          return (
            <Button
              presentation="knowledge-source-row"
              type="text"
              className="ks-row"
              key={name}
              aria-pressed={active}
              disabled={busy || (!active && (full || !enabled))}
              onClick={() =>
                setSelected(
                  active ? selected.filter((value) => value !== name) : [...selected, name]
                )
              }
            >
              <span className="ks-icon">
                <Glyph name={icon} />
              </span>
              <span className="ks-name">
                {name}
                <small>{!enabled ? copy('不可用') : (hostname ?? copy('内置来源'))}</small>
              </span>
              {active ? <img src={checked} alt="" /> : <Circle size={18} />}
            </Button>
          );
        })}
      </div>
      {error && <StatusNotice tone="error">{error}</StatusNotice>}
      {manage && (
        <div className="ks-config">
          <Button type="link" disabled={busy} onClick={manage}>
            {copy('配置来源')}
          </Button>
        </div>
      )}
      <aside className="ks-note">
        <Glyph name="trusted" />
        {copy('只读取你授权的公开来源。新增网址需先预览，简报会逐条保留原文。')}
      </aside>
    </Drawer>
  );
}

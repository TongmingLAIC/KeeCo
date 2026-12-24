import { useLayoutEffect, useRef, useState, type Ref, type ReactNode } from 'react';
import { Button, IconButton } from '@keeco/components/basic';
import { pluginReferencesSchema, type PluginReference } from '@keeco/contracts';
import { ArrowLeft, ChevronLeft, FileText, Settings2 } from 'lucide-react';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MobileActionBar } from '../../mobile/MobileActionBar';
import { MobileChromeScope, useMobilePageChrome } from '../../mobile/MobileShell';
import { useMarketDetailBack } from './MarketDetailBack';
import { pluginSummary } from './pluginSummary';
import './PluginDetailLayout.css';

import type { PluginDetailSection } from '@keeco/shared/pluginUI/catalogDetail';
export type { PluginDetailSection } from '@keeco/shared/pluginUI/catalogDetail';

export function PluginDetailSectionHeading({
  title,
  actions
}: {
  title: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="plugin-section-toolbar">
      {title && <h2>{title}</h2>}
      {actions && <div className="plugin-detail-action-group">{actions}</div>}
    </header>
  );
}

export function PluginDetailSectionView({ section }: { section: PluginDetailSection }) {
  return (
    <section
      className="plugin-detail-section"
      data-kind={section.key}
      aria-label={typeof section.label === 'string' ? section.label : undefined}
    >
      {section.collapsible && section.label && !section.action ? (
        <Disclosure className="plugin-detail-disclosure">
          <Disclosure.Summary>
            <h2>
              <FileText size={18} aria-hidden />
              {section.label}
            </h2>
          </Disclosure.Summary>
          <div className="plugin-detail-disclosure-body">{section.children}</div>
        </Disclosure>
      ) : (
        <>
          {(section.action || (section.key !== 'overview' && section.label)) && (
            <PluginDetailSectionHeading title={section.label} actions={section.action} />
          )}
          {section.children}
        </>
      )}
    </section>
  );
}

/** Shared identity and action positions for capability details and settings. */
export function CapabilityRecordHeader({
  name,
  icon,
  titleTags,
  publisher,
  description,
  status,
  actions,
  back,
  headingRef,
  compact = false
}: {
  name: string;
  icon: ReactNode;
  titleTags?: ReactNode;
  publisher?: ReactNode;
  description?: string | undefined;
  status?: ReactNode;
  actions?: ReactNode;
  back?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
  compact?: boolean;
}) {
  const Heading = compact ? 'h2' : 'h1';
  return (
    <header className="plugin-detail-header" data-compact={compact || undefined}>
      {back}
      <div className="plugin-detail-icon" aria-hidden>
        {icon}
      </div>
      <div className="plugin-detail-identity">
        {(name || titleTags) && (
          <div className="plugin-detail-title">
            {name && (
              <Heading ref={headingRef} tabIndex={-1}>
                {name}
              </Heading>
            )}
            {titleTags}
          </div>
        )}
        {(publisher || description || status) && (
          <div className="plugin-detail-summary">
            {publisher && <span className="plugin-publisher">{publisher}</span>}
            {description && <p className="plugin-detail-description">{description}</p>}
            {status && <div className="plugin-detail-status">{status}</div>}
          </div>
        )}
      </div>
      {actions && <div className="plugin-detail-actions plugin-detail-action-group">{actions}</div>}
    </header>
  );
}

type PluginDetailLayoutProps = {
  aboutDescription?: string;
  name: string;
  titleTags?: ReactNode;
  publisher?: ReactNode;
  description?: string;
  icon: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  actions?: ReactNode;
  /** The object's single primary action: last in the header, or the mobile bottom action area. */
  primaryAction?: ReactNode;
  /** A compact "more" control: last in the header, or the mobile top bar. */
  more?: ReactNode;
  metadataLead?: ReactNode;
  factsHeading?: string;
  factsAction?: ReactNode;
  factsRef?: Ref<HTMLElement>;
  facts?: { label: string; value: ReactNode }[];
  references?: PluginReference[] | undefined;
  sections?: PluginDetailSection[];
  management?: ReactNode;
  showcase?: ReactNode;
  status?: ReactNode;
  resourceKind?: 'plugin' | 'skill' | 'agent' | 'mcp' | 'model';
  catalogOverview?: boolean;
  backInlineLabel?: string;
  children?: ReactNode;
};

/**
 * A continuous product document with a separate, retained management view.
 * In the mobile shell its way back and "more" join the top bar and its primary
 * action the bottom action area.
 */
export function PluginDetailLayout(props: PluginDetailLayoutProps) {
  return (
    <MobileChromeScope>
      <PluginDetailDocument {...props} />
    </MobileChromeScope>
  );
}

function PluginDetailDocument({
  aboutDescription,
  name,
  titleTags,
  publisher,
  description,
  icon,
  onBack,
  backLabel,
  actions,
  primaryAction,
  more,
  facts = [],
  references,
  metadataLead,
  factsHeading,
  factsAction,
  factsRef,
  sections = [],
  management,
  showcase,
  status,
  resourceKind = 'plugin',
  catalogOverview,
  backInlineLabel,
  children
}: PluginDetailLayoutProps) {
  const language = useInterfaceLanguage();
  const labels = {
    plugin: ['插件详情', '插件详情正文'],
    skill: ['技能详情', '技能详情正文'],
    mcp: ['MCP 服务', 'MCP 服务详情'],
    model: ['模型服务详情', '模型服务详情正文'],
    agent: ['智能体详情', '智能体详情正文']
  } as const;
  const [detailTitle, bodyTitle] = labels[resourceKind];
  const lead =
    resourceKind === 'plugin' && description ? pluginSummary(description, language) : undefined;
  const remainder = lead && description?.trimStart().slice(lead.length).trim();
  const about = aboutDescription ?? (catalogOverview && remainder ? description : remainder);
  const links = references && pluginReferencesSchema.safeParse(references).data;
  const [managing, setManaging] = useState(false);
  const [visited, setVisited] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const mobileTitle = useRef<HTMLSpanElement>(null);
  const changed = useRef(false);
  const positions = useRef({ detail: 0, management: 0 });
  function scroller() {
    let parent = root.current?.parentElement;
    while (parent) {
      if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
      parent = parent.parentElement;
    }
    return document.scrollingElement;
  }
  function switchView(next: boolean) {
    const element = scroller();
    positions.current[managing ? 'management' : 'detail'] = element?.scrollTop ?? 0;
    changed.current = true;
    if (next) setVisited(true);
    setManaging(next);
  }
  useLayoutEffect(() => {
    if (backInlineLabel === undefined) return;
    const scroller = root.current?.closest('.capabilities-content');
    if (scroller) scroller.scrollTop = 0;
    (mobileTitle.current ?? title.current)?.focus({ preventScroll: true });
  }, [name, backInlineLabel]);
  useLayoutEffect(() => {
    if (!changed.current) return;
    changed.current = false;
    const element = scroller();
    if (element) element.scrollTop = positions.current[managing ? 'management' : 'detail'];
    (mobileTitle.current ?? title.current)?.focus({ preventScroll: true });
  }, [managing]);
  const catalogBack = useMarketDetailBack(onBack, backLabel);
  const { hoisted, chrome } = useMobilePageChrome({
    title: (
      <span tabIndex={-1} ref={mobileTitle}>
        {managing ? interfaceCopy('管理') : name}
      </span>
    ),
    back: managing
      ? { onBack: () => switchView(false), label: interfaceCopy(detailTitle) }
      : onBack
        ? catalogBack
        : undefined,
    actions: more
  });
  const back = hoisted ? null : managing ? (
    <IconButton
      label={interfaceCopy(detailTitle)}
      icon={<ChevronLeft size={20} aria-hidden />}
      onClick={() => switchView(false)}
    />
  ) : onBack ? (
    <IconButton
      label={catalogBack.label}
      icon={
        catalogOverview ? (
          <ArrowLeft size={24} aria-hidden />
        ) : (
          <ChevronLeft size={20} aria-hidden />
        )
      }
      onClick={catalogBack.onBack}
    />
  ) : null;
  const docked = hoisted && primaryAction;
  const trailing = (
    <>
      {actions}
      {!docked && primaryAction}
      {!hoisted && more}
    </>
  );
  const hasTrailing = Boolean(actions || (!docked && primaryAction) || (!hoisted && more));
  return (
    <div className="plugin-detail-document" ref={root}>
      {chrome}
      {docked && <MobileActionBar primary={primaryAction} />}
      <CapabilityRecordHeader
        back={back ? <div className="plugin-detail-return">{back}</div> : undefined}
        name={hoisted && !managing ? '' : name}
        icon={icon}
        titleTags={titleTags}
        publisher={publisher}
        description={lead || description}
        status={status}
        headingRef={title}
        actions={
          management || hasTrailing ? (
            <>
              {management && !managing && (
                <Button
                  variant="outlined"
                  icon={<Settings2 size={16} />}
                  onClick={() => switchView(true)}
                >
                  {interfaceCopy('管理')}
                </Button>
              )}
              {trailing}
            </>
          ) : undefined
        }
      />

      <MobileChromeScope>{children}</MobileChromeScope>
      <div
        hidden={managing}
        className="plugin-detail-reading"
        aria-label={interfaceCopy(bodyTitle)}
      >
        <MobileChromeScope>
          {showcase}
          {sections.map((section) => (
            <PluginDetailSectionView key={section.key} section={section} />
          ))}
        </MobileChromeScope>
        {(metadataLead || factsAction || about || facts.length > 0 || !!links?.length) && (
          <footer
            className="plugin-detail-metadata"
            ref={factsRef}
            tabIndex={factsRef ? -1 : undefined}
          >
            {metadataLead}
            {factsAction ? (
              <div className="plugin-facts-heading">
                <h2>{factsHeading ?? interfaceCopy('关于')}</h2>
                {factsAction}
              </div>
            ) : (
              (factsHeading || about || !!links?.length) && (
                <h2>{factsHeading ?? interfaceCopy('关于')}</h2>
              )
            )}
            {about && <p className="plugin-detail-about-description">{about}</p>}
            {(facts.length > 0 || !!links?.length) && (
              <dl className="plugin-detail-facts" aria-label={interfaceCopy('资源信息')}>
                {facts.map(({ label, value }) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value ?? interfaceCopy('未提供')}</dd>
                  </div>
                ))}
                {!!links?.length && (
                  <div>
                    <dt>{interfaceCopy('相关链接')}</dt>
                    <dd>
                      <ul className="plugin-detail-references">
                        {links.map(({ url, label }, index) => (
                          <li key={index}>
                            <a href={url} target="_blank" rel="noopener noreferrer">
                              {label ?? url}
                            </a>
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </footer>
        )}
      </div>
      {visited && (
        <div hidden={!managing} className="plugin-detail-management">
          <MobileChromeScope>{management}</MobileChromeScope>
        </div>
      )}
    </div>
  );
}

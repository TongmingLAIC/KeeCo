import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, SlidersHorizontal } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, ButtonDefaultType, SearchInput } from '../basic/Controls';
import { SearchAutocomplete } from '../basic/SearchAutocomplete';
import { UnifiedSearchInput } from '../basic/UnifiedSearchInput';
import { BottomSheet } from '../mobile/BottomSheet';
import { useMobileShellActionArea } from '../mobile/MobileShell';
import { useMobileForm } from '../mobile/useMobileForm';
import { MobileActionBar } from '../mobile/MobileActionBar';
import { useMobilePageChrome } from '../mobile/MobileShell';
import type { MobileBack } from '../mobile/MobileTopBar';
import './PageSkeletons.css';

type ActionSlot = { element: HTMLElement; rank: number };
type PageActionsHostValue = {
  target: HTMLElement | null;
  register: (slot: ActionSlot) => () => void;
};

const PageActionsHostContext = createContext<PageActionsHostValue | undefined>(undefined);

/**
 * Wraps page content in a shell that already names the page (breadcrumb and tab). Inside it a
 * page header without a way back shows no title row: its status and actions move to the page's
 * list toolbar, or else to its first panel header, or else stay at the top of the content.
 */
export function PageActionsHost({
  children,
  disabled = false
}: {
  children: ReactNode;
  disabled?: boolean;
}) {
  const [slots, setSlots] = useState<readonly ActionSlot[]>([]);
  const register = useCallback((slot: ActionSlot) => {
    setSlots((current) => [...current, slot]);
    return () => setSlots((current) => current.filter((entry) => entry !== slot));
  }, []);
  const target = useMemo(
    () =>
      [...slots].sort(
        (a, b) =>
          a.rank - b.rank ||
          (a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
      )[0]?.element ?? null,
    [slots]
  );
  const value = useMemo(() => ({ target, register }), [target, register]);
  return (
    <PageActionsHostContext.Provider value={disabled ? undefined : value}>
      <div className="keeco-page-actions-host">{children}</div>
    </PageActionsHostContext.Provider>
  );
}

/** Offers the page's actions a place while the element is shown in the host's page content. */
function useActionSlot(rank: number) {
  const host = useContext(PageActionsHostContext);
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [shown, setShown] = useState(true);
  useLayoutEffect(() => {
    const container = element?.parentElement;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setShown(container.getClientRects().length > 0));
    observer.observe(container);
    return () => observer.disconnect();
  }, [element]);
  useLayoutEffect(() => {
    if (!host || !element || !shown || !element.closest('.keeco-page-actions-host')) return;
    return host.register({ element, rank });
  }, [host, element, shown, rank]);
  return host ? setElement : undefined;
}

/** Where a custom list filter row places the page's actions: its trailing end. */
export function PageActionsSlot() {
  const ref = useActionSlot(0);
  return ref ? <div ref={ref} className="keeco-page-actions-slot" /> : null;
}

export function PageHeader({
  title,
  description,
  meta,
  leading,
  back,
  navigation,
  actions,
  primaryAction,
  children,
  className = '',
  mobileTitle = 'bar'
}: {
  title: ReactNode;
  /** One line on what this page manages; omitted on mobile where the title moves to the top bar. */
  description?: ReactNode;
  /** Status, counts or identifiers shown beside the title, such as an object's state tags. */
  meta?: ReactNode;
  /** A control that belongs to the title itself, such as the way back. It sits on the title's left. */
  leading?: ReactNode;
  /** The way back to the previous level: a leading button on desktop, the top bar's back on mobile. */
  back?: MobileBack | undefined;
  navigation?: ReactNode;
  actions?: ReactNode;
  /** The page's single primary action: last in the header, or the mobile bottom action area. */
  primaryAction?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** `content` keeps the title in the page, for object headers below a page title. */
  mobileTitle?: 'bar' | 'content';
}) {
  useInterfaceLanguage();
  // A custom leading control has no top bar equivalent, so its header stays in the page.
  const { hoisted, chrome } = useMobilePageChrome(
    { title, back },
    mobileTitle === 'bar' && (Boolean(back) || !leading)
  );
  const start =
    leading ??
    (back && (
      <Button
        htmlType="button"
        icon={<ArrowLeft size={17} aria-hidden />}
        aria-label={back.label ?? interfaceCopy('返回')}
        onClick={back.onBack}
      />
    ));
  const docked = hoisted && primaryAction && <MobileActionBar primary={primaryAction} />;
  const trailing =
    actions || (primaryAction && !docked) ? (
      <>
        {actions}
        {!docked && primaryAction}
      </>
    ) : undefined;
  const host = useContext(PageActionsHostContext);
  if (host && !hoisted && !start) {
    const toolbar = (meta || trailing) && (
      <div className="keeco-page-toolbar" data-inline={host.target ? undefined : true}>
        {meta && <div className="keeco-page-header-meta">{meta}</div>}
        {trailing && <div className="keeco-page-actions">{trailing}</div>}
      </div>
    );
    const placed = toolbar && host.target ? createPortal(toolbar, host.target) : toolbar;
    const heading = title ? <h1 className="keeco-visually-hidden">{title}</h1> : null;
    if (!navigation && !children)
      return (
        <>
          {chrome}
          {heading}
          {placed}
        </>
      );
    return (
      <header className={`keeco-page-header ${className}`} data-toolbar>
        {chrome}
        {heading}
        {placed}
        {navigation && <div className="keeco-page-header-main">{navigation}</div>}
        {children}
      </header>
    );
  }
  if (hoisted && !navigation && !trailing && !children)
    return (
      <>
        {chrome}
        {docked}
      </>
    );
  return (
    <header className={`keeco-page-header ${className}`} data-mobile-hoisted={hoisted || undefined}>
      {chrome}
      {docked}
      {(!hoisted || navigation || trailing) && (
        <div className="keeco-page-header-main">
          {hoisted ? null : (
            <div className="keeco-page-header-heading">
              {start}
              <div className="keeco-page-header-titles">
                {(title || meta) && (
                  <div className="keeco-page-header-title-row">
                    {title && <h1>{title}</h1>}
                    {meta && <div className="keeco-page-header-meta">{meta}</div>}
                  </div>
                )}
                {description && !host && (
                  <p className="keeco-page-header-description">{description}</p>
                )}
              </div>
            </div>
          )}
          {navigation}
          {trailing && <div className="keeco-page-actions">{trailing}</div>}
        </div>
      )}
      {children}
    </header>
  );
}

const searchControls = new Set<unknown>([UnifiedSearchInput, SearchInput, SearchAutocomplete]);

function controlsOf(node: ReactNode): ReactNode[] {
  return Children.toArray(node).flatMap((child) =>
    isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment
      ? controlsOf(child.props.children)
      : [child]
  );
}

/** A search field, or a plain element that wraps one. */
function isSearch(node: ReactNode): boolean {
  if (!isValidElement<{ children?: ReactNode; type?: unknown }>(node)) return false;
  if (searchControls.has(node.type) || node.props.type === 'search') return true;
  return typeof node.type === 'string' && controlsOf(node.props.children).some(isSearch);
}

/**
 * A wrapping layout, not an ARIA toolbar: controls retain normal Tab navigation.
 * Below the mobile breakpoint it keeps the search and one filter entry; with
 * more controls, that entry opens them in a bottom sheet.
 */
export function ListToolbar({
  children,
  actions,
  primaryAction,
  filters = true,
  divided = false,
  className = ''
}: {
  children: ReactNode;
  actions?: ReactNode;
  /** The list's primary action: last in the toolbar, or the mobile shell's bottom action area. */
  primaryAction?: ReactNode;
  /** `false` for a row of actions rather than filters: it never collapses into the filter entry. */
  filters?: boolean;
  divided?: boolean;
  className?: string;
}) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const actionArea = useMobileShellActionArea();
  const slot = useActionSlot(0);
  const [open, setOpen] = useState(false);
  const entry = useRef<HTMLSpanElement>(null);
  const controls = mobile && filters ? [...controlsOf(children), ...controlsOf(actions)] : [];
  const rest = controls.filter((control) => !isSearch(control));
  const docked = mobile && actionArea && primaryAction && (
    <MobileActionBar primary={primaryAction} />
  );
  const inlinePrimary = !docked && primaryAction;
  if (rest.length > 1) {
    const search = controls.filter(isSearch);
    const close = () => {
      setOpen(false);
      entry.current?.querySelector('button')?.focus({ preventScroll: true });
    };
    return (
      <div
        className={`keeco-list-toolbar ${className}`}
        data-divided={divided || undefined}
        data-mobile-form
      >
        {search.length > 0 && <div className="keeco-list-filters">{search}</div>}
        <span className="keeco-list-filter-entry" ref={entry}>
          <Button
            htmlType="button"
            variant="outlined"
            icon={<SlidersHorizontal size={17} aria-hidden />}
            aria-label={interfaceCopy('筛选')}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            {search.length === 0 && interfaceCopy('筛选')}
          </Button>
        </span>
        {inlinePrimary}
        {docked}
        <BottomSheet
          open={open}
          onClose={close}
          title={interfaceCopy('筛选')}
          destroyOnHidden={false}
        >
          <div className={`keeco-list-toolbar-sheet ${className}`}>{rest}</div>
        </BottomSheet>
      </div>
    );
  }
  return (
    <div className={`keeco-list-toolbar ${className}`} data-divided={divided || undefined}>
      <div className="keeco-list-filters">{children}</div>
      {(actions || inlinePrimary || slot) && (
        <div className="keeco-page-actions">
          {actions}
          {inlinePrimary}
          {slot && <div ref={slot} className="keeco-page-actions-slot" />}
        </div>
      )}
      {docked}
    </div>
  );
}

/** Independent row actions must not also open the record. */
export function ListRow({
  onOpen,
  actions,
  children,
  className = '',
  role = 'link',
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, 'onClick' | 'onKeyDown'> & {
  onOpen?: () => void;
  actions?: ReactNode;
}) {
  return (
    <div
      {...props}
      className={`keeco-list-row ${className}`}
      role={onOpen ? role : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || !onOpen) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      {children}
      {actions && (
        <div className="keeco-list-row-actions" onClick={(event) => event.stopPropagation()}>
          <ButtonDefaultType.Provider value="text">{actions}</ButtonDefaultType.Provider>
        </div>
      )}
    </div>
  );
}

/**
 * A white content panel on the management canvas. Panels group one task each
 * (a list, a chart, a form section); they are never nested inside each other.
 */
export function PagePanel({
  title,
  description,
  extra,
  children,
  flush = false,
  className = '',
  ...props
}: Omit<HTMLAttributes<HTMLElement>, 'title'> & {
  title?: ReactNode;
  description?: ReactNode;
  extra?: ReactNode;
  /** Let a table or list run to the panel edges; the header keeps its padding. */
  flush?: boolean;
}) {
  const id = useId();
  const slot = useActionSlot(1);
  return (
    <section
      {...props}
      className={`keeco-panel ${className}`}
      data-flush={flush || undefined}
      aria-labelledby={title ? id : props['aria-labelledby']}
    >
      {(title || extra) && (
        <header className="keeco-panel-header">
          <div className="keeco-panel-titles">
            {title && <h2 id={id}>{title}</h2>}
            {description && <p>{description}</p>}
          </div>
          {(extra || slot) && (
            <div className="keeco-panel-extra">
              {extra}
              {slot && <div ref={slot} className="keeco-page-actions-slot" />}
            </div>
          )}
        </header>
      )}
      <div className="keeco-panel-body">{children}</div>
    </section>
  );
}

/** Saving remains owned by the consumer: immediate controls or a batch FormActions footer. */
export function SettingsSection({
  title,
  children,
  className = ''
}: {
  title?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section
      className={`keeco-settings-section ${className}`}
      aria-labelledby={title ? id : undefined}
    >
      {title && <h2 id={id}>{title}</h2>}
      {children}
    </section>
  );
}

export function SettingsRow({
  label,
  htmlFor,
  description,
  children,
  className = ''
}: {
  label: ReactNode;
  htmlFor?: string;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`keeco-settings-row ${className}`}>
      <div className="keeco-settings-row-heading">
        <label htmlFor={htmlFor}>{label}</label>
        {description && <div className="keeco-settings-row-description">{description}</div>}
      </div>
      <div className="keeco-settings-row-control">{children}</div>
    </div>
  );
}

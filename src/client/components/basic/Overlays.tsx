import { CircleCheck, TriangleAlert } from 'lucide-react';
import { LoadFailureScope } from './LoadFailure';
import { ContentLoadingBoundary, ContentLoadingIsolation } from './ContentLoadingBoundary';
import { BorderlessButtons, ButtonDefaultType } from './Controls';
import { createContext, forwardRef, useContext, useEffect, useMemo, useState } from 'react';
import {
  App as AntApp,
  type AppProps,
  type ModalFuncProps as AntModalFuncProps,
  Drawer as AntDrawer,
  Modal as AntModal,
  type DrawerProps as AntDrawerProps,
  type ButtonProps,
  type ModalProps as AntModalProps
} from 'antd';
import { claimNativeBack, useNativeOverlayBackClaim } from '../../shared/hooks/useNativeBackIntent';
import { useMobileForm } from '../mobile/useMobileForm';
import { useSwipeDownToClose } from '../mobile/useSwipeDownToClose';
import { ServiceStatusNotice } from './ServiceStatusNotice';
import './Overlays.css';

export { DialogSurface } from './DialogSurface';

/** Business callers choose a content capacity, never a viewport calculation. */
export type OverlaySize =
  | 'compact'
  | 'picker'
  | 'prompt'
  | 'reading'
  | 'standard'
  | 'form'
  | 'wide'
  | 'full'
  | 'navigation'
  | 'screen'
  | 'square';
const widths: Record<OverlaySize, string> = {
  square: '52rem',
  screen: '100%',
  navigation: '20rem',
  compact: '30rem',
  picker: '23.25rem',
  prompt: '35rem',
  reading: 'var(--keeco-width-reading)',
  standard: '40rem',
  form: 'var(--keeco-width-form)',
  wide: '60rem',
  full: '80rem'
};
export function overlayWidth(size: OverlaySize = 'compact', kind: 'modal' | 'drawer' = 'modal') {
  if (size === 'screen') return '100%';
  if (size === 'square' && kind === 'modal')
    return 'min(52rem, calc(100dvh - 48px), calc(100% - var(--keeco-overlay-gutter, 2rem)))';
  const width =
    size === 'standard' || size === 'compact' || size === 'prompt'
      ? `var(--keeco-${kind}-${size}-width, ${widths[size]})`
      : widths[size];
  return kind === 'drawer'
    ? `var(--keeco-drawer-width, min(${width}, 100%))`
    : `min(${width}, calc(100% - var(--keeco-overlay-gutter, 2rem)))`;
}
export function overlayClass(kind: 'modal' | 'drawer', className?: string) {
  return [`keeco-overlay-${kind}`, className].filter(Boolean).join(' ');
}
export function overlayButtonProps(props?: ButtonProps, primary = false): ButtonProps {
  return {
    ...props,
    className: [
      'keeco-button',
      !primary && !props?.danger && 'keeco-decision-cancel',
      props?.className
    ]
      .filter(Boolean)
      .join(' '),
    autoInsertSpace: false,
    type: 'text',
    color: props?.danger ? 'danger' : (props?.color ?? (primary ? 'primary' : 'default')),
    variant: props?.variant ?? (primary ? 'solid' : 'text')
  };
}

/**
 * The event a hardware BACK press hands an overlay's cancel/close handler: a
 * REAL Escape KeyboardEvent when the platform provides the constructor, so
 * guards that read the event see the same shape the keyboard affordance
 * produces (never a bare undefined). antd's antd-6 Modal/Drawer handlers
 * accept DOM events of exactly this shape.
 */
function overlayBackPressEvent(): unknown {
  if (typeof KeyboardEvent === 'function') {
    return new KeyboardEvent('keydown', { key: 'Escape', bubbles: false });
  }
  return { key: 'Escape', type: 'keydown' };
}

/** The installed antd's cancel/close handler parameter, for one typed call. */
type OverlayCancelHandler = (event: never) => void;

/**
 * The shared Modal's hardware-BACK path mirrors what the close affordances
 * of the INSTALLED antd (6.x) actually do: every dismissal route (footer
 * cancel button, close icon, mask click) funnels through `onCancel`, gated
 * by `confirmLoading` (Modal.js handleCancel returns early while a
 * confirmation is in flight). The shared shell supplies Escape handling
 * for the installed Modal, which does not consume its keyboard prop. A Modal without
 * onCancel has no close affordance to drive: the press is consumed without
 * closing.
 */
function modalBackClosePath(
  onCancel: OverlayCancelHandler | undefined,
  confirmLoading: boolean | undefined,
  keyboard: boolean | undefined
): () => void {
  return () => {
    if (confirmLoading) return; // busy confirmation: consume, never close
    // A caller-declared `keyboard: false` is a refusal of keyboard-class
    // dismissal. The installed antd 6 accepts the prop even where its own
    // ESC implementation is absent — a hardware BACK must honor the caller's
    // declared refusal regardless: consume without closing.
    if (keyboard === false) return;
    onCancel?.(overlayBackPressEvent() as never);
  };
}

/**
 * The shared Drawer's hardware-BACK path mirrors rc-drawer's own Escape
 * handling (Drawer.js onEsc): `onClose(event)` runs ONLY when `keyboard` is
 * enabled; a keyboard:false drawer is nondismissible from the back key — the
 * press is consumed without closing, exactly as it ignores Escape.
 */
function drawerBackClosePath(
  onClose: OverlayCancelHandler | undefined,
  keyboard: boolean | undefined
): () => void {
  return () => {
    if (keyboard === false) return;
    onClose?.(overlayBackPressEvent() as never);
  };
}

export interface ModalProps extends Omit<AntModalProps, 'width' | 'style' | 'styles'> {
  overlaySize?: OverlaySize;
  confirmationTone?: 'warning' | 'danger' | 'success' | undefined;
  bodyLayout?: 'scroll' | 'canvas' | 'fixed' | 'long-form';
  /**
   * Below the mobile breakpoint a dialog is a bottom sheet, or a full page when
   * it is `form`, `wide` or `full` sized, holds more than six form fields or
   * holds a multi-line input.
   * Set this to decide the form explicitly.
   */
  mobileFullscreen?: boolean;
  mobileCentered?: boolean;
  headerHidden?: boolean;
}

const MOBILE_SHEET_FIELDS = 6;
const MULTILINE_INPUTS = 'textarea, .monaco-editor, .code-editor-plain';

// A dialog's focus and motion belong to one visible workspace entry. The
// owning workspace can keep its page state while starting a new dialog cycle.
export const OverlayLifecycleContext = createContext(0);

function ResponsiveModal({
  overlaySize = 'compact',
  confirmationTone,
  mobileFullscreen,
  mobileCentered,
  bodyLayout = 'scroll',
  headerHidden = false,
  className,
  okType,
  okButtonProps,
  cancelButtonProps,
  confirmLoading,
  destroyOnClose,
  destroyOnHidden,
  open,
  keyboard,
  onCancel,
  modalRender,
  ...props
}: ModalProps) {
  // A shared Modal claims hardware BACK while it is the topmost OPEN overlay
  // (native carrier only; web/desktop never dispatches, so nothing changes).
  // The press drives the SAME onCancel its cancel affordances use — or is
  // consumed without closing while confirmLoading/nondismissible.
  useNativeOverlayBackClaim(open === true, modalBackClosePath(onCancel, confirmLoading, keyboard));
  const lifecycle = useContext(OverlayLifecycleContext);
  const borderless = useContext(BorderlessButtons);
  const mobile = useMobileForm();
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [crowded, setCrowded] = useState(false);
  useEffect(() => {
    if (!open) {
      setCrowded(false);
      return;
    }
    if (!mobile || crowded || !surface) return;
    const measure = () => {
      if (
        surface.querySelectorAll('.ant-form-item').length > MOBILE_SHEET_FIELDS ||
        surface.querySelector(MULTILINE_INPUTS)
      )
        setCrowded(true);
    };
    measure();
    // Fields may arrive after the dialog opens.
    const observer = new MutationObserver(measure);
    observer.observe(surface, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [open, mobile, crowded, surface]);
  const fullPage =
    mobileFullscreen ??
    (overlaySize === 'form' ||
      (mobile && (overlaySize === 'wide' || overlaySize === 'full' || crowded)));
  const mobileDialog = mobile && !fullPage && overlaySize !== 'screen' && overlaySize !== 'square';
  const sheet = mobileDialog && !mobileCentered;
  const floating = mobileDialog && mobileCentered;
  useEffect(() => {
    if (!open || !floating) return;
    const body = surface?.querySelector('.ant-modal-body');
    if (!body) return;
    // The visual viewport can shrink after the browser has already scrolled to the input.
    const observer = new ResizeObserver(() => {
      body.querySelector('input:focus')?.scrollIntoView({ block: 'nearest' });
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [open, floating, surface]);
  // Swiping down is the sheet's equivalent of its mask and close button.
  const swipe = useSwipeDownToClose(
    sheet &&
      props.closable !== false &&
      props.maskClosable !== false &&
      (typeof props.mask !== 'object' || props.mask.closable !== false)
      ? modalBackClosePath(onCancel, confirmLoading, keyboard)
      : undefined,
    '.ant-modal-container',
    '.ant-modal-body'
  );
  return (
    <AntModal
      {...props}
      title={
        confirmationTone ? (
          <>
            <span className="keeco-confirm-symbol" data-tone={confirmationTone} aria-hidden>
              {confirmationTone === 'success' ? (
                <CircleCheck size={20} />
              ) : (
                <TriangleAlert size={20} />
              )}
            </span>
            {props.title}
          </>
        ) : (
          props.title
        )
      }
      key={lifecycle}
      open={open}
      keyboard={keyboard}
      confirmLoading={confirmLoading}
      onCancel={onCancel}
      modalRender={(node) => (
        <div
          ref={setSurface}
          style={{ display: 'contents' }}
          {...(sheet ? swipe : {})}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            // A nested overlay consumes its own key; it must never dismiss a parent too.
            event.stopPropagation();
            event.preventDefault();
            if (keyboard !== false && !confirmLoading) onCancel?.(event);
          }}
        >
          {sheet && <span className="keeco-overlay-sheet-grabber" aria-hidden />}
          <ButtonDefaultType.Provider value="default">
            {modalRender ? modalRender(node) : node}
          </ButtonDefaultType.Provider>
        </div>
      )}
      children={
        props.children && (
          <ContentLoadingIsolation>
            <ContentLoadingBoundary layout="section">
              <LoadFailureScope placement="overlay">{props.children}</LoadFailureScope>
            </ContentLoadingBoundary>
          </ContentLoadingIsolation>
        )
      }
      centered
      destroyOnHidden={destroyOnHidden ?? destroyOnClose}
      width={sheet ? '100%' : overlayWidth(overlaySize)}
      okButtonProps={overlayButtonProps(
        { ...okButtonProps, danger: okButtonProps?.danger ?? okType === 'danger' },
        true
      )}
      cancelButtonProps={overlayButtonProps(
        confirmationTone && !borderless
          ? { variant: 'outlined', ...cancelButtonProps }
          : cancelButtonProps
      )}
      className={overlayClass(
        'modal',
        [
          className,
          borderless && 'keeco-overlay-borderless-buttons',
          fullPage && 'keeco-overlay-form',
          floating && 'keeco-overlay-floating',
          sheet && 'keeco-overlay-sheet',
          overlaySize === 'picker' && 'keeco-overlay-picker',
          (overlaySize === 'prompt' || confirmationTone) && 'keeco-overlay-prompt',
          overlaySize === 'screen' && 'keeco-overlay-screen',
          overlaySize === 'square' && 'keeco-overlay-square',
          bodyLayout === 'canvas' && 'keeco-overlay-canvas',
          bodyLayout === 'fixed' && 'keeco-overlay-fixed',
          bodyLayout === 'long-form' && 'keeco-overlay-long-form',
          headerHidden && 'keeco-overlay-header-hidden'
        ]
          .filter(Boolean)
          .join(' ')
      )}
    />
  );
}
export interface ModalFuncProps extends Omit<AntModalFuncProps, 'width' | 'style' | 'styles'> {
  overlaySize?: OverlaySize;
}
function modalOptions({
  overlaySize = 'compact',
  className,
  ...props
}: ModalFuncProps): AntModalFuncProps {
  return {
    ...props,
    centered: true,
    width: overlayWidth(overlaySize),
    modalRender: (node) => (
      <ButtonDefaultType.Provider value="default">
        {props.modalRender ? props.modalRender(node) : node}
      </ButtonDefaultType.Provider>
    ),
    className: overlayClass(
      'modal',
      [className, overlaySize === 'screen' && 'keeco-overlay-screen'].filter(Boolean).join(' ')
    ),
    okButtonProps: overlayButtonProps(
      { ...props.okButtonProps, danger: props.okButtonProps?.danger ?? props.okType === 'danger' },
      true
    ),
    cancelButtonProps: overlayButtonProps(props.cancelButtonProps)
  };
}

/**
 * Per-dialog UI-only DOM markers identifying EACH imperative modal's OWN
 * real rendered Cancel affordance to that modal's hardware-BACK claim. Every
 * `modalAction` invocation stamps its own marker (a module-local monotonic
 * counter under this explicit UI prefix) onto the cancelButtonProps it
 * passes to antd, through the initial config and every update form — so the
 * claim selects EXACTLY its own dialog's button and can never fall through
 * to a different dialog's Cancel (a noncancelable topmost info dialog must
 * never cancel the confirmation beneath it). The marker is a transient
 * `data-*` presentation attribute — explicitly NOT an entity ID, never a
 * UUID, not a secret, and carrying no semantics beyond this UI targeting.
 * React forwards `data-*` attributes to the rendered <button>, so antd's own
 * ConfirmCancelBtn/ActionButton keep full ownership of the click: the live
 * onCancel contract (callback arity, the close function passed to
 * parameter-taking callbacks), async rejection/resolution, the hook-promise
 * settlement via onConfirm(false), loading state and afterClose. Nothing
 * here simulates, replays or second-guesses antd's cancel authority.
 */
const NATIVE_BACK_CANCEL_ATTR = 'data-keeco-back-cancel';
const NATIVE_BACK_CANCEL_PREFIX = 'keeco-back-cancel-';
let nativeBackCancelMarkerSeq = 0;

/** The part of an imperative modal config the hardware-BACK path depends on. */
type ImperativeBackConfig = {
  keyboard?: ModalFuncProps['keyboard'];
  cancelButtonProps?: ButtonProps;
  afterClose?: () => void;
};

function markedCancelButtonProps(props: ButtonProps | undefined, marker: string): ButtonProps {
  return {
    ...props,
    // data-* attributes reach the rendered button; the cast only covers the
    // attribute the ButtonProps type does not model.
    [NATIVE_BACK_CANCEL_ATTR]: marker
  } as ButtonProps;
}

function escapeMarker(marker: string): string {
  // The marker is prefix+digits (selector-safe by construction); escape when
  // the platform provides CSS.escape, pass through otherwise.
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(marker)
    : marker;
}

/**
 * Clicks THIS dialog's REAL rendered enabled Cancel button — never OK, never
 * a synthetic destroy, never another dialog's button. Selection is by the
 * exact per-invocation marker, so a topmost dialog WITHOUT a cancel
 * affordance (custom footer, non-okCancel info) simply matches nothing and
 * the press is consumed without touching anything else — an underlying
 * confirmation stays exactly as it was. The same closed-silent outcome holds
 * for a disconnected button, one already in leave motion, a disabled cancel,
 * or a caller-declared `keyboard: false` refusal.
 */
function clickRealCancelAffordance(marker: string, keyboard: () => boolean | undefined): boolean {
  // A caller-declared refusal of keyboard-class dismissal binds the hardware
  // BACK too — consume without driving any affordance.
  if (keyboard() === false) return true;
  const button = document.querySelector<HTMLButtonElement>(
    `button[${NATIVE_BACK_CANCEL_ATTR}="${escapeMarker(marker)}"]`
  );
  if (button === null) return true; // no cancel affordance rendered: consume only
  if (!button.isConnected) return true;
  // Already closing (leave motion): not dismissible; this dialog's own
  // wrapped afterClose releases its claim.
  if (button.closest('.ant-zoom-leave, .ant-fade-leave, .ant-slide-leave') !== null) {
    return true;
  }
  if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
    return true; // disabled cancel affordance: consume without closing
  }
  button.click();
  return true;
}

function modalAction<T extends (props: AntModalFuncProps) => unknown>(action: T) {
  return (props: ModalFuncProps) => {
    // THIS invocation's own marker: every config it ever hands to antd —
    // initial, object update, functional update — stamps the same value, so
    // the claim below can select exactly this dialog's Cancel button.
    const marker = `${NATIVE_BACK_CANCEL_PREFIX}${(nativeBackCancelMarkerSeq += 1)}`;
    let currentKeyboard = props.keyboard;
    const keyboard = () => currentKeyboard;
    let released = false;
    let releaseClaim: (() => void) | undefined;
    // The claim releases exactly once, through EVERY afterClose antd actually
    // runs — the injected one and any later update's. Object updates without
    // an afterClose never erase the injected key (antd merges over the live
    // config), and a `delete` keeps partial updates from clobbering it.
    const releaseOnce = () => {
      if (released) return;
      released = true;
      releaseClaim?.();
      releaseClaim = undefined;
    };
    const wrapAfterClose = (userAfterClose?: () => void) => (): void => {
      releaseOnce();
      userAfterClose?.();
    };
    // The INITIAL config always carries a wrapped afterClose (even when the
    // caller provided none) so the claim can never leak.
    const decorateInitial = (config: ImperativeBackConfig): ModalFuncProps =>
      ({
        ...config,
        cancelButtonProps: markedCancelButtonProps(config.cancelButtonProps, marker),
        afterClose: wrapAfterClose(config.afterClose)
      }) as ModalFuncProps;
    // UPDATE configs re-wrap only an afterClose the caller actually provides;
    // without the key the previous wrapped one survives antd's merge, and the
    // key is deleted rather than set to undefined so a partial update cannot
    // erase the release chain.
    const decorate = (config: ImperativeBackConfig): ModalFuncProps => {
      const decorated = {
        ...config,
        // Updates bypass modalOptions (antd merges raw), so keep the shared
        // button styling as well as this dialog's marker on the update's own
        // props — a later update can re-render the footer without losing the
        // claim's target.
        cancelButtonProps: markedCancelButtonProps(
          overlayButtonProps(config.cancelButtonProps),
          marker
        )
      } as ModalFuncProps;
      if (typeof config.afterClose === 'function') {
        decorated.afterClose = wrapAfterClose(config.afterClose);
      } else {
        delete decorated.afterClose;
      }
      return decorated;
    };
    const decorateUpdate = (
      config: ModalFuncProps | ((prev: ModalFuncProps) => ModalFuncProps)
    ): ModalFuncProps | ((prev: ModalFuncProps) => ModalFuncProps) => {
      if (typeof config === 'function') {
        // Functional updates decorate the config antd ACTUALLY applies — the
        // merged result the visible buttons render — not a stale snapshot.
        return (prev: ModalFuncProps) => {
          const next = config(prev);
          if ('keyboard' in next) currentKeyboard = next.keyboard;
          return decorate(next);
        };
      }
      if ('keyboard' in config) currentKeyboard = config.keyboard;
      return decorate(config);
    };

    // Imperative confirm/info/… modals mount OUTSIDE React's tree, so they
    // claim hardware BACK imperatively at CALL time (open order) and release
    // through antd's own afterClose chain.
    const handle = action(modalOptions(decorateInitial(props))) as
      { destroy?: () => void; update?: (config: unknown) => void } | undefined;
    releaseClaim = claimNativeBack(() => clickRealCancelAffordance(marker, keyboard));

    // Return the ORIGINAL antd handle — the wrapper only SHADOWS `update` (to
    // keep decorating what antd applies, so the marker and the afterClose
    // wrap survive every update form). Everything else reaches the real
    // handle through the prototype chain: `destroy`, the useModal instance's
    // promise `then` (a modal.confirm await stays PENDING until the person
    // actually decides — onConfirm is the only settlement authority), and
    // any runtime API antd adds. No independent result promise, no synthetic
    // authority, no truthy cast.
    const wrapped = Object.create(handle ?? {}) as {
      destroy?: () => void;
      update?: (config: unknown) => void;
    };
    Object.defineProperty(wrapped, 'update', {
      value: (config: unknown): void => {
        handle?.update?.(
          decorateUpdate(config as ModalFuncProps | ((prev: ModalFuncProps) => ModalFuncProps))
        );
      },
      configurable: true
    });
    return wrapped as ReturnType<T>;
  };
}
function modalApi<T extends ReturnType<typeof AntModal.useModal>[0]>(api: T) {
  return {
    confirm: modalAction(api.confirm),
    info: modalAction(api.info),
    success: modalAction(api.success),
    error: modalAction(api.error),
    warning: modalAction(api.warning)
  };
}
function useModal() {
  const [api, holder] = AntModal.useModal();
  const responsiveApi = useMemo(() => modalApi(api), [api]);
  return [responsiveApi, holder] as const;
}
type MessageApi = ReturnType<typeof AntApp.useApp>['message'];
/** Repeating a failure replaces its message instead of stacking another one. */
function messageApi(api: MessageApi): MessageApi {
  const keyed =
    (type: 'error' | 'warning'): MessageApi['error'] =>
    (content, duration, onClose) => {
      if (typeof content !== 'string') return api[type](content, duration, onClose);
      const close = typeof duration === 'function' ? duration : onClose;
      return api.open({
        type,
        content,
        key: `${type}:${content}`,
        ...(typeof duration === 'number' ? { duration } : {}),
        ...(close ? { onClose: close } : {})
      });
    };
  return { ...api, error: keyed('error'), warning: keyed('warning') };
}
function useApp() {
  const app = AntApp.useApp();
  const modal = useMemo(() => modalApi(app.modal), [app.modal]);
  const message = useMemo(() => messageApi(app.message), [app.message]);
  return { ...app, modal, message };
}
export const App = Object.assign(
  forwardRef<HTMLElement, AppProps>(function OverlayApp({ children, ...props }, ref) {
    return (
      <AntApp message={{ maxCount: 1 }} {...props} ref={ref}>
        <ServiceStatusNotice />
        {children}
      </AntApp>
    );
  }),
  { useApp }
);
export const Modal = Object.assign(ResponsiveModal, {
  useModal,
  confirm: modalAction(AntModal.confirm),
  info: modalAction(AntModal.info),
  success: modalAction(AntModal.success),
  error: modalAction(AntModal.error),
  warning: modalAction(AntModal.warning),
  warn: modalAction(AntModal.warn),
  destroyAll: AntModal.destroyAll,
  config: AntModal.config
});
export interface DrawerProps extends Omit<
  AntDrawerProps,
  'width' | 'height' | 'size' | 'style' | 'styles'
> {
  overlaySize?: OverlaySize;
  bodyLayout?: 'scroll' | 'canvas';
  headerHidden?: boolean;
  /** Short bottom pickers grow with their content, up to the viewport limit. */
  fitContent?: boolean;
}
export function Drawer({
  overlaySize = 'compact',
  bodyLayout = 'scroll',
  headerHidden = false,
  fitContent = false,
  rootClassName,
  placement = 'right',
  keyboard,
  destroyOnClose,
  destroyOnHidden,
  open,
  onClose,
  onKeyDown,
  drawerRender,
  ...props
}: DrawerProps) {
  const vertical = placement === 'top' || placement === 'bottom';
  // A shared Drawer claims hardware BACK while it is the topmost OPEN overlay
  // (native carrier only). The press drives the SAME onClose its mask and
  // close button use when keyboard is enabled — existing guards stay in
  // charge; a keyboard:false drawer consumes without closing.
  useNativeOverlayBackClaim(open === true, drawerBackClosePath(onClose, keyboard));
  return (
    <AntDrawer
      {...props}
      drawerRender={(node) => (
        <ButtonDefaultType.Provider value="default">
          {drawerRender ? drawerRender(node) : node}
        </ButtonDefaultType.Provider>
      )}
      open={open}
      keyboard={keyboard}
      onClose={onClose}
      onKeyDown={(event) => {
        // A nested portal's focus root bubbles through React outside this drawer's DOM.
        if (!event.currentTarget.contains(event.target as Node)) return;
        onKeyDown?.(event);
        if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        // Handle keys within this drawer before the global portal stack. A nested
        // overlay consumes its own Escape so it cannot also dismiss its parent.
        event.stopPropagation();
        if (event.defaultPrevented) return;
        event.preventDefault();
        if (keyboard !== false) onClose?.(event);
      }}
      destroyOnHidden={destroyOnHidden ?? destroyOnClose}
      children={
        props.children && (
          <ContentLoadingIsolation>
            <ContentLoadingBoundary layout="section">
              <LoadFailureScope placement="overlay">{props.children}</LoadFailureScope>
            </ContentLoadingBoundary>
          </ContentLoadingIsolation>
        )
      }
      placement={placement}
      size={
        vertical ? (fitContent ? 'auto' : 'min(40rem, 90dvh)') : overlayWidth(overlaySize, 'drawer')
      }
      rootClassName={overlayClass(
        'drawer',
        [
          rootClassName,
          bodyLayout === 'canvas' && 'keeco-overlay-canvas',
          headerHidden && 'keeco-overlay-header-hidden',
          placement === 'bottom' && 'keeco-overlay-bottom-sheet'
        ]
          .filter(Boolean)
          .join(' ')
      )}
    />
  );
}

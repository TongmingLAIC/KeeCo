import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type ForwardedRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type TextareaHTMLAttributes
} from 'react';
import { useThemeRevision } from '../basic/useThemeRevision';
import './AgentComposer.css';
import '../basic/foundations.css';

function joinClassNames(...classNames: Array<string | undefined | false>) {
  return classNames.filter(Boolean).join(' ');
}

function assignRef<T>(ref: ForwardedRef<T>, value: T | null) {
  if (typeof ref === 'function') {
    ref(value);
    return;
  }
  if (ref) ref.current = value;
}

export type AgentComposerDensity = 'comfortable' | 'compact';

export interface AgentComposerProps extends HTMLAttributes<HTMLElement> {
  /** Accessible name for the complete input surface. */
  ariaLabel?: string;
  /** Lets a host retain its existing surface selector while sharing the shell. */
  surfaceClassName?: string;
  density?: AgentComposerDensity;
  children: ReactNode;
}

/**
 * Shared shell for agent, workflow, and plugin inputs.
 * Business controls are supplied as children so the shell never owns runtime state.
 */
export const AgentComposer = forwardRef<HTMLElement, AgentComposerProps>(function AgentComposer(
  {
    ariaLabel = interfaceCopy('消息输入区'),
    className,
    surfaceClassName,
    density = 'comfortable',
    children,
    ...props
  },
  ref
) {
  useInterfaceLanguage();
  return (
    <section
      {...props}
      ref={ref}
      aria-label={ariaLabel}
      className={joinClassNames('agent-composer', className)}
      data-agent-composer=""
      data-density={density}
    >
      <div className={joinClassNames('agent-composer__surface', surfaceClassName)}>{children}</div>
    </section>
  );
});

export interface AgentComposerInputProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'onChange' | 'onKeyDown' | 'rows' | 'value'
> {
  value: string;
  onValueChange: (value: string) => void;
  onSubmit?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  inputAriaLabel?: string;
  wrapperClassName?: string;
  before?: ReactNode;
  after?: ReactNode;
  inlineTags?: readonly string[];
  minRows?: number;
  maxRows?: number;
  submitOnEnter?: boolean;
  submitDisabled?: boolean;
}

function resizeTextarea(
  textarea: HTMLTextAreaElement,
  minRows: number,
  maxRows: number,
  fieldSizing: boolean,
  reflow = false
) {
  const styles = getComputedStyle(textarea);
  const parsedLineHeight = Number.parseFloat(styles.lineHeight);
  const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : 24;
  const verticalChrome =
    Number.parseFloat(styles.paddingTop || '0') +
    Number.parseFloat(styles.paddingBottom || '0') +
    Number.parseFloat(styles.borderTopWidth || '0') +
    Number.parseFloat(styles.borderBottomWidth || '0');
  const minHeight = lineHeight * minRows + verticalChrome;
  const maxHeight = lineHeight * Math.max(minRows, maxRows) + verticalChrome;

  if (fieldSizing) {
    textarea.style.setProperty('field-sizing', 'content');
    textarea.style.minHeight = `${minHeight}px`;
    textarea.style.maxHeight = `${maxHeight}px`;
    textarea.style.overflowY = 'auto';
  } else if (maxRows <= minRows) {
    textarea.style.height = `${minHeight}px`;
    textarea.style.overflowY = 'auto';
  } else {
    textarea.style.height = 'auto';
    const contentHeight = Math.max(textarea.scrollHeight, minHeight);
    textarea.style.height = `${Math.min(contentHeight, maxHeight)}px`;
    textarea.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
  }
  // A reflow (font scale, rotation) re-wraps lines under a scrollTop kept
  // from the OLD metrics, which shows half lines. Snap to the nearest whole
  // row of the NEW metrics: the visible region stays, never a blanket jump
  // to the top. Value-driven resizes leave the caret/user scroll untouched.
  if (reflow && lineHeight > 0 && textarea.scrollTop > 0) {
    const row = Math.round(textarea.scrollTop / lineHeight);
    textarea.scrollTop = row * lineHeight;
  }
}

/** Controlled textarea with consistent resize and Enter-to-submit behavior. */
export const AgentComposerInput = forwardRef<HTMLTextAreaElement, AgentComposerInputProps>(
  function AgentComposerInput(
    {
      after,
      before,
      className,
      disabled,
      inlineTags = [],
      inputAriaLabel = interfaceCopy('消息输入'),
      maxRows = 7,
      minRows = 2,
      onKeyDown,
      onSubmit,
      onValueChange,
      submitDisabled = false,
      submitOnEnter = true,
      value,
      wrapperClassName,
      ...props
    },
    forwardedRef
  ) {
    useInterfaceLanguage();
    const mirrorRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const setInputRef = useCallback(
      (element: HTMLTextAreaElement | null) => {
        inputRef.current = element;
        assignRef(forwardedRef, element);
      },
      [forwardedRef]
    );

    const themeRevision = useThemeRevision();
    const lastThemeRevision = useRef(themeRevision);
    const fieldSizing = globalThis.CSS?.supports?.('field-sizing', 'content') ?? false;
    const measuredValue = fieldSizing || maxRows <= minRows ? undefined : value;
    useLayoutEffect(() => {
      // Only an appearance change (not typing) re-anchors the scroll to a
      // whole row; value-driven resizes keep the caret and user scroll as-is.
      const reflow = lastThemeRevision.current !== themeRevision;
      lastThemeRevision.current = themeRevision;
      if (inputRef.current) resizeTextarea(inputRef.current, minRows, maxRows, fieldSizing, reflow);
    }, [maxRows, minRows, measuredValue, fieldSizing, themeRevision]);
    // Appearance font scale and viewport rotation re-wrap the SAME draft
    // without touching value/minRows/maxRows, so the measured inline height
    // would go stale and clip the current text. The theme revision covers
    // typography changes; the box observer covers WIDTH-driven rewrap only —
    // its own height changes while typing must not re-anchor the user's scroll.
    useLayoutEffect(() => {
      const textarea = inputRef.current;
      if (!textarea || typeof ResizeObserver === 'undefined') return;
      let frame = 0;
      let lastWidth = textarea.clientWidth;
      const observer = new ResizeObserver(() => {
        const width = textarea.clientWidth;
        if (width === lastWidth) return;
        lastWidth = width;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() =>
          resizeTextarea(textarea, minRows, maxRows, fieldSizing, true)
        );
      });
      observer.observe(textarea);
      return () => {
        cancelAnimationFrame(frame);
        observer.disconnect();
      };
    }, [minRows, maxRows, fieldSizing]);

    return (
      <div className={joinClassNames('agent-composer__input-stack', wrapperClassName)}>
        {before}
        <div className="agent-composer__text-surface">
          {inlineTags.length ? (
            <div
              ref={mirrorRef}
              aria-hidden="true"
              className="agent-composer__input agent-composer__tag-mirror"
            >
              {highlightInlineTags(value, inlineTags)}
              {'\n'}
            </div>
          ) : null}
          <textarea
            {...props}
            ref={setInputRef}
            aria-label={inputAriaLabel}
            className={joinClassNames('agent-composer__input', className)}
            data-agent-composer-input=""
            disabled={disabled}
            onScroll={(event) => {
              if (mirrorRef.current) mirrorRef.current.scrollTop = event.currentTarget.scrollTop;
              props.onScroll?.(event);
            }}
            rows={minRows}
            value={value}
            onChange={(event) => onValueChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              onKeyDown?.(event);
              if (event.defaultPrevented || !submitOnEnter || !onSubmit) return;
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (!disabled && !submitDisabled) onSubmit();
            }}
          />
        </div>
        {after}
      </div>
    );
  }
);

export interface AgentComposerToolbarProps extends HTMLAttributes<HTMLDivElement> {
  start?: ReactNode;
  end?: ReactNode;
  startClassName?: string;
  endClassName?: string;
}

/** Toolbar with optional start/end slots; children may be used for a fully custom layout. */
export function AgentComposerToolbar({
  children,
  className,
  start,
  end,
  startClassName,
  endClassName,
  ...props
}: AgentComposerToolbarProps) {
  useInterfaceLanguage();
  return (
    <div {...props} className={joinClassNames('agent-composer__toolbar', className)}>
      {children ?? (
        <>
          <div className={joinClassNames('agent-composer__actions', startClassName)}>{start}</div>
          <div className={joinClassNames('agent-composer__actions', endClassName)}>{end}</div>
        </>
      )}
    </div>
  );
}

export type AgentComposerActionTone = 'neutral' | 'primary' | 'danger';
export type AgentComposerActionAppearance = 'soft' | 'ghost';

export interface AgentComposerActionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  appearance?: AgentComposerActionAppearance;
  tone?: AgentComposerActionTone;
}

/** Visual action primitive for attachment, settings, submit, stop, and similar controls. */
export const AgentComposerAction = forwardRef<HTMLButtonElement, AgentComposerActionProps>(
  function AgentComposerAction(
    { appearance = 'soft', className, tone = 'neutral', type = 'button', ...props },
    ref
  ) {
    useInterfaceLanguage();
    return (
      <button
        {...props}
        ref={ref}
        className={joinClassNames('agent-composer__action', className)}
        data-appearance={appearance}
        data-tone={tone}
        type={type}
      />
    );
  }
);

export interface AgentComposerControlProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'children'
> {
  leading?: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  tone?: AgentComposerActionTone;
}

/** Pill-shaped toolbar control used for permission, model, mode, and similar selectors. */
export const AgentComposerControl = forwardRef<HTMLButtonElement, AgentComposerControlProps>(
  function AgentComposerControl(
    { className, label, leading, meta, tone = 'neutral', trailing, type = 'button', ...props },
    ref
  ) {
    useInterfaceLanguage();
    return (
      <button
        {...props}
        ref={ref}
        className={joinClassNames('agent-composer__control', className)}
        data-tone={tone}
        type={type}
      >
        {leading ? <span className="agent-composer__control-icon">{leading}</span> : null}
        <span className="agent-composer__control-copy">
          <span>{label}</span>
          {meta ? <small>{meta}</small> : null}
        </span>
        {trailing ? <span className="agent-composer__control-trailing">{trailing}</span> : null}
      </button>
    );
  }
);

export type AgentComposerStatusTone = 'ready' | 'working' | 'offline';

export interface AgentComposerStatusProps extends Omit<
  HTMLAttributes<HTMLSpanElement>,
  'children'
> {
  label: string;
  tone?: AgentComposerStatusTone;
}

/** Compact status indicator positioned consistently inside a composer surface. */
export function AgentComposerStatus({
  className,
  label,
  tone = 'ready',
  ...props
}: AgentComposerStatusProps) {
  useInterfaceLanguage();
  return (
    <span
      {...props}
      aria-label={label}
      className={joinClassNames('agent-composer__status', className)}
      data-tone={tone}
      role="status"
      title={label}
    />
  );
}

function highlightInlineTags(value: string, tags: readonly string[]): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokens = [...tags].sort((a, b) => b.length - a.length);
  let start = 0;
  for (let at = 0; at < value.length; at++) {
    if (at !== 0 && !/\s/u.test(value[at - 1])) continue;
    const token = tokens.find(
      (tag) =>
        value.startsWith(tag, at) &&
        (at + tag.length === value.length || /\s/u.test(value[at + tag.length]))
    );
    if (!token) continue;
    parts.push(value.slice(start, at), <mark key={at}>{token}</mark>);
    at += token.length - 1;
    start = at + 1;
  }
  parts.push(value.slice(start));
  return parts;
}

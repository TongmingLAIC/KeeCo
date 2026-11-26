import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useState,
  type ReactNode
} from 'react';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { X } from 'lucide-react';
import { Button, IconButton } from './Controls';
import { StatusNotice } from './StatusNotice';
import { Disclosure } from './Disclosure';

type Retry = () => unknown;
type Failure = {
  title: ReactNode;
  description?: ReactNode;
  onRetry?: Retry;
  isFetching?: boolean;
  primary?: boolean;
  retryLabel?: string;
  action?: ReactNode;
};
type Register = (id: string, failure: Failure) => () => void;
const FailureContext = createContext<Register | null>(null);

/** Only mounted read failures belong to this page or overlay. Commands keep their local feedback. */
export function LoadFailureScope({
  children,
  summary,
  dismissible = false,
  visible = true
}: {
  children: ReactNode;
  /** A single message for several failures, without an expandable list. */
  summary?: string;
  dismissible?: boolean;
  visible?: boolean;
}) {
  const [failures, setFailures] = useState(() => new Map<string, Failure>());
  const register = useCallback<Register>((id, failure) => {
    setFailures((current) => new Map(current).set(id, failure));
    return () =>
      setFailures((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
  }, []);
  return (
    <FailureContext.Provider value={register}>
      {visible && failures.size > 0 && (
        <FailureNotice failures={failures} summary={summary} dismissible={dismissible} />
      )}
      {children}
    </FailureContext.Provider>
  );
}

export function LoadFailure({
  title,
  description,
  onRetry,
  isFetching,
  primary,
  retryLabel,
  action
}: Failure) {
  const register = useContext(FailureContext);
  const id = useId();
  useLayoutEffect(
    () => register?.(id, { title, description, onRetry, isFetching, primary, retryLabel, action }),
    [register, id, title, description, onRetry, isFetching, primary, retryLabel, action]
  );
  return register ? null : (
    <FailureNotice
      failures={new Map([[id, { title, description, onRetry, isFetching, retryLabel, action }]])}
    />
  );
}

function FailureNotice({
  failures,
  summary,
  dismissible = false
}: {
  failures: Map<string, Failure>;
  summary?: string;
  dismissible?: boolean;
}) {
  useInterfaceLanguage();
  const [pending, setPending] = useState(() => new Set<Retry>());
  const [dismissed, setDismissed] = useState<Map<string, Failure>>();
  if (
    dismissible &&
    dismissed &&
    [...failures].every(([id, failure]) => {
      const previous = dismissed.get(id);
      return (
        previous && previous.title === failure.title && previous.description === failure.description
      );
    })
  )
    return null;
  const entries: [string, Failure][] = [];
  const seen = new Map<ReactNode, Set<ReactNode>>();
  const retries = new Set<Retry>();
  let fetching = false;
  for (const [id, failure] of failures) {
    const descriptions = seen.get(failure.title) ?? new Set<ReactNode>();
    if (!descriptions.has(failure.description)) {
      entries.push([id, failure]);
      descriptions.add(failure.description);
      seen.set(failure.title, descriptions);
    }
    if (failure.onRetry) {
      if (failure.isFetching || pending.has(failure.onRetry)) fetching = true;
      else retries.add(failure.onRetry);
    }
  }
  const primary = summary && [...failures.values()].find((item) => item.primary);
  const displayed = primary || (entries.length === 1 ? entries[0]![1] : undefined);
  async function retryFailed() {
    setPending((current) => new Set([...current, ...retries]));
    await Promise.allSettled(
      [...retries].map(async (retry) => {
        try {
          await retry();
        } finally {
          setPending((current) => {
            const next = new Set(current);
            next.delete(retry);
            return next;
          });
        }
      })
    );
  }
  return (
    <StatusNotice
      className="load-failure-notice"
      tone="warning"
      role="alert"
      aria-live="polite"
      actions={
        (fetching || retries.size > 0 || displayed?.action || dismissible) && (
          <>
            {(fetching || retries.size > 0) && (
              <Button disabled={!retries.size} loading={!retries.size} onClick={retryFailed}>
                {entries.length === 1 ? (displayed?.retryLabel ?? copy('重试')) : copy('重试')}
              </Button>
            )}
            {displayed?.action}
            {dismissible && (
              <IconButton
                label={copy('关闭错误提示')}
                icon={<X size={16} />}
                onClick={() => setDismissed(failures)}
              />
            )}
          </>
        )
      }
    >
      {displayed ? (
        <>
          {displayed.title}
          {displayed.description && <div>{displayed.description}</div>}
        </>
      ) : (
        (summary ?? (
          <Disclosure>
            <Disclosure.Summary>
              {copy('有 {{count}} 项内容加载失败', { count: entries.length })}
            </Disclosure.Summary>
            <ul>
              {entries.map(([id, item]) => (
                <li key={id}>
                  {item.title}
                  {item.description && <div>{item.description}</div>}
                </li>
              ))}
            </ul>
          </Disclosure>
        ))
      )}
    </StatusNotice>
  );
}

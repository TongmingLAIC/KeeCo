/** Source port of DSH ui-chat/chat/ChatGroupSeat.tsx. The host supplies the
 * already assembled group and authorized children; disclosure, title stability
 * and capped scrolling follow the upstream Chat seat. */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode
} from 'react';
import {
  Search,
  Pencil,
  Code,
  Globe,
  Users,
  ListChecks,
  MessageCircle,
  Layers
} from 'lucide-react';
import {
  IconThinkOutlineRegular,
  IconBrowseOutlineRegular,
  IconApiOutlineRegular,
  IconSparkleRegular,
  DisclosureChevron
} from './process-icons';
import { TextShimmer } from './TextShimmer';
import { ProcessGroupContext } from './groupContext';
import { useSessionDisclosure } from '../useSessionDisclosure';
import { useProcessScroll } from './use-process-scroll';
import css from './ChatProcessGroup.module.css';

const PROCESS_TITLE_MINIMUM_MS = 150;
const icons: Record<string, ReactNode> = {
  thinking: <IconThinkOutlineRegular />,
  read: <IconBrowseOutlineRegular size={14} />,
  readImage: <IconBrowseOutlineRegular size={14} />,
  search: <Search />,
  edit: <Pencil />,
  write: <Pencil />,
  commands: <IconApiOutlineRegular />,
  code: <Code />,
  webSearch: <Globe />,
  webFetch: <IconBrowseOutlineRegular size={14} />,
  subagents: <Users />,
  plan: <ListChecks />,
  questions: <MessageCircle />,
  tools: <IconSparkleRegular size={14} />,
  context: <Layers />
};
interface LiveTitle {
  activity: string;
  title: string;
}
function useStableLiveTitle(desired: LiveTitle, active: boolean): LiveTitle {
  const [displayed, setDisplayed] = useState(desired);
  const displayedRef = useRef(displayed);
  const desiredRef = useRef(desired);
  const displayedAtRef = useRef(Date.now());
  useEffect(() => {
    desiredRef.current = desired;
    if (
      !active ||
      (displayedRef.current.activity === desired.activity &&
        displayedRef.current.title === desired.title)
    )
      return;
    const remaining = PROCESS_TITLE_MINIMUM_MS - (Date.now() - displayedAtRef.current);
    const commit = () => {
      const next = desiredRef.current;
      displayedRef.current = next;
      displayedAtRef.current = Date.now();
      setDisplayed(next);
    };
    if (remaining <= 0) {
      commit();
      return;
    }
    const timer = setTimeout(commit, remaining);
    return () => clearTimeout(timer);
  }, [active, desired.activity, desired.title]);
  return active ? displayed : desired;
}

export function ChatProcessGroup({
  grouped,
  defaultOpen = false,
  inlineSingle = false,
  groupKey,
  disclosureKey,
  closed,
  title,
  collapsedDetail,
  activity,
  label,
  visible,
  trailing,
  deferDetails = false,
  children
}: {
  groupKey: string;
  grouped: boolean;
  defaultOpen?: boolean;
  inlineSingle?: boolean;
  disclosureKey: string;
  closed: boolean;
  title: string;
  /** Supplemental information beside the unchanged group title while folded. */
  collapsedDetail?: ReactNode | undefined;
  activity: string;
  label: string;
  visible: boolean;
  trailing?: ReactNode;
  deferDetails?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useSessionDisclosure(disclosureKey, grouped && defaultOpen);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const detailsMounted = useRef(false);
  const showDetails = !deferDetails || !grouped || open;
  useLayoutEffect(() => {
    if (showDetails) detailsMounted.current = true;
  }, [showDetails]);
  const { edges, events, initialize } = useProcessScroll(bodyRef, contentRef, open, grouped);
  const live = useStableLiveTitle({ activity, title }, !closed);
  const toggle = useCallback(() => {
    if (!open) initialize(closed ? 'top' : 'bottom');
    setOpen(!open);
  }, [closed, initialize, open, setOpen]);
  return (
    <div
      className={`sess-dsh ${css.root}`}
      hidden={!visible}
      data-chat-group-key={groupKey}
      data-chat-flow-key={groupKey}
      data-chat-anchor-key={`group:${groupKey}`}
      data-step-process
      data-group-expanded-mode={!grouped || undefined}
    >
      <div hidden={!grouped}>
        <button
          type="button"
          className={css.title}
          aria-label={label}
          aria-expanded={open}
          aria-controls={bodyId}
          data-process-activity={live.activity}
          onClick={(event) => {
            event.currentTarget.focus();
            toggle();
          }}
        >
          <span className={css.leading} aria-hidden="true">
            <span className={css.activityIcon} data-step-process-icon>
              {icons[live.activity] ?? icons.tools}
            </span>
            <span className={css.chevron} data-step-process-chevron>
              <DisclosureChevron expanded={open} />
            </span>
          </span>
          <TextShimmer active={!closed} className={css.label} contentClassName={css.labelContent}>
            <TextShimmer className={css.labelText}>{live.title}</TextShimmer>
            {closed && !open && collapsedDetail}
          </TextShimmer>
          {grouped && trailing}
        </button>
      </div>
      <div
        ref={bodyRef}
        id={bodyId}
        hidden={grouped && !open}
        className={[
          css.body,
          !grouped ? css.expandedBody : '',
          grouped && edges.canScrollUp ? css.fadeTop : '',
          grouped && edges.canScrollDown ? css.fadeBottom : ''
        ].join(' ')}
        data-step-process-body
        data-scroll-up={edges.canScrollUp || undefined}
        data-scroll-down={edges.canScrollDown || undefined}
        {...events}
      >
        <div
          ref={contentRef}
          className={inlineSingle ? `${css.content} ${css.inlineSingle}` : css.content}
          data-step-process-content
          data-chat-flow=""
        >
          {(showDetails || detailsMounted.current) && (
            <ProcessGroupContext.Provider value={grouped}>{children}</ProcessGroupContext.Provider>
          )}
          {!grouped && trailing}
        </div>
      </div>
    </div>
  );
}

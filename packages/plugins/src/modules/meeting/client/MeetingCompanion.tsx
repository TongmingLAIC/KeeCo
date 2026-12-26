import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import robot from '@keeco/shared/assets/mobile/robot.png';
import { ChevronUp, ChevronRight, X } from 'lucide-react';
import { Button, IconButton } from '@keeco/components/basic/Controls';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TextInput as Input } from '@keeco/components/basic/TextFields';
import { formatMeetingClock } from './transcription';
import { MeetingActionTodo, useSystemReminders } from './MeetingActionTodo';
import {
  companionAllowanceLabel,
  companionModel,
  type CompanionIntents,
  type CompanionModel
} from './companion';
import { MEETING_WHISPER_KINDS } from '@keeco/contracts';
import { readHostBridge, type HostCompanionSnapshot } from '@keeco/shared/host/hostBridge';
import type { UnifiedMeeting } from './useUnifiedMeeting';
import './MeetingCompanion.css';

const CARD_MS = 30_000;

/** The listening companion: a capsule that opens a card when there is something to see, and a panel on request. */
export function MeetingCompanionView({
  model,
  intents,
  mobile = false,
  dockedTop,
  action
}: {
  mobile?: boolean;
  model: CompanionModel;
  intents: CompanionIntents;
  /** Pixel offset that keeps the floating capsule clear of the record pane's controls. */
  dockedTop?: number;
  /** Host-owned control beside one recap action, by its position in the digest. */
  action?: (index: number) => ReactNode;
}) {
  const askId = useId();
  const [open, setOpen] = useState(false);
  const [recap, setRecap] = useState(false);
  const [draft, setDraft] = useState('');
  const [tuned, setTuned] = useState(false);
  const latest = model.entries.findLast((entry) => entry.kind);
  // Remarks made before this view appeared are history, not news.
  const [seen, setSeen] = useState(latest?.id);
  const phase = useRef(model.phase);
  useEffect(() => {
    if (phase.current !== 'ended' && model.phase === 'ended') setRecap(true);
    phase.current = model.phase;
  }, [model.phase]);
  const card = !open && !model.quiet && model.phase === 'listening' && latest?.id !== seen;
  useEffect(() => {
    if (!card || !latest) return;
    const timer = setTimeout(() => setSeen(latest.id), CARD_MS);
    return () => clearTimeout(timer);
  }, [card, latest?.id]);
  useEffect(() => {
    if (!tuned) return;
    const timer = setTimeout(() => setTuned(false), 2600);
    return () => clearTimeout(timer);
  }, [tuned]);
  const feed = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) feed.current?.scrollTo?.({ top: feed.current.scrollHeight });
  }, [open, model.entries.length, model.markedMs]);

  if (model.phase === 'ended') {
    if (!recap) return null;
    const { decisions, actions, questions, requirements, issues, risks, organized } = model.recap;
    return (
      <section className="ys-companion ys-recap" aria-label="友声收尾">
        <header>
          <h2>这场聊完了</h2>
          <span>
            {formatMeetingClock(model.elapsedMs)}
            {organized ? '' : ' · 正在整理，稍后会补全'}
          </span>
        </header>
        {decisions.length ? (
          <div className="ys-recap-group">
            <h3>定下来的</h3>
            <ul>
              {decisions.slice(0, 5).map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {actions.length ? (
          <div className="ys-recap-group">
            <h3>要做的</h3>
            <ul>
              {actions.slice(0, 5).map((item) => (
                <li key={item.index} className="ys-recap-action">
                  <span>
                    {item.text}
                    <small>
                      {item.owner} · {item.due}
                    </small>
                  </span>
                  {action?.(item.index)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {questions.length ? (
          <div className="ys-recap-group">
            <h3>还没解决</h3>
            <ul>
              {questions.slice(0, 5).map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {requirements.length ? (
          <div className="ys-recap-group">
            <h3>需求</h3>
            <ul>
              {requirements.slice(0, 5).map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {issues.length ? (
          <div className="ys-recap-group">
            <h3>问题</h3>
            <ul>
              {issues.slice(0, 5).map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {risks.length ? (
          <div className="ys-recap-group">
            <h3>风险</h3>
            <ul>
              {risks.slice(0, 5).map((text, index) => (
                <li key={index}>{text}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {!decisions.length &&
        !actions.length &&
        !questions.length &&
        !requirements.length &&
        !issues.length &&
        !risks.length ? (
          <p className="ys-muted">
            {organized ? '这场没有需要记下的结论。' : '结论整理好之后会出现在完整记录里。'}
          </p>
        ) : null}
        <footer>
          <Button type="primary" onClick={() => setRecap(false)}>
            完成
          </Button>
          <Button
            onClick={() => {
              setRecap(false);
              intents.openRecord();
            }}
          >
            看完整记录
          </Button>
        </footer>
      </section>
    );
  }

  const state = model.phase === 'paused' ? '已暂停' : model.quiet ? '已安静' : '在听';
  const dot = (
    <span
      className="ys-dot"
      data-state={model.phase === 'paused' || model.quiet ? 'idle' : 'live'}
      aria-hidden="true"
    />
  );
  if (mobile && !open)
    return (
      <ListItemButton variant="row" onClick={() => setOpen(true)}>
        <span className="ys-mobile-ask">
          <span aria-hidden>
            <img src={robot} alt="" />
          </span>
          <span>
            <strong>{interfaceCopy('问友声')}</strong>
            <small>
              {model.askError ||
                (card && latest?.text) ||
                interfaceCopy(model.phase === 'paused' ? '暂停期间不再录音' : '整理刚才的讨论')}
            </small>
          </span>
          <ChevronRight size={18} aria-hidden />
        </span>
      </ListItemButton>
    );
  if (!open)
    return (
      <div
        className="ys-companion ys-collapsed"
        style={dockedTop === undefined ? undefined : { top: dockedTop }}
      >
        <ListItemButton
          variant="row"
          className="ys-capsule-trigger"
          aria-label="展开友声面板"
          aria-expanded={false}
          onClick={() => {
            setOpen(true);
            setSeen(latest?.id);
          }}
        >
          <span className="ys-capsule">
            {dot}
            <strong>{state}</strong>
            {model.topic ? <span className="ys-capsule-topic">{model.topic}</span> : null}
            <time>{formatMeetingClock(model.elapsedMs)}</time>
          </span>
        </ListItemButton>
        {card && latest ? (
          <section className="ys-card" aria-label="友声回应" role="status">
            <header>
              <strong>{latest.label}</strong>
              <IconButton
                label="收起卡片"
                icon={<X size={16} aria-hidden />}
                onClick={() => setSeen(latest.id)}
              />
            </header>
            <p>{latest.text}</p>
            <footer>
              <Button
                type="primary"
                onClick={() => {
                  setOpen(true);
                  setSeen(latest.id);
                }}
              >
                细看
              </Button>
              {latest.kind && latest.kind !== 'translation' ? (
                <Button
                  onClick={() => {
                    intents.muteKind(latest.kind!);
                    setSeen(latest.id);
                    setTuned(true);
                  }}
                >
                  这类少提醒
                </Button>
              ) : null}
            </footer>
          </section>
        ) : null}
        {tuned ? (
          <p className="ys-toast" role="status">
            好，这类提醒这场不再出现
          </p>
        ) : null}
      </div>
    );

  const submit = () => {
    const question = draft.trim();
    if (!question || model.asking) return;
    setDraft('');
    intents.ask(question);
  };
  const panel = (
    <section className="ys-companion ys-panel" aria-label="友声">
      <header>
        {dot}
        <strong>友声</strong>
        <span>
          {state} · {formatMeetingClock(model.elapsedMs)}
        </span>
        <IconButton
          label="收起面板"
          icon={<ChevronUp size={18} aria-hidden />}
          onClick={() => setOpen(false)}
        />
      </header>
      <div className="ys-panel-tools">
        <Button aria-pressed={model.quiet} onClick={() => intents.setQuiet(!model.quiet)}>
          {model.quiet ? '恢复提醒' : '先安静'}
        </Button>
        <Button disabled={model.phase !== 'listening'} onClick={intents.mark}>
          记下这一刻
        </Button>
      </div>
      <div className="ys-feed" ref={feed}>
        {model.trail.length ? (
          <div className="ys-trail">
            <h3>聊到哪了</h3>
            <ol>
              {model.trail.map((entry) => (
                <li key={entry.topic} data-current={entry.current}>
                  <span>
                    <strong>{entry.topic}</strong>
                    {entry.summary}
                  </span>
                  <time>{entry.current ? '进行中' : formatMeetingClock(entry.startMs)}</time>
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <p className="ys-muted">听一会儿之后，这里会列出聊过的话题。</p>
        )}
        {model.entries.map((entry) =>
          entry.kind ? (
            <p key={entry.id} className="ys-bubble">
              <strong>{entry.label}</strong>
              {entry.text}
            </p>
          ) : (
            <div key={entry.id} className="ys-exchange">
              <p className="ys-bubble" data-mine>
                {entry.question}
              </p>
              <p className="ys-bubble">{entry.text}</p>
            </div>
          )
        )}
        {model.asking ? (
          <p className="ys-muted" role="status">
            正在翻这场的记录…
          </p>
        ) : null}
        {model.markedMs !== undefined ? (
          <p className="ys-muted" role="status">
            已记下 {formatMeetingClock(model.markedMs)} 这一刻，会后在完整记录里能找到
          </p>
        ) : null}
      </div>
      <footer>
        {model.askError ? (
          <StatusNotice as="p" tone="error" role="alert">
            {model.askError}
          </StatusNotice>
        ) : null}
        <div className="ys-ask">
          <label htmlFor={askId}>问友声</label>
          <Input
            id={askId}
            value={draft}
            maxLength={500}
            placeholder="直接问，比如：刚才说的截止日期是哪天？"
            onChange={(event) => setDraft(event.target.value)}
            onPressEnter={submit}
          />
          <Button type="primary" loading={model.asking} disabled={!draft.trim()} onClick={submit}>
            问
          </Button>
        </div>
        <div className="ys-panel-end">
          <span role="status">
            <svg
              role="img"
              aria-label={companionAllowanceLabel(model)}
              width="20"
              height="20"
              viewBox="0 0 20 20"
            >
              <circle className="ys-ring-track" cx="10" cy="10" r="7" />
              <circle
                className="ys-ring-left"
                cx="10"
                cy="10"
                r="7"
                strokeDasharray={`${44 * (model.allowance ?? 0)} 44`}
                transform="rotate(-90 10 10)"
              />
            </svg>
            {companionAllowanceLabel(model)}
          </span>
          {!mobile && <Button onClick={intents.end}>结束聆听</Button>}
        </div>
      </footer>
    </section>
  );
  return mobile ? (
    <BottomSheet
      open
      titleHidden
      title={interfaceCopy('问友声')}
      className="ys-mobile-panel"
      onClose={() => setOpen(false)}
    >
      {panel}
    </BottomSheet>
  ) : (
    panel
  );
}

function hostCompanion(model: CompanionModel): HostCompanionSnapshot {
  const remark = model.entries.findLast((entry) => entry.kind);
  return {
    state: model.phase === 'paused' ? '已暂停' : model.quiet ? '已安静' : '在听',
    clock: formatMeetingClock(model.elapsedMs),
    topic: model.topic,
    live: model.phase === 'listening' && !model.quiet,
    quiet: model.quiet,
    listening: model.phase === 'listening',
    card: remark
      ? {
          id: remark.id,
          kind: remark.kind!,
          label: remark.label ?? '',
          text: remark.text,
          mutable: remark.kind !== 'translation'
        }
      : null,
    trail: model.trail.map((entry) => ({
      topic: entry.topic,
      summary: entry.summary,
      time: entry.current ? '进行中' : formatMeetingClock(entry.startMs),
      current: entry.current
    })),
    entries: model.entries.map((entry) => ({
      id: entry.id,
      label: entry.label ?? '',
      question: entry.question ?? '',
      text: entry.text
    })),
    note:
      model.markedMs === undefined
        ? ''
        : `已记下 ${formatMeetingClock(model.markedMs)} 这一刻，会后在完整记录里能找到`,
    allowance: companionAllowanceLabel(model),
    share: model.allowance ?? 0,
    asking: model.asking,
    askError: model.askError
  };
}

/** Mounts the companion beside whatever the person is looking at in this window. */
function companionProps(m: UnifiedMeeting) {
  const record = m.record;
  const model = record
    ? companionModel({
        record,
        recording: m.recording,
        elapsedMs: m.elapsed,
        asking: m.asking,
        askError: m.askError
      })
    : null;
  const intents: CompanionIntents = {
    setQuiet: m.setQuiet,
    muteKind: m.muteKind,
    mark: () => void m.mark().catch(() => undefined),
    ask: (question) => void m.ask(question).catch(() => undefined),
    end: () => void m.stop('ended'),
    openRecord: () => m.setOpen(true)
  };
  return { model, intents };
}

export function MobileMeetingCompanion({ meeting }: { meeting: UnifiedMeeting }) {
  const { model, intents } = companionProps(meeting);
  return model && model.phase !== 'ended' ? (
    <MeetingCompanionView mobile key={model.meetingId} model={model} intents={intents} />
  ) : null;
}

/** The unified workspace docks the record pane under the window's top-right corner,
 * where the capsule floats; while that pane is open the capsule sits below its strip. */
function usePaneDock(open: boolean): number | undefined {
  const [top, setTop] = useState<number>();
  useEffect(() => {
    if (!open) {
      setTop(undefined);
      return;
    }
    const strip = document.querySelector(
      '.unified-workspace .sess-meeting-pane .sess-meeting-strip'
    );
    if (!strip) {
      setTop(undefined);
      return;
    }
    const measure = () => setTop(Math.round(strip.getBoundingClientRect().bottom + 8));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [open]);
  return top;
}

export function MeetingCompanion({ meeting: m }: { meeting: UnifiedMeeting }) {
  const record = m.record;
  const reminders = useSystemReminders(
    record?.status === 'ended' && !!record.digest?.actions.length
  );
  const mobile = useMobileForm();
  const { model, intents } = companionProps(m);
  const dockedTop = usePaneDock(m.open && !mobile);
  const latest = useRef(intents);
  latest.current = intents;
  // The desktop host shows the same companion above other applications while this window is behind them.
  const floating = model && model.phase !== 'ended' ? JSON.stringify(hostCompanion(model)) : null;
  useEffect(() => {
    void readHostBridge()?.setCompanion?.(floating ? JSON.parse(floating) : null);
  }, [floating]);
  useEffect(() => {
    const bridge = readHostBridge();
    const stop = bridge?.onCompanionIntent?.((intent) => {
      const to = latest.current;
      if (intent.type === 'quiet') to.setQuiet(intent.value);
      else if (intent.type === 'mute') {
        const kind = MEETING_WHISPER_KINDS.find((item) => item === intent.kind);
        if (kind) to.muteKind(kind);
      } else if (intent.type === 'ask') to.ask(intent.question);
      else if (intent.type === 'mark') to.mark();
      else if (intent.type === 'end') to.end();
      else to.openRecord();
    });
    return () => {
      stop?.();
      void bridge?.setCompanion?.(null);
    };
  }, []);
  if (!record || !model || (mobile && (m.open || model.phase === 'ended'))) return null;
  return createPortal(
    <MeetingCompanionView
      key={record.id}
      model={model}
      intents={intents}
      dockedTop={dockedTop}
      action={(index) => (
        <MeetingActionTodo
          key={`${record.id}:${record.revision}:${index}`}
          meeting={record}
          index={index}
          reminders={reminders}
        />
      )}
    />,
    document.body
  );
}

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { scheduling, type AutomationRun } from './scheduling';
import type { SchedulePreference } from './PersonalPlanFields';
import type { SpeechPrefs } from './KnowledgeSubscriptionPlans';
import videoClose from '@keeco/shared/assets/mobile/deviceClose.svg';
import videoCamera from './video/camera.svg';
import videoExpand from './video/expand.svg';
import videoCheck from './video/checked.svg';
import videoInfo from './video/info.svg';
import { BriefGlyph as Glyph } from './BriefGlyph';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  type PluginDeliveryDocument,
  type SubscriptionPlan,
  type SubscriptionPlanDirectory,
  knowledgePlanSelection
} from '@keeco/contracts';
import {
  Button,
  CatalogSelect,
  Drawer,
  IconButton,
  Input,
  Modal,
  StatusNotice
} from '@keeco/components/basic';
import { DocumentPreviewLink } from '@keeco/components/basic/DocumentPreviewLink';
import { ScheduleDetails, ScheduleNote } from './KnowledgeSchedule';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { LinkeeCard, BriefSearch } from './LinkeeBrief';
import { KnowledgeBriefHistory } from './KnowledgeBriefHistory';
import { PersonalBrief } from './PersonalBrief';
import { currentBrief, latestPlanPublication, planPublication } from './deliveredBrief';
import { KnowledgeSources } from './KnowledgeSources';
import './KnowledgeWorkspace.css';

const personalCover = new URL('./personal-brief.webp', import.meta.url).href;
type Page = 'sources' | 'schedule' | 'video';
type Mode = SubscriptionPlan['orientation'];
type Props = {
  directory: SubscriptionPlanDirectory;
  plan?: SubscriptionPlan;
  canSchedule: boolean;
  schedulePlanId?: string | undefined;
  schedulePreference?: SchedulePreference | undefined;
  onScheduleOpened?(): void;
  select(id: string): void;
  start(
    plan?: SubscriptionPlan,
    preset?: Pick<SubscriptionPlan, 'name' | 'focus' | 'sources'>
  ): void;
  sources(): void;
  saveSources(values: string[]): Promise<boolean>;
  saving: boolean;
  error: string;
};

function displayTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  const date = new Date(value);
  const locale = interfaceLocale();
  return (
    [
      date.toLocaleDateString(locale, { month: 'long', day: 'numeric' }),
      date.toLocaleDateString(locale, { weekday: 'long' })
    ].join('　·　') +
    '　/　' +
    copy('{{v0}} 生成', {
      v0: date.toLocaleTimeString(locale, { timeStyle: 'short' })
    })
  );
}

type BriefResultViewProps = { id: string };
const BriefResult = optionalSurface<ExecutionHooks, BriefResultViewProps>(
  SessionExecutions,
  BriefResultView
);

function BriefResultView({
  provided: SessionExecutions,
  id
}: BriefResultViewProps & { provided: ExecutionHooks }) {
  const result = SessionExecutions.useAgentExecutionResult(id, { retry: false });
  if (result.isError)
    return (
      <StatusNotice
        tone="warning"
        actions={<Button onClick={() => void result.refetch()}>{copy('重试')}</Button>}
      >
        {copy('暂时无法读取简报')}
      </StatusNotice>
    );
  if (!result.data) return <p role="status">{copy('加载中')}</p>;
  const payload = result.data.payload;
  const content =
    typeof payload === 'string'
      ? payload
      : payload && typeof payload === 'object'
        ? ['answer', 'output', 'content', 'text']
            .map((key) => (payload as Record<string, unknown>)[key])
            .find((value): value is string => typeof value === 'string')
        : undefined;
  return (
    <>
      {content && <p className="knowledge-report">{content}</p>}
      {result.data.reports?.map((report) => (
        <div key={report.artifactId} className="knowledge-line">
          <DocumentPreviewLink href={report.previewUrl} title={report.title} />
          <a href={report.downloadUrl}>{copy('下载报告')}</a>
        </div>
      ))}
      {!content && !result.data.reports?.length && <p>{copy('本次任务没有生成可展示的内容')}</p>}
    </>
  );
}

function ScheduleDraft({
  plan,
  close,
  preference
}: {
  plan: SubscriptionPlan;
  close(): void;
  preference?: SchedulePreference | undefined;
}) {
  const [time, setTime] = useState(preference?.time ?? '08:30');
  const [weekdays, setWeekdays] = useState(preference?.weekdays ?? true);
  const [key] = useState(() => createClientIdempotencyKey('automation-create'));
  const useCreate = scheduling?.useCreate ?? (() => undefined);
  const create = useCreate(close);
  if (!create) return null;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return (
    <div className="knowledge-form">
      <label>
        {copy('生成频率')}
        <CatalogSelect
          presentation="knowledge"
          aria-label={copy('生成频率')}
          value={weekdays ? 'weekdays' : 'daily'}
          onChange={(value) => setWeekdays(value === 'weekdays')}
          options={[
            { value: 'weekdays', label: copy('每周一至周五') },
            { value: 'daily', label: copy('每天') }
          ]}
        />
      </label>
      <label>
        {copy('生成时间')} · {timezone}
        <Input
          type="time"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          disabled={create.isPending}
        />
      </label>
      <p>{copy('定时任务保存后默认暂停。核对任务内容和权限后，可在任务详情中启用。')}</p>
      {create.isError && <StatusNotice tone="error">{create.error.message}</StatusNotice>}
      <Button
        type="primary"
        disabled={!time || create.isPending}
        loading={create.isPending}
        onClick={() =>
          create.mutate({
            name: plan.name,
            prompt: copy('用「{{v0}}」生成本期简报。', { v0: plan.name }),
            resources: [{ provider: 'knowledge-subscription', id: plan.id }],
            permission: 'request_approval',
            source: 'manual',
            enabled: false,
            schedule: weekdays
              ? { kind: 'weekly', weekdays: [1, 2, 3, 4, 5], time, timezone }
              : { kind: 'daily', time, timezone },
            idempotencyKey: key
          })
        }
      >
        {copy('保存定时任务')}
      </Button>
    </div>
  );
}

export function KnowledgeWorkspace({
  directory,
  plan,
  select,
  start,
  sources,
  saveSources,
  canSchedule,
  schedulePlanId,
  schedulePreference,
  onScheduleOpened,
  saving,
  error
}: Props) {
  const go = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const view = params.get('knowledgeView');
  const openSchedule = !!plan && schedulePlanId === plan.id;
  const [initialSchedule] = useState(openSchedule ? schedulePreference : undefined);
  const [page, setPage] = useState<Page | undefined>(openSchedule ? 'schedule' : undefined);
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    if (openSchedule) onScheduleOpened?.();
  }, [openSchedule, onScheduleOpened]);
  useEffect(() => {
    if (view !== 'manage-sources' && view !== 'schedule') return;
    if (view === 'manage-sources') {
      setPage('sources');
    } else if (plan) {
      setPage('schedule');
    } else {
      start();
    }
    const next = new URLSearchParams(params);
    next.set('knowledgeView', 'plans');
    setParams(next, { replace: true, state: location.state });
  }, [view, params, setParams, location.state, plan, start]);
  const [taskId, setTaskId] = useState<string>();
  const useTasks = scheduling?.useTasks ?? (() => undefined);
  const useRuns = scheduling?.useRuns ?? (() => undefined);
  const scheduled = useTasks(canSchedule);
  const tasks =
    !canSchedule || !scheduled || scheduled.isError
      ? []
      : (scheduled.data?.filter((task) =>
          task.resources?.some(
            (ref) => ref.provider === 'knowledge-subscription' && ref.id === plan?.id
          )
        ) ?? []);
  const task = tasks.find((item) => item.id === taskId) ?? tasks[0];
  const history = useRuns(task?.id);
  const runs =
    !task || !history || history.isError
      ? []
      : (history.data?.filter((run) => run.taskId === task.id) ?? []);
  const latest = runs.find(
    (run) => run.status === 'succeeded' && (run.agentExecutionId || run.sessionId)
  );
  const { user } = useAuth();
  const linked: { planId?: string; sessionId?: string; artifactId?: string } | undefined =
    location.state?.knowledgeBrief;
  const selectedBrief =
    plan &&
    linked?.planId === plan.id &&
    typeof linked.sessionId === 'string' &&
    typeof linked.artifactId === 'string'
      ? linked
      : undefined;
  const sessionId = selectedBrief?.sessionId ?? latest?.sessionId;
  const publication = useQuery({
    queryKey: [
      'knowledge-plan-brief',
      authSubjectId(user),
      plan?.id,
      sessionId,
      selectedBrief?.artifactId ?? latest?.id
    ],
    enabled: !!sessionId && !!plan,
    queryFn: ({ signal }) =>
      sessionId && plan
        ? planPublication(sessionId, plan.id, selectedBrief?.artifactId, signal)
        : null,
    gcTime: 0,
    retry: false
  });
  const newest = useQuery({
    queryKey: ['knowledge-plan-latest-brief', authSubjectId(user), plan?.id],
    enabled: !!plan && !selectedBrief,
    queryFn: ({ signal }) => (plan ? latestPlanPublication(plan.id, signal) : null),
    gcTime: 0,
    retry: false
  });
  const linkedPublication = publication.isError ? null : publication.data;
  const latestPublication = newest.isError ? null : newest.data;
  const published =
    linkedPublication && (!latestPublication || linkedPublication.time! >= latestPublication.time)
      ? linkedPublication
      : (latestPublication ?? linkedPublication);
  const brief = published?.document;
  const delivery:
    Pick<AutomationRun, 'id' | 'sessionId' | 'scheduledAt' | 'finishedAt'> | undefined = published
    ? {
        id: published.artifactId,
        sessionId: published.sessionId,
        scheduledAt: published.time ?? ''
      }
    : selectedBrief
      ? undefined
      : latest;
  const [videoError, setVideoError] = useState('');
  const pendingVideo = useRef<AbortController | null>(null);
  useEffect(() => () => pendingVideo.current?.abort(), [location.key, page, delivery?.id]);
  const details = capabilityHref(
    params,
    { knowledgeView: null, knowledgePlan: null },
    location.pathname
  );
  const close = () => setPage(undefined);
  const showSources = () => {
    setPage('sources');
  };
  const create = (values = selected) =>
    start(undefined, {
      name: '',
      focus: '',
      sources: values.filter((name) => directory.sources.includes(name))
    });
  const openSession = async (video?: { orientation: Mode; delivery?: string }) => {
    const orientation = video?.orientation;
    if (!plan) return;
    const prompt = copy('用「{{v0}}」生成本期简报。', { v0: plan.name });
    const create = copy(
      orientation === 'portrait'
        ? '再将这份简报制作成竖版视频。'
        : orientation === 'landscape'
          ? '再将这份简报制作成横版视频。'
          : '再将这份简报制作成视频。'
    );
    // Only the original session can resolve a delivered brief and its approved images.
    const existing = video?.delivery;
    if (existing && delivery?.sessionId !== existing) return;
    if (existing && published) {
      pendingVideo.current?.abort();
      const controller = new AbortController();
      pendingVideo.current = controller;
      try {
        const current = await currentBrief(published, controller.signal);
        if (controller.signal.aborted) return;
        if (!current) return setVideoError(copy('交付记录已更新'));
      } catch {
        if (!controller.signal.aborted) setVideoError(copy('无法确认最新简报，请重试。'));
        return;
      }
    }
    const request = copy(
      orientation === 'portrait'
        ? '将本会话最近交付的简报制作成竖版视频，保留配音、字幕和来源。'
        : orientation === 'landscape'
          ? '将本会话最近交付的简报制作成横版视频，保留配音、字幕和来源。'
          : '将本会话最近交付的简报制作成视频，保留配音、字幕和来源。'
    );
    go(existing ? '/session/' + encodeURIComponent(existing) : '/session', {
      state: {
        launchPrompt: existing ? request : video ? prompt + ' ' + create : prompt,
        sessionPlugins: [knowledgePlanSelection(plan.id)],
        sessionReturnTo: location.pathname + location.search
      }
    });
  };
  const session = (id: string) => (
    <Link
      to={'/session/' + encodeURIComponent(id)}
      state={{ sessionReturnTo: location.pathname + location.search }}
    >
      {copy('在会话中打开')}
      <Glyph name="open" />
    </Link>
  );
  return (
    <div className="knowledge-workspace knowledge-personal" data-standalone>
      <header className="knowledge-line">
        <div className="knowledge-inline">
          <Link to={details} state={location.state} aria-label={copy('返回插件详情')}>
            <Glyph name="back" />
          </Link>
          <Glyph name="book-brand" />
          <h1>{copy('KeeCo快内容生成')}</h1>
        </div>
        <BriefSearch />
        <Button type="primary" onClick={() => create()}>
          {copy('新建订阅')}
        </Button>
      </header>
      <div className="knowledge-columns">
        <article>
          <div className="knowledge-line">
            <div className="knowledge-inline">
              <h2>{plan?.name ?? copy('个人订阅')}</h2>
              <small className="personal-badge">{copy('个人生成')}</small>
            </div>
            {delivery?.sessionId && session(delivery.sessionId)}
          </div>
          {plan ? (
            <>
              <p className="brief-meta">
                {delivery
                  ? displayTime(delivery.finishedAt ?? delivery.scheduledAt)
                  : copy('暂无交付记录')}
                {brief?.sources.length
                  ? '　/　' + copy('{{v0}} 篇原文', { v0: brief.sources.length })
                  : null}
              </p>
              <div className="knowledge-brief knowledge-cover">
                <div>
                  <div className="knowledge-inline">
                    <Glyph name="code" />
                    {copy(brief ? '本期简报' : '订阅方案')}
                    {brief?.items[0]?.tag && '　/　' + brief.items[0].tag}
                  </div>
                  <h2>{brief?.title || plan.focus || plan.name}</h2>
                  <p>{brief?.deck || copy('回看最近 {{v0}} 天的公开报道。', { v0: plan.days })}</p>
                </div>
                <img src={personalCover} alt="" width="300" height="225" />
              </div>
              {brief ? (
                <PersonalBrief brief={brief} />
              ) : selectedBrief && !publication.isFetching ? (
                <StatusNotice tone="warning" actions={session(selectedBrief.sessionId!)}>
                  {copy('暂时无法读取简报')}
                </StatusNotice>
              ) : latest?.agentExecutionId ? (
                <BriefResult id={latest.agentExecutionId} />
              ) : (
                <>
                  <h3>{copy('内容来源')}</h3>
                  {plan.sources.map((name, i) => {
                    const custom = directory.customSources?.find((source) => source.name === name);
                    return (
                      <div className="knowledge-source-line" key={name}>
                        <b>{String(i + 1).padStart(2, '0')}</b>
                        {custom ? (
                          <a href={custom.listing} target="_blank" rel="noreferrer">
                            {name}
                          </a>
                        ) : (
                          name
                        )}
                      </div>
                    );
                  })}
                </>
              )}
              <footer className="knowledge-inline">
                <Button type="primary" onClick={() => openSession()}>
                  {copy('在会话中使用')}
                </Button>
                <Button
                  presentation="secondary-surface"
                  variant="outlined"
                  disabled={!!selectedBrief && publication.isLoading}
                  onClick={() => {
                    setVideoError('');
                    setPage('video');
                  }}
                >
                  {copy('制作视频')}
                </Button>
                <Button presentation="inline-link" type="link" onClick={showSources}>
                  {copy('查看来源')}
                  <Glyph name="chevron" />
                </Button>
              </footer>
            </>
          ) : (
            <>
              <p className="brief-meta">{copy('尚未保存订阅方案')}</p>
              <div className="knowledge-brief knowledge-cover">
                <div>
                  <div className="knowledge-inline">
                    <Glyph name="code" />
                    {copy('图文简报')}
                  </div>
                  <h2>{copy('新建个人订阅')}</h2>
                  <p>{copy('选择新闻来源和关注点，在会话中生成简报。')}</p>
                </div>
                <img src={personalCover} alt="" width="300" height="225" />
              </div>
              <section>
                <div className="knowledge-line">
                  <h3>{copy('公开来源')}</h3>
                  <Button type="link" onClick={showSources}>
                    {copy('管理来源')}
                    <Glyph name="manage" />
                  </Button>
                </div>
                <div className="knowledge-source-options">
                  {directory.sources.map((name) => {
                    const active = selected.includes(name);
                    return (
                      <Button
                        key={name}
                        type="text"
                        presentation="resource-filter"
                        aria-pressed={active}
                        disabled={!active && selected.length >= 12}
                        onClick={() =>
                          setSelected(
                            active
                              ? selected.filter((value) => value !== name)
                              : [...selected, name]
                          )
                        }
                      >
                        {name}
                      </Button>
                    );
                  })}
                  <Button type="link" onClick={showSources}>
                    {copy('添加来源')}
                  </Button>
                </div>
              </section>
              <footer className="knowledge-inline">
                <Button type="primary" onClick={() => create()}>
                  {copy('新建个人订阅')}
                </Button>
                <small>
                  {copy('已选择 {{v0}} 个来源，最多可选 12 个', { v0: selected.length })}
                </small>
              </footer>
            </>
          )}
        </article>
        <aside>
          <div className="knowledge-line">
            <h3>{copy('订阅方案')}</h3>
            <Button presentation="inline-link" type="link" onClick={plan ? showSources : sources}>
              {copy(plan ? '管理来源' : '配置来源')}
              <Glyph name="manage" />
            </Button>
          </div>
          {!plan && (
            <div className="knowledge-plan-summary">
              <div className="knowledge-inline">
                <Glyph name="book-summary" />
                <div>
                  <strong>{copy('个人订阅')}</strong>
                  <p>{copy('仅自己可见')}</p>
                </div>
              </div>
              <p>{copy('按主题和来源生成图文简报，也可继续制作视频。')}</p>
            </div>
          )}
          {plan && (
            <>
              {directory.plans.length > 1 && (
                <CatalogSelect
                  presentation="knowledge"
                  aria-label={copy('切换方案')}
                  value={plan.id}
                  onChange={select}
                  options={directory.plans.map(({ id, name }) => ({ label: name, value: id }))}
                />
              )}
              <div className="knowledge-plan-summary">
                <div className="knowledge-line">
                  <div className="knowledge-inline">
                    <Glyph name="book-summary" />
                    <div>
                      <strong>{plan.name}</strong>
                      <p>{copy('个人订阅 · 仅自己可见')}</p>
                    </div>
                  </div>
                  <IconButton
                    label={copy('编辑订阅方案')}
                    icon={<Glyph name="edit-plan" />}
                    onClick={() => start(plan)}
                  />
                </div>
                <p>{plan.focus || copy('个人订阅')}</p>
              </div>
              <dl className="knowledge-values">
                <dt>
                  <Glyph name="globe" />
                  {copy('内容来源')}
                </dt>
                <dd>
                  <Button presentation="inline-link" type="link" onClick={showSources}>
                    {copy('{{v0}} 个公开来源', { v0: plan.sources.length })}
                    <Glyph name="chevron" />
                  </Button>
                </dd>
                <dt>
                  <Glyph name="history" />
                  {copy('回看范围')}
                </dt>
                <dd>{copy('最近 {{v0}} 天', { v0: plan.days })}</dd>
                <dt>
                  <Glyph name="time" />
                  {copy('定时生成')}
                </dt>
                <dd>
                  <Button
                    presentation="inline-link"
                    type="link"
                    onClick={() => setPage('schedule')}
                  >
                    {task
                      ? task.enabled
                        ? scheduling?.frequency(task)
                        : copy('已暂停')
                      : copy('未设置')}
                    <Glyph name="chevron" />
                  </Button>
                </dd>
                <dt>
                  <Glyph name="session" />
                  {copy('交付会话')}
                </dt>
                <dd>
                  {delivery?.sessionId ? (
                    <Link to={'/session/' + encodeURIComponent(delivery.sessionId)}>
                      {plan.name}
                      <Glyph name="chevron" />
                    </Link>
                  ) : (
                    '—'
                  )}
                </dd>
              </dl>
              <Button variant="outlined" onClick={() => setPage('schedule')}>
                {copy('管理订阅计划')}
              </Button>
            </>
          )}
          <LinkeeCard directory={directory} />
          <div className="personal-privacy knowledge-inline">
            <Glyph name="private" />
            {copy('你的个人方案不会同步给灵玑。')}
            <Link to={details} state={location.state}>
              {copy('插件设置')}
            </Link>
          </div>
        </aside>
      </div>
      <KnowledgeBriefHistory planId={plan?.id} />
      {page === 'sources' && (
        <KnowledgeSources
          plan={plan ?? { name: copy('新建个人订阅'), sources: selected }}
          directory={directory}
          saveSources={
            plan
              ? saveSources
              : async (values) => {
                  setSelected(values);
                  create(values);
                  return true;
                }
          }
          saving={saving}
          error={error}
          close={close}
          manage={() => {
            close();
            sources();
          }}
        />
      )}
      {page === 'schedule' && plan && (
        <Drawer
          open
          title={copy('订阅计划')}
          rootClassName="knowledge-overlay brief-drawer knowledge-schedule"
          closable={{ placement: 'end', closeIcon: <Glyph name="close" /> }}
          classNames={{
            mask: 'brief-mask',
            header: 'brief-heading',
            body: 'brief-content',
            title: 'brief-title',
            footer: 'brief-actions'
          }}
          overlaySize="standard"
          onClose={close}
          footer={
            <div className="knowledge-inline">
              <Button onClick={showSources}>{copy('管理来源')}</Button>
              <Button type="primary" onClick={close}>
                {copy('查看简报')}
              </Button>
            </div>
          }
        >
          <div className="knowledge-schedule-content">
            <p>
              {plan.name}
              {'　/　'}
              {copy('个人订阅')}
            </p>
            {tasks.length > 1 && (
              <CatalogSelect
                presentation="knowledge"
                aria-label={copy('定时任务')}
                value={task?.id}
                onChange={setTaskId}
                options={tasks.map((item) => ({ label: item.name, value: item.id }))}
              />
            )}
            {!canSchedule || !scheduled || !history ? (
              <StatusNotice tone="warning">{copy('当前方案暂不可用于定时任务。')}</StatusNotice>
            ) : scheduled.isError ? (
              <StatusNotice
                tone="warning"
                actions={<Button onClick={() => void scheduled.refetch()}>{copy('重试')}</Button>}
              >
                {copy('暂时无法读取定时任务')}
              </StatusNotice>
            ) : scheduled.isLoading ? (
              <p>{copy('加载中')}</p>
            ) : task ? (
              <ScheduleDetails
                plan={plan}
                task={task}
                runs={runs}
                publication={published}
                sources={showSources}
                edit={() => {
                  close();
                  start(plan);
                }}
              >
                {history.isError ? (
                  <Button onClick={() => void history.refetch()}>{copy('重试')}</Button>
                ) : history.isLoading ? (
                  <p role="status">{copy('加载中')}</p>
                ) : !runs.length ? (
                  <p>{copy('暂无交付记录')}</p>
                ) : null}
              </ScheduleDetails>
            ) : (
              <ScheduleDraft plan={plan} close={close} preference={initialSchedule} />
            )}
            <ScheduleNote />
          </div>
        </Drawer>
      )}
      {page === 'video' && plan && (
        <VideoComposer
          plan={plan}
          latest={delivery}
          brief={brief}
          error={videoError}
          available={directory.videoAvailable}
          details={details}
          openSession={openSession}
          close={close}
        />
      )}
    </div>
  );
}

function VideoComposer({
  plan,
  latest,
  brief,
  error,
  available,
  details,
  close,
  openSession
}: {
  plan: Pick<SubscriptionPlan, 'name' | 'orientation' | 'focus' | 'sources'>;
  latest: Pick<AutomationRun, 'id' | 'sessionId' | 'scheduledAt' | 'finishedAt'> | undefined;
  error?: string;
  brief?: PluginDeliveryDocument | undefined;
  available: boolean;
  details: string;
  close(): void;
  openSession(video: { orientation: Mode; delivery?: string }): void;
}) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [orientation, setOrientation] = useState(plan.orientation);
  const [delivery, setDelivery] = useState(latest?.sessionId ? latest.id : undefined);
  const changed = !!delivery && (!latest?.sessionId || latest.id !== delivery);
  const current = delivery && !changed ? latest : undefined;
  const preview = current && brief;
  const title = preview?.title ?? (plan.focus || plan.name);
  const deliveredAt = current?.finishedAt ?? current?.scheduledAt;
  const date =
    deliveredAt && Number.isFinite(Date.parse(deliveredAt)) ? new Date(deliveredAt) : undefined;
  const narration = useQuery({
    queryKey: ['knowledge-video-narration', authSubjectId(user)],
    enabled: available && isLocalOwner(user),
    retry: false,
    queryFn: async ({ signal }) => {
      const [prefs, defaults] = await Promise.all([
        apiGet<SpeechPrefs | null>('/api/v1/knowledge-subscription/speech-prefs', { signal }),
        apiGet<{ provider: string; voice: string; modelId: string; macSupported: boolean }>(
          '/api/v1/knowledge-subscription/speech-defaults',
          { signal }
        )
      ]);
      const provider = prefs?.provider || defaults.provider || 'macos-speech';
      if (provider === 'macos-speech')
        return defaults.macSupported && (!prefs || prefs.voice) ? copy('中文 · 系统语音') : null;
      const voice = prefs?.voice ?? defaults.voice;
      if (!(prefs?.modelId ?? defaults.modelId) || (prefs && (!prefs.verified || !voice)))
        return null;
      return voice || copy('语音合成模型');
    }
  });
  const waiting = available && narration.isFetching;
  const ready =
    isLocalOwner(user) && available && !waiting && !narration.isError && !!narration.data;
  const chevron = <img alt="" src={videoExpand} />;
  const settings = (
    <Link to={details} state={location.state}>
      {copy('本机运行配置')}
    </Link>
  );
  return (
    <Modal
      open
      rootClassName="knowledge-overlay knowledge-video"
      classNames={{
        header: 'knowledge-video-header',
        title: 'knowledge-video-title',
        close: 'knowledge-video-close',
        container: 'knowledge-video-container',
        mask: 'knowledge-video-mask',
        footer: 'knowledge-video-actions'
      }}
      overlaySize="prompt"
      title={copy('制作视频')}
      closeIcon={<img src={videoClose} alt="" />}
      onCancel={close}
      footer={
        <>
          <Button presentation="catalog-footer-secondary" onClick={close}>
            {copy('取消')}
          </Button>
          <Button
            presentation="catalog-footer-primary"
            type="primary"
            disabled={!ready || changed}
            onClick={() =>
              openSession({
                orientation,
                ...(current?.sessionId && { delivery: current.sessionId })
              })
            }
          >
            {copy('带到会话制作')}
          </Button>
        </>
      }
    >
      {error && <StatusNotice tone="warning">{error}</StatusNotice>}
      <div className="knowledge-video-summary">
        <span title={plan.name}>{plan.name}</span>
        {date && (
          <span>
            / {date.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' })}
          </span>
        )}
        <span>·</span>
        {latest?.sessionId || delivery ? (
          <CatalogSelect
            presentation="knowledge"
            aria-label={copy('制作内容')}
            variant="borderless"
            suffixIcon={chevron}
            value={delivery ?? 'new'}
            onChange={(value) => setDelivery(value === 'new' ? undefined : value)}
            options={[
              ...(changed && delivery
                ? [{ value: delivery, label: copy('交付记录已更新'), disabled: true }]
                : []),
              ...(latest?.sessionId ? [{ value: latest.id, label: copy('使用已交付的简报') }] : []),
              { value: 'new', label: copy('在新会话中生成简报') }
            ]}
          />
        ) : (
          <span>{copy('在新会话中生成简报')}</span>
        )}
      </div>
      <div className="knowledge-video-panel">
        <div className="knowledge-video-preview" data-mode={orientation}>
          <div className="knowledge-video-cover">
            <div>
              <span>
                {plan.name}
                {date && '　/　' + (date.getMonth() + 1) + '.' + date.getDate()}
              </span>
              <strong title={title}>{title}</strong>
            </div>
            <img alt="" src={personalCover} width="226" height="166" />
          </div>
          <div className="knowledge-video-caption">
            <img alt="" src={videoCamera} />
            <span>{copy('片头预览')}</span>
            <span>
              {preview
                ? copy('{{v0}} 段内容 · 含片尾来源', { v0: preview.items.length })
                : copy('{{v0}} 个来源 · 含片尾署名', { v0: plan.sources.length })}
            </span>
          </div>
        </div>
        <div className="knowledge-video-options">
          <label>
            {copy('画幅')}
            <CatalogSelect
              presentation="knowledge"
              value={orientation}
              aria-label={copy('画幅')}
              onChange={setOrientation}
              suffixIcon={chevron}
              options={[
                ...(plan.orientation === 'follow'
                  ? [{ value: 'follow' as const, label: copy('跟随全局设置') }]
                  : []),
                { value: 'landscape', label: copy('横版 16:9') },
                { value: 'portrait', label: copy('竖版 9:16') }
              ]}
            />
          </label>
          <label>
            {copy('配音')}
            <CatalogSelect
              presentation="knowledge"
              aria-label={copy('配音')}
              value="current"
              suffixIcon={chevron}
              disabled={!available || waiting}
              loading={waiting}
              onChange={(value) => {
                if (value === 'settings') navigate(details, { state: location.state });
              }}
              options={[
                {
                  value: 'current',
                  label: waiting ? copy('加载中') : ready ? narration.data : copy('配音未就绪')
                },
                { value: 'settings', label: copy('更改配音设置') }
              ]}
            />
          </label>
        </div>
        <div className="knowledge-video-state">
          <img alt="" src={videoCheck} />
          <span>{copy('自动生成字幕')}</span>
          <span data-ready={ready}>
            {copy(waiting ? '加载中' : ready ? '本机已就绪' : '本机未就绪')}
          </span>
        </div>
        {changed ? (
          <StatusNotice tone="warning">{copy('交付记录已更新，请重新选择制作内容。')}</StatusNotice>
        ) : !available ? (
          <StatusNotice tone="warning">
            {copy('视频服务暂不可用，请先检查本机运行配置。')}
            {settings}
          </StatusNotice>
        ) : narration.isError ? (
          <StatusNotice
            tone="error"
            actions={<Button onClick={() => void narration.refetch()}>{copy('重试')}</Button>}
          >
            {copy('配音设置读取失败')}
          </StatusNotice>
        ) : !ready && !waiting ? (
          <StatusNotice tone="warning">
            {copy('请先在插件设置中选择并验证配音。')}
            {settings}
          </StatusNotice>
        ) : (
          <StatusNotice tone="info" icon={<img alt="" src={videoInfo} />}>
            {copy(
              delivery
                ? '视频在本机制作。将在会话中确认本次操作，完成后可以直接播放或下载。'
                : '在新会话中确认后，先按此方案生成简报，再在本机制作视频。完成后可以直接播放或下载。'
            )}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}

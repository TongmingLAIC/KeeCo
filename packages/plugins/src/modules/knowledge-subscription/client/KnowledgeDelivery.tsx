import { useState, useEffect, useRef, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { BriefGlyph as Glyph } from './BriefGlyph';
import type { PluginDeliveryDocument, SubscriptionPlan } from '@keeco/contracts';
import { Button, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { currentBrief, type Delivery } from './deliveredBrief';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { useKnowledgePlans } from './KnowledgeSubscriptionPlans';
import { VideoComposer } from './KnowledgeWorkspace';
import './KnowledgeDelivery.css';

const cover = new URL('./personal-brief.webp', import.meta.url).href;
const plugin =
  marketPluginsPath + '?plugin=' + encodeURIComponent('@keeco/plugins/knowledge-subscription');
export function KnowledgeDelivery({
  delivery,
  document,
  controls,
  downloads,
  citations,
  children
}: {
  delivery: Delivery;
  document: PluginDeliveryDocument;
  controls: ReactNode;
  downloads: ReactNode;
  citations: ReactNode;
  children: ReactNode;
}) {
  const directory = useKnowledgePlans();
  const navigate = useNavigate();
  const location = useLocation();
  const plan = directory.data?.plans.find((row) => row.id === delivery.planId);
  const [showSources, setSources] = useState(false);
  const [video, setVideo] = useState(false);
  const [checking, setChecking] = useState(false);
  const check = useRef<AbortController | null>(null);
  useEffect(
    () => () => check.current?.abort(),
    [delivery.artifactId, delivery.archived, location.key]
  );
  const [error, setError] = useState('');
  const date = delivery.time ? new Date(delivery.time) : undefined;
  const valid = date && Number.isFinite(date.getTime()) ? date : undefined;
  const plans = plugin + '&knowledgeView=plans';
  const submit = async (orientation: SubscriptionPlan['orientation']) => {
    if (checking || delivery.archived) return;
    const controller = new AbortController();
    check.current = controller;
    setChecking(true);
    setVideo(false);
    setError('');
    try {
      const current = await currentBrief(delivery, controller.signal);
      if (controller.signal.aborted) return;
      if (!current) {
        setError(copy('请在本会话最新交付的简报上制作视频。'));
        return;
      }
      const launchPrompt = copy(
        orientation === 'portrait'
          ? '将本会话最近交付的简报制作成竖版视频，保留配音、字幕和来源。'
          : orientation === 'landscape'
            ? '将本会话最近交付的简报制作成横版视频，保留配音、字幕和来源。'
            : '将本会话最近交付的简报制作成视频，保留配音、字幕和来源。'
      );
      navigate(location.pathname + location.search, {
        state: {
          launchPrompt,
          sessionPlugins: [
            {
              cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' },
              operations: ['knowledge.video'],
              ...(plan && { config: { planId: plan.id } })
            }
          ],
          sessionReturnTo: location.state?.sessionReturnTo
        }
      });
    } catch {
      if (!controller.signal.aborted) setError(copy('无法确认最新简报，请重试。'));
    } finally {
      setChecking(false);
    }
  };
  return (
    <>
      <div className="knowledge-delivery">
        <header className="brief-byline">
          <Glyph name="book-small" />
          <strong>{copy('KeeCo快内容生成')}</strong>
          {valid && (
            <time dateTime={delivery.time}>
              {valid.toLocaleTimeString(interfaceLocale(), {
                hour: '2-digit',
                minute: '2-digit',
                hour12: false
              })}
            </time>
          )}
          {plan && (
            <Link
              to={plans + '&knowledgePlan=' + encodeURIComponent(plan.id)}
              state={
                delivery.archived
                  ? undefined
                  : {
                      knowledgeBrief: {
                        sessionId: delivery.sessionId,
                        planId: plan.id,
                        artifactId: delivery.artifactId
                      }
                    }
              }
            >
              {copy('查看方案')}
              <Glyph name="chevron" />
            </Link>
          )}
        </header>
        <div className="brief-publication">
          <div className="brief-name">
            <strong>{plan?.name ?? copy('图文简报')}</strong>
            <span>
              {[
                document.date?.slice(0, 10) ||
                  valid?.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' }),
                document.items.length
                  ? copy('{{v0}} 条', { v0: document.items.length })
                  : undefined,
                document.sources.length
                  ? copy('{{v0}} 篇原文', { v0: document.sources.length })
                  : undefined
              ]
                .filter(Boolean)
                .join('　·　')}
            </span>
          </div>
          <div className="brief-banner">
            <div>
              <h3>{document.title}</h3>
              {document.deck && <p>{document.deck}</p>}
            </div>
            <img src={cover} width="142" height="106" alt="" />
          </div>
          {children}
          <footer>
            {downloads && (
              <span>
                <Glyph name="download" />
                {downloads}
              </span>
            )}
            <Button
              type="link"
              inline
              icon={<Glyph name="source" />}
              aria-expanded={showSources}
              onClick={() => setSources(!showSources)}
            >
              {copy(showSources ? '收起来源' : '查看来源')}
            </Button>
            {!delivery.archived && (
              <Button
                presentation="secondary-surface"
                className="brief-make-video"
                disabled={!directory.data || directory.isError || checking}
                loading={checking}
                onClick={() => setVideo(true)}
              >
                {copy('制作视频')}
              </Button>
            )}
          </footer>
          {showSources && <div className="brief-references">{citations}</div>}
          {error && <StatusNotice tone="warning">{error}</StatusNotice>}
          {directory.isError && !delivery.archived && (
            <StatusNotice
              tone="warning"
              actions={<Button onClick={() => void directory.refetch()}>{copy('重试')}</Button>}
            >
              {copy('暂时无法读取订阅方案')}
            </StatusNotice>
          )}
        </div>
        <div className="brief-after">
          {controls}
          <Link to={plans}>
            {copy('返回快内容生成')}
            <Glyph name="return" />
          </Link>
        </div>
      </div>
      {video && (
        <VideoComposer
          fixedBrief
          latest={{
            id: delivery.artifactId,
            sessionId: delivery.sessionId,
            scheduledAt: delivery.time ?? ''
          }}
          plan={{
            name: plan?.name ?? copy('图文简报'),
            orientation: plan?.orientation ?? 'follow',
            sources: document.sources.map((s) => s.id),
            focus: document.title
          }}
          details={plugin}
          available={directory.data?.videoAvailable === true}
          close={() => setVideo(false)}
          openSession={({ orientation }) => void submit(orientation)}
        />
      )}
    </>
  );
}

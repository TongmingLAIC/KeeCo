import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  linkeeIssueSchema,
  type LinkeeIssue,
  type LinkeeBriefing,
  type SubscriptionPlanDirectory
} from '@keeco/contracts';
import { Button, Drawer, Modal, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { BriefGlyph as Glyph } from './BriefGlyph';
import './LinkeeBrief.css';

const art = new URL('./linkee-brief.webp', import.meta.url).href;
type Issue = LinkeeIssue;
type Directory = SubscriptionPlanDirectory &
  Partial<Omit<LinkeeBriefing, 'linkeeBrief'>> & { linkeeBrief?: unknown };
const marks = ['pick', 'collect', 'verify', 'write', 'compose'] as const;
export function BriefSearch() {
  return (
    <Button
      type="text"
      presentation="brief-search"
      className="brief-search"
      aria-label={copy('搜索工作空间')}
      onClick={() => window.dispatchEvent(new Event('keeco:open-search'))}
    >
      <Glyph name="find" />
      {copy('搜索工作空间')}
      <kbd>⌘ K</kbd>
    </Button>
  );
}
function Brand() {
  return (
    <span className="brief-mark">
      <img alt="" src={new URL('./briefing/mark.png', import.meta.url).href} />
    </span>
  );
}

// A host without an editorial feed still has a personal subscription directory.
// Only an issue from the authenticated directory can be attributed to Linkee.
export function readIssue(directory: Directory) {
  return linkeeIssueSchema.safeParse(directory.linkeeBrief).data;
}

export function issueDraft(issue: Issue, available: string[]) {
  return {
    name: issue.topic,
    focus: issue.title,
    sources: [
      ...new Set(
        issue.articles.map((article) => article.source).filter((value) => available.includes(value))
      )
    ].slice(0, 12)
  };
}

function useViewLink(value: 'linkee' | 'plans') {
  const location = useLocation();
  const [params] = useSearchParams();
  return {
    to: capabilityHref(params, { knowledgeView: value }, location.pathname),
    state: location.state
  };
}

function published(issue: Issue) {
  const value = issue.publishedAt ?? issue.periodEnd;
  if (!value) return '';
  // A publisher's calendar day is independent of the reader's time zone.
  const zone = issue.publishedAt ? {} : { timeZone: 'UTC' };
  const date = new Date(value);
  return [
    date.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric', ...zone }),
    date.toLocaleDateString(interfaceLocale(), { weekday: 'long', ...zone })
  ].join('　·　');
}

export function LinkeeCard({ directory }: { directory: Directory }) {
  const issue = readIssue(directory);
  const link = useViewLink('linkee');
  return (
    <section className="knowledge-linkee-card">
      <div className="knowledge-line">
        <h3>{copy('灵玑快报')}</h3>
        <Link {...link}>
          {copy(issue ? '查看本期' : '查看快报')}
          <Glyph name="open" />
        </Link>
      </div>
      <Link {...link} className="knowledge-inline">
        <img src={art} width={114} height={88} alt="" />
        <div>
          <small>
            {copy('灵玑早报')}
            {issue?.publishedAt &&
              '　·　' +
                new Date(issue.publishedAt).toLocaleTimeString(interfaceLocale(), {
                  timeStyle: 'short'
                })}
          </small>
          <strong>
            {issue?.title ?? copy(directory.unavailable ? '暂时无法读取快报' : '暂无可读期次')}
          </strong>
        </div>
      </Link>
    </section>
  );
}

function IssueLinks({ issue, compact = false }: { issue: Issue; compact?: boolean }) {
  return (
    <ol className="knowledge-articles" data-compact={compact || undefined}>
      {issue.articles.map((article, index) => (
        <li key={index}>
          <a href={article.url} target="_blank" rel="noopener noreferrer">
            {compact && <Glyph name="source" />}
            <span>
              {compact && <strong>{article.source}</strong>}
              {article.title}
            </span>
            <Glyph name={compact ? 'open' : 'external'} />
          </a>
          {!compact && (
            <>
              <p>{article.description}</p>
              <a
                href={article.url}
                target="_blank"
                rel="noopener noreferrer"
                className="brief-source"
              >
                <Glyph name="link" />
                {article.source} <span>·</span> {new URL(article.url).hostname}
              </a>
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

export function LinkeeBrief({
  directory,
  create,
  refresh,
  busy,
  updateDelivery
}: {
  directory: Directory;
  create(draft?: ReturnType<typeof issueDraft>): void;
  refresh(): void;
  busy: boolean;
  updateDelivery?: (receiving: boolean) => Promise<void>;
}) {
  const plans = useViewLink('plans');
  const [dialog, show] = useState<'records' | 'delivery'>();
  const [saving, save] = useState(false);
  const [error, fail] = useState(false);
  const close = () => {
    if (!saving) {
      show(undefined);
      fail(false);
    }
  };
  const issue = readIssue(directory);
  const active = Boolean(directory.receiving);
  const title = copy(active ? '取消订阅' : '订阅到会话');
  const openDraft = () => {
    close();
    create(issue ? issueDraft(issue, directory.sources) : undefined);
  };
  const custom = (
    <Button type="primary" onClick={openDraft}>
      {copy(issue ? '按这个主题订阅' : '新建个人订阅')}
    </Button>
  );
  const empty = busy
    ? copy('正在读取快报')
    : directory.unavailable
      ? copy('暂时无法读取快报，请稍后重试。')
      : directory.linkeeBrief == null
        ? copy('社区发布新一期后，原文和来源将在这里展示。')
        : copy('本期内容不完整，暂时无法显示。');
  const recordButton = (label: string) =>
    issue && (
      <Button type="link" onClick={() => show('records')}>
        {copy(label)}
        <Glyph name={label === '查看记录' ? 'more' : 'chevron'} />
      </Button>
    );
  const toggle = async () => {
    if (!updateDelivery || saving) return;
    save(true);
    fail(false);
    try {
      await updateDelivery(!active);
      show(undefined);
    } catch {
      fail(true);
    } finally {
      save(false);
    }
  };
  const meta =
    issue &&
    [
      published(issue),
      issue.number && copy('第 {{v0}} 期', { v0: issue.number }),
      copy('全体 KeeCo 用户可读')
    ]
      .filter(Boolean)
      .join('　/　');
  const summary =
    issue &&
    ([
      [
        'sources',
        copy('内容来源'),
        copy('{{count}} 个来源', {
          count: new Set(issue.articles.map((article) => article.source)).size
        })
      ],
      ['check', copy('本期原文'), copy('{{count}} 篇原文', { count: issue.articles.length })],
      ['edit', copy('发布状态'), copy('已发布')]
    ] as const);
  return (
    <div className="knowledge-workspace knowledge-linkee" data-standalone>
      <header className="knowledge-line">
        <div className="knowledge-inline">
          <Link {...plans} aria-label={copy('返回个人方案')}>
            <Glyph name="back" />
          </Link>
          <Brand />
          <h1>{copy('灵玑快报')}</h1>
        </div>
        <BriefSearch />
        <Button type="primary" onClick={() => create()}>
          {copy('定制我的快报')}
        </Button>
      </header>
      <div className="knowledge-columns">
        <article>
          <div className="knowledge-line">
            <div className="knowledge-inline">
              <h2>{copy('灵玑早报')}</h2>
              {issue && <small className="brief-badge">{copy('灵玑发布')}</small>}
            </div>
            {recordButton('本期制作记录')}
          </div>
          {issue && <p className="brief-meta">{meta}</p>}
          <div className="knowledge-brief knowledge-cover">
            <div>
              <div className="knowledge-inline">
                <Glyph name="sparkles" />
                {issue ? copy('本期焦点') + '　/　' + issue.topic : copy('灵玑快报')}
              </div>
              <h2>
                {issue?.title ?? copy(directory.unavailable ? '暂时无法读取快报' : '暂无可读期次')}
              </h2>
              <p>{issue?.summary ?? empty}</p>
            </div>
            <img alt="" width={300} height={225} src={art} />
          </div>
          {issue ? (
            <section>
              <div className="knowledge-line">
                <h3>{copy('本期内容')}</h3>
                <small>{copy('点击标题查看原文')}</small>
              </div>
              <IssueLinks issue={issue} />
            </section>
          ) : (
            <Button className="knowledge-refresh" loading={busy} onClick={refresh}>
              {copy('刷新')}
            </Button>
          )}
          <footer className="knowledge-inline">
            {custom}
            <span className="knowledge-inline">
              <Glyph name="book" />
              {copy('用自己的来源和关注点生成')}
            </span>
            {recordButton('查看生成过程')}
          </footer>
        </article>
        <aside>
          <h3>{copy('接收快报')}</h3>
          <div className="knowledge-plan-summary">
            <div className="knowledge-inline">
              <Brand />
              <div>
                <strong>{copy('灵玑早报')}</strong>
                <p>{copy(active ? '已订阅到会话' : '灵玑统一发布')}</p>
              </div>
            </div>
            <p>
              {copy(
                directory.paused
                  ? '投递已暂停，请核对会话权限或重新订阅。'
                  : active
                    ? '本机运行时检查新一期，自动送到你的快报会话。'
                    : '订阅后，每当灵玑发布新一期快报，KeeCo 就会将它送到你的个人会话。'
              )}
            </p>
          </div>
          {directory.sessionId && (
            <Link
              className="brief-session"
              to={'/session/' + encodeURIComponent(directory.sessionId)}
            >
              {copy('在会话中打开')}
            </Link>
          )}
          <Button
            type={active ? 'default' : 'primary'}
            disabled={busy && !active}
            onClick={() => show('delivery')}
          >
            {title}
          </Button>
          {issue && (
            <div className="knowledge-line">
              <h3>{copy('本期制作')}</h3>
              {recordButton('查看记录')}
            </div>
          )}
          {summary ? (
            <ul className="knowledge-record-summary">
              {summary.map(([icon, label, value]) => (
                <li key={icon}>
                  <span className="brief-icon">
                    <Glyph name={icon} />
                  </span>
                  {label}
                  <small>{value}</small>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="knowledge-customize">
            <strong className="knowledge-inline">
              <Glyph name="personal" />
              {copy('KeeCo快内容生成')}
            </strong>
            <p>{copy('换成自己的主题、来源和时间，生成只给你看的版本。')}</p>
            <Link {...plans}>{copy('打开个人方案')}</Link>
          </div>
        </aside>
      </div>
      {dialog === 'records' && (
        <Drawer
          open
          rootClassName="knowledge-overlay brief-drawer"
          title={copy('本期制作记录')}
          overlaySize="standard"
          closable={{ placement: 'end', closeIcon: <Glyph name="close" /> }}
          classNames={{
            mask: 'brief-mask',
            header: 'brief-heading',
            body: 'brief-content',
            title: 'brief-title',
            footer: 'brief-actions'
          }}
          onClose={close}
          footer={
            <div className="knowledge-inline">
              <Button onClick={close}>{copy('返回快报')}</Button>
              {custom}
            </div>
          }
        >
          <div className="knowledge-form">
            {issue && (
              <p>
                {[
                  copy('灵玑早报'),
                  issue.number && copy('第 {{v0}} 期', { v0: issue.number }),
                  issue.publishedAt
                    ? new Date(issue.publishedAt).toLocaleString(interfaceLocale(), {
                        month: 'long',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                      })
                    : published(issue),
                  copy('已发布')
                ]
                  .filter(Boolean)
                  .join('　·　')}
              </p>
            )}
            <div className="knowledge-inline knowledge-plan-summary">
              <Brand />
              <div>
                <strong>{issue?.title ?? copy('暂无制作记录')}</strong>
                <p>{issue ? copy('灵玑统一发布，所有用户收到同一版本。') : empty}</p>
              </div>
            </div>
            {issue?.production?.length ? (
              <ol className="knowledge-production">
                {issue.production.map((entry, index) => (
                  <li key={index}>
                    <span className="brief-icon">
                      <Glyph name={marks[index] ?? 'compose'} />
                    </span>
                    <div className="knowledge-line">
                      <strong className="knowledge-inline">
                        {entry.agent}
                        <Glyph name="done" />
                      </strong>
                      <time dateTime={entry.completedAt}>
                        {new Date(entry.completedAt).toLocaleTimeString(interfaceLocale(), {
                          timeStyle: 'short'
                        })}
                      </time>
                    </div>
                    <p>{entry.description}</p>
                  </li>
                ))}
              </ol>
            ) : (
              issue && <p>{copy('本期未公开采编步骤，可通过下方原文核对来源。')}</p>
            )}
            <div className="knowledge-line">
              <h3>{copy('本期原文')}</h3>
              {issue && <small>{copy('{{count}} 篇', { count: issue.articles.length })}</small>}
            </div>
            {issue ? (
              <IssueLinks issue={issue} compact />
            ) : (
              <StatusNotice tone="neutral">{copy('暂无可核验的原文')}</StatusNotice>
            )}
          </div>
        </Drawer>
      )}
      {dialog === 'delivery' && (
        <Modal
          open
          rootClassName="knowledge-overlay"
          overlaySize="compact"
          title={title}
          onCancel={close}
          footer={
            <>
              <Button disabled={saving} onClick={close}>
                {copy('返回快报')}
              </Button>
              {updateDelivery ? (
                <Button type="primary" loading={saving} onClick={toggle}>
                  {copy(active ? '确认退订' : '确认订阅')}
                </Button>
              ) : (
                custom
              )}
            </>
          }
        >
          <div className="knowledge-form">
            <p>
              {copy(
                !updateDelivery
                  ? '当前工作区暂不支持自动投递灵玑快报。'
                  : active
                    ? '停止接收新一期快报。已送达的会话内容会保留。'
                    : '首次收到快报时，将新建「灵玑快报」个人会话。本机运行期间每 15 分钟检查最新一期，不会上传个人方案。'
              )}
            </p>
            {error && (
              <StatusNotice tone="error">
                {copy('未能更新订阅，请检查插件和会话权限后重试。')}
              </StatusNotice>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

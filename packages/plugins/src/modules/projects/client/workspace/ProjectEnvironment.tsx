import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  isRetryablePollError,
  keepUnchangedJson,
  useIdlePoll
} from '@keeco/shared/hooks/useIdlePoll';
import type { ProjectEnvironmentCache, ProjectEnvironmentReview } from '@keeco/contracts';
import { Button, TextInput } from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { Download, Package, RefreshCw, Square, Trash2 } from 'lucide-react';
import { createClientIdempotencyKey } from '@keeco/shared/api';
import {
  cancelProjectEnvironment,
  clearProjectEnvironmentCache,
  getProjectEnvironment,
  getProjectEnvironmentCache,
  prepareProjectEnvironment
} from '@keeco/plugins/projects/client/projectApi';
import './ProjectEnvironment.css';
import { formatEnvironmentBytes as bytes } from './environment-bytes';
import { formatDateTime } from '@keeco/shared/dateTime';

const message = (error: unknown) =>
  error instanceof Error ? error.message : interfaceCopy('操作失败，请重试。');
function state(review?: ProjectEnvironmentReview) {
  if (!review?.record || review.record.status === 'cleared') return interfaceCopy('未准备');
  if (review.record.status === 'preparing') return interfaceCopy('准备中');
  if (!review.current) return interfaceCopy('依赖已变化');
  return {
    prepared: interfaceCopy('已就绪'),
    failed: interfaceCopy('准备失败'),
    interrupted: interfaceCopy('已中断')
  }[review.record.status];
}
export function ProjectEnvironment({ projectId }: { projectId: string }) {
  useInterfaceLanguage();
  return <EnvironmentView key={projectId} projectId={projectId} />;
}
function EnvironmentView({ projectId }: { projectId: string }) {
  useInterfaceLanguage();
  const rootId = useId();
  const [root, setRoot] = useState('');
  const [inputRoot, setInputRoot] = useState('');
  const [review, setReview] = useState<ProjectEnvironmentReview>();
  const [cache, setCache] = useState<ProjectEnvironmentCache>();
  const reviewRef = useRef(review);
  reviewRef.current = review;
  const cacheRef = useRef(cache);
  cacheRef.current = cache;
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const working = useRef(false);
  const command = useRef({ binding: '', key: '' });
  const readEnvironment = useCallback(
    async (signal: AbortSignal, throwOnFailure: boolean) => {
      const [environment, usage] = await Promise.allSettled([
        getProjectEnvironment(projectId, root, signal),
        getProjectEnvironmentCache(projectId, signal)
      ]);
      if (signal.aborted) return { changed: false, preparing: false };
      const previousReview = reviewRef.current;
      const previousCache = cacheRef.current;
      const failure =
        environment.status === 'rejected'
          ? environment.reason
          : usage.status === 'rejected'
            ? usage.reason
            : undefined;
      const keepOnRetryableFailure =
        throwOnFailure && failure !== undefined && isRetryablePollError(failure);
      const nextReview =
        environment.status === 'fulfilled'
          ? previousReview
            ? keepUnchangedJson(previousReview, environment.value)
            : environment.value
          : keepOnRetryableFailure
            ? previousReview
            : undefined;
      const nextCache =
        usage.status === 'fulfilled'
          ? previousCache
            ? keepUnchangedJson(previousCache, usage.value)
            : usage.value
          : keepOnRetryableFailure
            ? previousCache
            : undefined;
      reviewRef.current = nextReview;
      cacheRef.current = nextCache;
      setReview(nextReview);
      setCache(nextCache);
      setError(failure !== undefined ? message(failure) : '');
      setLoading(false);
      if (
        environment.status === 'fulfilled' &&
        environment.value.record &&
        environment.value.record.status !== 'preparing'
      )
        setNotice((value) =>
          value.startsWith(interfaceCopy('已开始准备')) ||
          value.startsWith(interfaceCopy('已请求取消'))
            ? ''
            : value
        );
      if (throwOnFailure && failure !== undefined) throw failure;
      const preparing = Boolean(
        (usage.status === 'fulfilled' && usage.value.preparing.length) ||
        (environment.status === 'fulfilled' && environment.value.record?.status === 'preparing')
      );
      return {
        changed: nextReview !== previousReview || nextCache !== previousCache,
        preparing
      };
    },
    [projectId, root]
  );
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    reviewRef.current = undefined;
    setReview(undefined);
    void readEnvironment(controller.signal, false);
    return () => {
      controller.abort();
    };
  }, [projectId, root, reload, readEnvironment]);
  const isPreparing = Boolean(cache?.preparing.length || review?.record?.status === 'preparing');
  useIdlePoll({
    enabled: isPreparing,
    immediate: false,
    resetKey: `${projectId}:${root}:${reload}`,
    intervalMs: 2000,
    idleIntervalsMs: [2000, 4000, 8000],
    maxErrorIntervalMs: 16000,
    shouldRetryError: isRetryablePollError,
    poll: async ({ signal }) => {
      const outcome = await readEnvironment(signal, true);
      if (!outcome.preparing) return 'stop';
      return outcome.changed ? 'active' : 'idle';
    }
  });
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setReload((value) => value + 1);
    };
    window.addEventListener('keeco-project-files-changed', changed);
    return () => window.removeEventListener('keeco-project-files-changed', changed);
  }, [projectId]);
  async function act(operation: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      await operation();
    } catch (error) {
      setActionError(message(error));
      throw error;
    } finally {
      working.current = false;
      setBusy(false);
      setReload((value) => value + 1);
    }
  }
  // Independent reads can straddle completion. A terminal observation supersedes
  // an earlier preparing observation of the same durable operation.
  const pending = (cache?.preparing ?? []).filter(
    (record) => record.id !== review?.record?.id || review.record.status === 'preparing'
  );
  if (
    review?.record?.status === 'preparing' &&
    !pending.some((record) => record.id === review.record!.id)
  )
    pending.push(review.record);
  const preparingCurrentRoot = pending.some((record) => record.root === root);
  const ready = !preparingCurrentRoot && review?.record?.status === 'prepared' && review.current;
  return (
    <section className="project-environment" aria-label={interfaceCopy('项目依赖')}>
      <header>
        <div>
          <Package size={20} />
          <h2>{interfaceCopy('项目依赖')}</h2>
        </div>
        <Button
          aria-label={interfaceCopy('刷新依赖状态')}
          disabled={busy}
          onClick={() => setReload((value) => value + 1)}
        >
          <RefreshCw size={16} />
        </Button>
      </header>
      <p className="project-environment-intro">
        {interfaceCopy('准备项目所需的软件包，供会话中的构建和测试使用。')}
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setRoot(inputRoot.trim());
          setNotice('');
          setActionError('');
          setReload((value) => value + 1);
        }}
      >
        <label htmlFor={rootId}>{interfaceCopy('依赖目录')}</label>
        <div>
          <TextInput
            id={rootId}
            placeholder={interfaceCopy('项目根目录')}
            value={inputRoot}
            disabled={busy}
            onChange={(event) => setInputRoot(event.target.value)}
          />
          <Button variant="outlined" htmlType="submit" disabled={busy}>
            {interfaceCopy('查看')}
          </Button>
        </div>
        <small>{interfaceCopy('默认使用项目根目录；子项目可填写相对路径，如 apps/web。')}</small>
      </form>
      {loading ? (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('读取依赖状态…')}
        </StatusNotice>
      ) : null}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {review && (
        <div className="project-environment-summary">
          <div className="project-environment-state">
            <strong>{preparingCurrentRoot ? interfaceCopy('准备中') : state(review)}</strong>
            <span>
              npm · {review.packageCount} {interfaceCopy(' 个软件包')}
            </span>
          </div>
          {review.record?.status !== 'cleared' &&
            review.record &&
            (preparingCurrentRoot || review.record.completedAt) && (
              <p className="project-environment-prepared">
                {interfaceCopy('开始于 ')}
                <time dateTime={review.record.startedAt}>
                  {formatDateTime(review.record.startedAt)}
                </time>
              </p>
            )}
          {review.record?.completedAt && review.record.totalBytes > 0 && (
            <p className="project-environment-prepared">
              {interfaceCopy('已于 ')}
              <time dateTime={review.record.completedAt}>
                {formatDateTime(review.record.completedAt)}
              </time>
              {interfaceCopy(' 准备 · ')}
              {bytes(review.record.totalBytes)}
            </p>
          )}
          {review.record?.completedAt &&
            (review.record.status === 'failed' || review.record.status === 'interrupted') && (
              // A failed run caches no bytes, so it never reaches the prepared
              // line; its end time would otherwise be missing entirely.
              <p className="project-environment-prepared">
                {interfaceCopy('已于 ')}
                <time dateTime={review.record.completedAt}>
                  {formatDateTime(review.record.completedAt)}
                </time>
                {interfaceCopy(' 结束')}
              </p>
            )}
          <p>
            {ready
              ? interfaceCopy('当前锁文件对应的依赖已缓存，可在项目会话中运行构建和测试。')
              : !review.current && review.record?.status === 'prepared'
                ? interfaceCopy('锁文件已变化，请更新依赖后再运行构建和测试。')
                : interfaceCopy('依照 package-lock.json 下载固定版本的软件包。')}
          </p>
          {review.record?.error && (
            <StatusNotice as="p" tone="error" role="status">
              {review.record.error}
            </StatusNotice>
          )}
          <Button
            type="text"
            className="project-environment-primary"
            disabled={busy || loading || pending.length > 0 || ready}
            onClick={() => {
              void act(async () => {
                const binding = `${root}:${review.digest}`;
                if (command.current.binding !== binding)
                  command.current = {
                    binding,
                    key: createClientIdempotencyKey('prepare-project-dependencies')
                  };
                const record = await prepareProjectEnvironment(projectId, {
                  ...(root ? { root } : {}),
                  expectedDigest: review.digest,
                  commandKey: command.current.key
                });
                command.current = { binding: '', key: '' };
                if (record.status === 'failed' || record.status === 'interrupted')
                  throw Error(record.error ?? interfaceCopy('依赖准备未完成'));
                setNotice(
                  record.status === 'preparing'
                    ? interfaceCopy('已开始准备，可切换页签后回来查看。')
                    : interfaceCopy('依赖已准备完成。')
                );
              }).catch(() => {});
            }}
          >
            <Download size={16} />
            {ready
              ? interfaceCopy('已准备当前依赖')
              : review.record
                ? interfaceCopy('更新依赖')
                : interfaceCopy('准备依赖')}
          </Button>
          <Disclosure>
            <Disclosure.Summary>{interfaceCopy('准备方式')}</Disclosure.Summary>
            <StatusNotice as="p" tone="warning">
              {interfaceCopy(
                '从公共 npm 仓库下载并校验软件包，随后在隔离环境中离线安装；安装时不会运行生命周期脚本。需要安装脚本的依赖可能无法使用。'
              )}
            </StatusNotice>
            <p>
              {interfaceCopy('依赖摘要：')}
              <code>{review.digest}</code>
            </p>
          </Disclosure>
        </div>
      )}
      {pending.map((record) => (
        <div className="project-environment-pending" key={record.id}>
          <span>
            {interfaceCopy('正在准备：')}
            {record.root || interfaceCopy('项目根目录')}
          </span>
          <Button
            disabled={busy}
            onClick={() => {
              void act(async () => {
                const result = await cancelProjectEnvironment(projectId, record.id);
                setNotice(
                  result.requested
                    ? interfaceCopy('已请求取消，正在等待准备任务停止。')
                    : interfaceCopy('准备任务已结束。')
                );
              }).catch(() => {});
            }}
          >
            <Square size={14} />
            {interfaceCopy('取消准备')}
          </Button>
        </div>
      ))}
      {actionError && (
        <StatusNotice as="p" tone="error" role="alert">
          {actionError}
        </StatusNotice>
      )}
      {notice && (
        <StatusNotice as="p" tone="info" role="status">
          {notice}
        </StatusNotice>
      )}
      {cache && (
        <section className="project-environment-cache" aria-label={interfaceCopy('依赖缓存')}>
          <h3>{interfaceCopy('本项目缓存')}</h3>
          <p>
            {bytes(cache.bytes)} · {cache.archives} {interfaceCopy(' 个归档')}
          </p>
          <p>
            {interfaceCopy('本机缓存总上限 ')}
            {bytes(cache.limitBytes)}
            {interfaceCopy('。清理后再次执行需要重新准备；项目源码与历史执行记录会保留。')}
          </p>
          <ConfirmActionButton
            aria-label={interfaceCopy('清理缓存')}
            disabled={busy || pending.length > 0 || (!cache.bytes && !review?.record)}
            confirmTitle={interfaceCopy('清理本项目依赖缓存？')}
            confirmContent={interfaceCopy(
              '会清理本项目所有依赖目录的缓存。源码和历史执行记录不会被删除；后续命令需要重新准备依赖。'
            )}
            onConfirm={() =>
              act(async () => {
                await clearProjectEnvironmentCache(projectId);
                setNotice(interfaceCopy('本项目依赖缓存已清理。'));
              })
            }
          >
            <Trash2 size={15} />
            {interfaceCopy('清理缓存')}
          </ConfirmActionButton>
        </section>
      )}
    </section>
  );
}

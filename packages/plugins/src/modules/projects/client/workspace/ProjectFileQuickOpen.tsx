import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useId, useMemo, useState } from 'react';
import fuzzysort from 'fuzzysort';
import { Input, Modal } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { listProjectFilePaths } from '@keeco/plugins/projects/client/projectApi';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import './ProjectFileQuickOpen.css';
import type { ProjectMaterialView } from '@keeco/contracts';
import { projectReferenceKey } from './useProjectReferences';

/** The picker only searches; say whether the pinned reference is still current. */
function referenceStatus(reference: ProjectMaterialView | undefined) {
  if (!reference) return '';
  const base = interfaceCopy('项目参考 · 固定 v') + reference.pinnedVersion;
  if (reference.source === 'missing') return base + interfaceCopy(' · 来源已删除');
  if (reference.source === 'revised')
    return (
      base +
      (reference.currentVersion === null
        ? interfaceCopy(' · 已有新版本')
        : interfaceCopy(' · 已有新版本 v{{v0}}', { v0: reference.currentVersion }))
    );
  return base;
}

export function ProjectFileQuickOpen({
  projectId,
  open,
  onClose,
  selectedPath,
  references
}: {
  projectId: string;
  open: boolean;
  onClose(): void;
  selectedPath?: string;
  references?: ProjectMaterialView[];
}) {
  useInterfaceLanguage();
  return (
    <Modal
      title={interfaceCopy('快速打开文件')}
      open={open}
      onCancel={onClose}
      footer={null}
      overlaySize="standard"
      destroyOnHidden
    >
      {open && (
        <FilePicker
          key={projectId}
          projectId={projectId}
          onClose={onClose}
          selectedPath={selectedPath}
          references={references}
        />
      )}
    </Modal>
  );
}
function FilePicker({
  projectId,
  onClose,
  selectedPath,
  references
}: Omit<Parameters<typeof ProjectFileQuickOpen>[0], 'open'>) {
  useInterfaceLanguage();
  const host = useProjectOpen();
  const id = useId();
  const [query, setQuery] = useState('');
  const [paths, setPaths] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [revision, setRevision] = useState(0);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setPaths([]);
    void listProjectFilePaths(projectId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setPaths(result.paths);
          setTruncated(result.truncated);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : interfaceCopy('无法读取项目文件'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, revision]);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setRevision((value) => value + 1);
    };
    window.addEventListener('keeco-project-files-changed', changed);
    return () => window.removeEventListener('keeco-project-files-changed', changed);
  }, [projectId]);
  const targets = useMemo(
    () =>
      fuzzysort.snapshot(
        [
          ...paths.map((path) => ({ path, name: path.split('/').at(-1)!, materialId: '' })),
          ...(references ?? []).map((item) => ({
            path: projectReferenceKey(item.id),
            name: item.title,
            materialId: item.id
          }))
        ],
        { keys: ['name', 'path'] }
      ),
    [paths, references]
  );
  const results = useMemo(
    () =>
      fuzzysort.go(query.trim(), targets, {
        limit: 100,
        threshold: 0,
        scoreFn: (result) => (!query.trim() && result.obj.path === selectedPath ? 1 : result.score)
      }),
    [query, targets, selectedPath]
  );
  useEffect(() => setActive(0), [query, paths]);
  useEffect(() => {
    document.getElementById(`${id}-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, id]);
  function openPath(path: string) {
    if (!host) return;
    const reference = references?.find((item) => projectReferenceKey(item.id) === path);
    if (reference) host.openProjectReference?.(projectId, reference.id, reference.title);
    else host.openProjectFile(projectId, path, { preview: false });
    onClose();
  }
  return (
    <section className="project-file-picker">
      <Input
        autoFocus
        role="combobox"
        aria-label={interfaceCopy('按文件名或路径查找')}
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls={`${id}-results`}
        aria-activedescendant={results[active] ? `${id}-${active}` : undefined}
        placeholder={interfaceCopy('输入文件名或路径…')}
        value={query}
        maxLength={512}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && results.length) {
            if ((event.key === 'Home' || event.key === 'End') && !event.ctrlKey && !event.metaKey)
              return;
            event.preventDefault();
            setActive((current) =>
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? results.length - 1
                  : (current + (event.key === 'ArrowDown' ? 1 : results.length - 1)) %
                    results.length
            );
          } else if (event.key === 'Enter' && results[active] && !loading) {
            event.preventDefault();
            openPath(results[active].obj.path);
          }
        }}
      />
      <div
        className="project-file-picker-results"
        id={`${id}-results`}
        role="listbox"
        aria-label={interfaceCopy('匹配的项目文件')}
        aria-busy={loading}
      >
        {results.map((result, index) => (
          <div
            role="option"
            aria-selected={index === active}
            id={`${id}-${index}`}
            key={result.obj.path}
            onMouseMove={() => setActive(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => openPath(result.obj.path)}
          >
            <FileTypeIcon name={result.obj.name} />
            <span>
              <strong>
                {result[0]?.score
                  ? result[0].highlight((match, part) => <mark key={part}>{match}</mark>)
                  : result.obj.name}
              </strong>
              <small>
                {result.obj.materialId
                  ? referenceStatus(references?.find((item) => item.id === result.obj.materialId))
                  : result[1]?.score
                    ? result[1].highlight((match, part) => <mark key={part}>{match}</mark>)
                    : result.obj.path}
              </small>
            </span>
          </div>
        ))}
      </div>
      {loading ? (
        <ContentState busy title={interfaceCopy('正在读取项目文件…')} />
      ) : error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}{' '}
          <Button onClick={() => setRevision((value) => value + 1)}>{interfaceCopy('重试')}</Button>
        </StatusNotice>
      ) : (
        <StatusNotice
          as="p"
          tone={results.length ? 'info' : query ? 'neutral' : 'info'}
          role="status"
        >
          {results.length
            ? interfaceCopy('{{v0}} 个匹配{{v1}}', {
                v0: results.total,
                v1:
                  results.total > results.length
                    ? interfaceCopy('，显示前 100 个，请缩小查找范围')
                    : ''
              })
            : query
              ? interfaceCopy('没有匹配的文件')
              : interfaceCopy('项目中没有可打开的文件')}
        </StatusNotice>
      )}
      {truncated && !loading && !error && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('项目文件较多，或部分目录超出读取上限，当前结果不完整。')}
        </StatusNotice>
      )}
      <small>{interfaceCopy('↑ ↓ 选择 · Enter 打开 · Esc 关闭')}</small>
    </section>
  );
}

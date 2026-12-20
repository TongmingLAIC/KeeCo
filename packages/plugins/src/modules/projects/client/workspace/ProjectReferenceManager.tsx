import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useEffect, useRef, useState } from 'react';
import type { ProjectMaterialView } from '@keeco/contracts';
import { createClientIdempotencyKey } from '@keeco/shared/api';
import { ContentState } from '@keeco/components/basic/ContentState';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { ListItemButton, Modal, Button as TextButton } from '@keeco/components/basic';
import { Link2 } from 'lucide-react';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import {
  addProjectMaterial,
  listProjectMaterials,
  removeProjectMaterial,
  listDocumentFiles
} from '@keeco/plugins/projects/client/projectApi';
import { announceProjectReferencesChanged } from './useProjectReferences';
import './ProjectReferenceManager.css';
const message = (error: unknown) =>
  error instanceof Error ? error.message : interfaceCopy('操作失败，请重试。');
export const materialStatus = (material: ProjectMaterialView) => {
  if (material.lifecycle === 'removed') return { label: interfaceCopy('已移除'), tone: 'muted' };
  if (material.source === 'missing') return { label: interfaceCopy('来源已删除'), tone: 'warn' };
  if (material.source === 'revised')
    return {
      label:
        material.currentVersion === null
          ? interfaceCopy('已有新版本')
          : interfaceCopy('已有新版本 v{{v0}}', { v0: material.currentVersion }),
      tone: 'warn'
    };
  return { label: interfaceCopy('当前版本'), tone: 'ok' };
};

/**
 * Explicit, version-pinned project materials. The pinned version — not the
 * latest — is what sessions read; a revised or deleted source is surfaced as
 * such instead of silently substituted.
 */
export function ProjectReferences({ projectId, active }: { projectId: string; active: boolean }) {
  useInterfaceLanguage();
  const host = useProjectOpen();
  const [filter, setFilter] = useState('');
  const [materials, setMaterials] = useState<ProjectMaterialView[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<FileEntry[] | null>(null);
  const [search, setSearch] = useState('');
  const [pickerError, setPickerError] = useState('');
  const commandKey = useRef('');
  const working = useRef(false);
  useEffect(() => {
    let activeLoad = true;
    setMaterials(null);
    setError('');
    void listProjectMaterials(projectId)
      .then((result) => {
        if (activeLoad) setMaterials(result.materials);
      })
      .catch((cause) => {
        if (activeLoad) setError(message(cause));
      });
    return () => {
      activeLoad = false;
    };
  }, [projectId]);
  useEffect(() => {
    if (!picking) return;
    const controller = new AbortController();
    setCandidates(null);
    setPickerError('');
    const timer = window.setTimeout(() => {
      listDocumentFiles(search, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setCandidates(result.data);
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          setPickerError(message(cause));
        });
    }, 200);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [picking, search]);
  async function add(documentId: string) {
    if (!active || working.current) return;
    working.current = true;
    setBusy(true);
    setPickerError('');
    try {
      await addProjectMaterial(projectId, documentId, commandKey.current);
      commandKey.current = '';
      const result = await listProjectMaterials(projectId);
      setMaterials(result.materials);
      announceProjectReferencesChanged(projectId);
      setPicking(false);
      setSearch('');
    } catch (cause) {
      setPickerError(message(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function remove(materialId: string) {
    if (!active || working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await removeProjectMaterial(projectId, materialId);
      const result = await listProjectMaterials(projectId);
      setMaterials(result.materials);
      announceProjectReferencesChanged(projectId);
    } catch (cause) {
      setError(message(cause));
      throw cause;
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const live = (materials ?? []).filter((material) => material.lifecycle !== 'removed');
  const addAction = active ? (
    <TextButton
      disabled={busy}
      onClick={() => {
        setSelectedId('');
        setSearch('');
        setPicking(true);
      }}
    >
      <Link2 size={14} />
      {interfaceCopy('引用文档')}
    </TextButton>
  ) : undefined;
  return (
    <div className="sess-project-materials">
      <header className="project-references-heading">
        <h3>{interfaceCopy('文件')}</h3>
        {addAction}
      </header>
      <p className="sess-muted">
        {interfaceCopy(
          '从文件树打开或创建项目文件；引用的文档以“项目参考”标识，固定版本供本项目会话按需读取。'
        )}
      </p>
      {live.length > 0 && (
        <UnifiedSearchInput
          aria-label={interfaceCopy('搜索项目参考')}
          placeholder={interfaceCopy('搜索项目参考')}
          value={filter}
          onChange={setFilter}
        />
      )}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
          <TextButton
            autoInsertSpace={false}
            className="sess-text-button"
            onClick={() =>
              void listProjectMaterials(projectId)
                .then((result) => {
                  setMaterials(result.materials);
                  setError('');
                })
                .catch((cause) => setError(message(cause)))
            }
            type="text"
          >
            {interfaceCopy('重试')}
          </TextButton>
        </StatusNotice>
      ) : null}
      {!materials && !error ? (
        <StatusNotice as="p" tone="info" className="sess-muted" role="status">
          {interfaceCopy('读取项目参考…')}
        </StatusNotice>
      ) : null}
      {materials && !error && !live.length ? (
        <ContentState
          layout="fill"
          title={interfaceCopy('尚未添加项目参考')}
          description={interfaceCopy('添加文档作为项目参考资料，助手可在本项目会话中按需读取。')}
        />
      ) : null}
      {live
        .filter((material) =>
          material.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())
        )
        .map((material) => {
          const status = materialStatus(material);
          return (
            <div key={material.id} className="sess-project-material">
              <TextButton
                className="sess-project-material-title"
                type="text"
                disabled={!host?.openProjectReference || material.source === 'missing'}
                onClick={() => host?.openProjectReference?.(projectId, material.id, material.title)}
              >
                {material.title}
              </TextButton>
              <span className="project-reference-label">{interfaceCopy('项目参考')}</span>
              <small className={'sess-material-status-' + status.tone}>
                {material.format} {interfaceCopy(' · 固定 v')}
                {material.pinnedVersion} · {status.label}
                {material.addedAt && (
                  <>
                    {' · '}
                    <time dateTime={material.addedAt}>
                      {interfaceCopy('加入于 {{time}}', {
                        time: new Date(material.addedAt).toLocaleDateString(interfaceLocale())
                      })}
                    </time>
                  </>
                )}
              </small>
              <ConfirmActionButton
                className="sess-text-button"
                htmlType="button"
                disabled={!active || busy}
                confirmTitle={interfaceCopy('移除项目参考？')}
                confirmContent={interfaceCopy('仅移除本项目对文档的引用，原文档与历史版本保留。')}
                onConfirm={() => remove(material.id)}
                type="text"
              >
                {interfaceCopy('移除引用')}
              </ConfirmActionButton>
            </div>
          );
        })}
      <Modal
        title={interfaceCopy('添加项目参考')}
        overlaySize="standard"
        open={picking}
        onCancel={() => {
          if (!busy) setPicking(false);
        }}
        okText={interfaceCopy('选用此版本')}
        cancelText={interfaceCopy('取消')}
        okButtonProps={{ disabled: !candidates?.some((entry) => entry.id === selectedId) }}
        confirmLoading={busy}
        onOk={() => {
          if (candidates?.some((entry) => entry.id === selectedId)) void add(selectedId);
        }}
      >
        <div className="project-reference-form">
          <UnifiedSearchInput
            autoFocus
            placeholder={interfaceCopy('搜索文件工作区中的文档…')}
            maxLength={200}
            value={search}
            disabled={busy}
            onChange={(value) => {
              setSearch(value);
              setSelectedId('');
            }}
          />
          {pickerError ? (
            <StatusNotice as="p" tone="error" role="alert">
              {pickerError}
            </StatusNotice>
          ) : null}
          {!candidates && !pickerError ? (
            <StatusNotice as="p" tone="info" className="sess-muted" role="status">
              {interfaceCopy('读取文档…')}
            </StatusNotice>
          ) : null}
          {candidates && !candidates.length ? (
            <p className="sess-muted">
              {interfaceCopy('没有匹配的文档。项目参考来自文件工作区中你拥有的文档。')}
            </p>
          ) : null}
          {candidates?.map((entry) => (
            <ListItemButton
              variant="card"
              key={entry.id}
              className="sess-project-material-option"
              disabled={busy}
              aria-pressed={entry.id === selectedId}
              onClick={() => {
                if (selectedId !== entry.id) {
                  commandKey.current = createClientIdempotencyKey('add-project-material');
                  setSelectedId(entry.id);
                  setPickerError('');
                }
              }}
            >
              <span>{entry.name}</span>
              <small>
                {entry.mediaType} · v{entry.version ?? '?'} ·{' '}
                {entry.updatedAt
                  ? new Date(entry.updatedAt).toLocaleDateString(interfaceLocale())
                  : '—'}
              </small>
            </ListItemButton>
          ))}
          <p className="sess-muted">
            {interfaceCopy('添加时固定当前版本；文档更新后可重新添加以固定新版本。')}
          </p>
        </div>
      </Modal>
    </div>
  );
}

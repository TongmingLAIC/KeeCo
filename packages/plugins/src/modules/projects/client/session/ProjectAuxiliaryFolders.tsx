import { Button, IconButton } from '@keeco/components/basic/Controls';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { ProjectAuxiliaryFolder } from '@keeco/contracts';
import { chooseProjectAuxiliaryFolder } from '@keeco/plugins/projects/client/projectApi';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ChevronDown, Folder, FolderOpen, Plus, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { FolderAccessBadge } from '@keeco/components/advanced/FolderAccessBadge';
import { SessionFolderGrantDialog } from '@keeco/components/advanced/SessionFolderGrantDialog';

export type DraftAuxiliaryFolder = Omit<ProjectAuxiliaryFolder, 'id'> & { selectionToken: string };
type Access = ProjectAuxiliaryFolder['access'];

export function projectFoldersOverlap(first: string, second: string) {
  const directory = (path: string) => {
    const windows = /^[a-z]:\\|^\\\\/i.test(path);
    return (windows ? path.toLowerCase().replaceAll('\\', '/') : path) + '/';
  };
  const a = directory(first);
  const b = directory(second);
  return a.startsWith(b) || b.startsWith(a);
}

export function ProjectFolderLocation({
  path,
  pathId,
  primary
}: {
  path: string;
  pathId?: string;
  primary?: boolean;
}) {
  const Icon = primary ? FolderOpen : Folder;
  return (
    <>
      <span className="sess-project-folder-icon" data-primary={primary}>
        <Icon size={18} aria-hidden />
      </span>
      <div className="sess-project-folder-location">
        <strong>{path.split(/[\\/]/).at(-1) || path}</strong>
        <p id={pathId} className="sess-project-folder-path" title={path}>
          {path}
        </p>
      </div>
    </>
  );
}

export function ProjectAuxiliaryFolders<T extends DraftAuxiliaryFolder | ProjectAuxiliaryFolder>({
  mainPath,
  folders,
  disabled,
  onChoosing,
  onChange,
  draft = false
}: {
  mainPath: string;
  folders: T[];
  disabled: boolean;
  onChoosing: (choosing: boolean) => void;
  onChange: (folders: (T | DraftAuxiliaryFolder)[]) => Promise<void>;
  draft?: boolean;
}) {
  useInterfaceLanguage();
  const labelId = useId();
  const hintId = useId();
  const addButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');
  const [prompt, setPrompt] = useState<{
    path: string;
    currentAccess?: Access;
    onConfirm: (access: Access) => Promise<void>;
  }>();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function choose() {
    if (disabled || choosing) return;
    returnFocus.current = addButton.current;
    setPrompt(undefined);
    setError('');
    setChoosing(true);
    onChoosing(true);
    try {
      const { selection } = await chooseProjectAuxiliaryFolder();
      if (!selection || !active.current) return;
      if (
        [mainPath, ...folders.map(({ path }) => path)].some((path) =>
          projectFoldersOverlap(path, selection.path)
        )
      ) {
        setError(interfaceCopy('文件夹不能重复或互相包含，请选择其他文件夹。'));
        return;
      }
      setPrompt({
        path: selection.path,
        onConfirm: (access) =>
          onChange([...folders, { path: selection.path, selectionToken: selection.token, access }])
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : interfaceCopy('操作失败，请重试。'));
    } finally {
      if (active.current) {
        setChoosing(false);
        onChoosing(false);
      }
    }
  }

  useEffect(() => {
    if (!choosing && !prompt && returnFocus.current) {
      (returnFocus.current.isConnected ? returnFocus.current : addButton.current)?.focus();
      returnFocus.current = null;
    }
  }, [choosing, prompt]);

  async function remove(folder: T) {
    await onChange(folders.filter((entry) => entry !== folder));
    setError('');
    addButton.current?.focus();
  }

  return (
    <div className="sess-project-create-folder">
      <div className="sess-project-field-label" id={labelId}>
        {interfaceCopy('辅助文件夹')}
      </div>
      <div className="sess-project-folder-panel" role="group" aria-labelledby={labelId}>
        {!!folders.length && (
          <div className="sess-project-folder-list">
            {folders.map((folder) => {
              const removeButton = (onClick: () => void) => (
                <IconButton
                  label={interfaceCopy('移除辅助文件夹：{{v0}}', { v0: folder.path })}
                  icon={<X size={16} aria-hidden />}
                  disabled={disabled}
                  onClick={onClick}
                />
              );
              return (
                <div
                  className="sess-project-folder-selection-value"
                  key={'id' in folder ? folder.id : folder.path}
                >
                  <ProjectFolderLocation path={folder.path} />
                  <Button
                    type="text"
                    inline
                    className="sess-project-folder-access"
                    aria-label={interfaceCopy('更改权限：{{v0}}', { v0: folder.path })}
                    aria-description={
                      folder.access === 'read' ? interfaceCopy('只读') : interfaceCopy('可读写')
                    }
                    aria-haspopup="dialog"
                    disabled={disabled}
                    onClick={(event) => {
                      returnFocus.current = event.currentTarget;
                      setError('');
                      setPrompt({
                        path: folder.path,
                        currentAccess: folder.access,
                        onConfirm: (access) =>
                          onChange(
                            folders.map((entry) =>
                              entry === folder ? { ...entry, access } : entry
                            )
                          )
                      });
                    }}
                  >
                    <FolderAccessBadge access={folder.access} />
                    <ChevronDown size={13} aria-hidden />
                  </Button>
                  {draft ? (
                    removeButton(() => void remove(folder))
                  ) : (
                    <ConfirmActionButton
                      disabled={disabled}
                      confirmTitle={interfaceCopy('移除辅助文件夹？')}
                      confirmContent={
                        <>
                          <p className="sess-project-folder-path">{folder.path}</p>
                          {interfaceCopy(
                            '移除后，本项目不再通过此授权访问该文件夹。本地文件会保留。'
                          )}
                        </>
                      }
                      renderTrigger={removeButton}
                      describeError={(cause) =>
                        cause instanceof Error && cause.message
                          ? cause.message
                          : interfaceCopy('操作失败，请重试。')
                      }
                      onConfirm={() => remove(folder)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
        <Button
          ref={addButton}
          className="sess-project-folder-add"
          aria-describedby={hintId}
          block
          icon={!choosing && <Plus size={16} aria-hidden />}
          variant="dashed"
          disabled={disabled}
          loading={choosing}
          onClick={() => void choose()}
        >
          {choosing ? interfaceCopy('正在选择…') : interfaceCopy('添加辅助文件夹')}
        </Button>
        <p className="sess-project-folder-hint" id={hintId}>
          {interfaceCopy('辅助文件夹默认只读，可为每个文件夹单独设置权限。')}
        </p>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
      {prompt && (
        <SessionFolderGrantDialog
          scope={draft ? 'draft' : 'project'}
          {...prompt}
          onClose={() => setPrompt(undefined)}
          onSelectAgain={prompt.currentAccess ? undefined : () => void choose()}
        />
      )}
    </div>
  );
}

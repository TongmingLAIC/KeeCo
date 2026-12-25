import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Button, Modal, MultilineInput } from '@keeco/components/basic';
import { FilePicker } from '@keeco/components/basic/SpecialFields';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { ImportVersionConfirmation } from '../ImportVersionConfirmation';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { LocalPluginPreviewPanel } from '../LocalPluginPreviewPanel';
import {
  inspectLocalEntries,
  readLocalEntries,
  type LocalPluginEntry,
  type LocalPluginPreview
} from '../localPluginPreview';
import { installImportedPlugin, modelServiceInstallNotice } from '../pluginInstallationActions';
import { standardPluginFailure } from '../../plugins/catalog/standardFailure';
import {
  downloadPackage,
  pluginManifestFile,
  pluginResourceName,
  pluginStarterFiles
} from './workPackages';
import './CreatorPluginEditor.css';

type Revision = Pick<
  import('../pluginLibraryPresentation').PluginPackage,
  'packageId' | 'packageKey' | 'components'
>;
/** A picked directory. `generated` tells that its manifest was written here because it had none. */
type Picked = { files: LocalPluginEntry[]; generated: boolean };
/** What the last check of a manifest concluded, for the text it checked. */
type Checked = { for: string; preview: LocalPluginPreview | null; problem: string };

const manifestPath = 'keeco.yaml';
const forbidden = '无权管理该范围的插件；企业插件需要相应的企业授权。';
const resourceKinds: Record<string, string> = {
  Agent: '智能体',
  Skill: '技能',
  Mcp: 'MCP 服务',
  Workflow: '工作流'
};
const resourceKindLabel = (kind: string) => resourceKinds[kind] ?? '其他资源';

/** The files of the picked directory with the manifest as it is being written. */
function withManifest(files: LocalPluginEntry[], manifest: string): LocalPluginEntry[] {
  const edited = { path: manifestPath, content: new TextEncoder().encode(manifest) };
  return files.some((file) => file.path === manifestPath)
    ? files.map((file) => (file.path === manifestPath ? edited : file))
    : [...files, edited];
}

function packageJsonName(file: LocalPluginEntry | undefined) {
  if (!file) return undefined;
  try {
    const name = (JSON.parse(new TextDecoder().decode(file.content)) as { name?: unknown }).name;
    return typeof name === 'string' && name.trim() ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The plugin is in the library; only its installation is still to see to. */
function installFailure(cause: unknown) {
  return copy(
    cause instanceof ApiError && cause.status === 403
      ? '插件已导入。当前账号没有安装权限。'
      : // Already installed at another release: upgrading is the step left, not installing again.
        cause instanceof ApiError && cause.status === 409
        ? '插件已导入。请在安装管理中检查现有版本，再决定是否升级。'
        : '插件已导入。请查看当前安装状态，必要时重试安装。'
  );
}

/** A plugin the user writes: a directory whose `keeco.yaml` is reviewed here before KeeCo installs it. */
export function CreatorPluginEditor({
  onClose,
  onSaved
}: {
  onClose(): void;
  onSaved(installError?: string): void;
}) {
  const tabs = useId();
  const [ready, setReady] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [manifest, setManifest] = useState('');
  const [view, setView] = useState<'preview' | 'manifest'>('preview');
  const [checked, setChecked] = useState<Checked | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  // Set once a package of this name exists: the next save adds a release to it.
  const [head, setHead] = useState<string>();
  const [busy, setBusy] = useState(false);
  const key = useRef(createClientIdempotencyKey('creator-plugin'));
  const picking = useRef<AbortController | null>(null);
  const saving = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const probe = new AbortController();
    void apiGet<{ import: boolean; catalog: boolean }>('/api/v1/standard-plugins/capabilities', {
      signal: probe.signal
    })
      .then((capabilities) => {
        if (!mounted.current || probe.signal.aborted) return;
        setReady(capabilities.import);
        if (!capabilities.import) setError(copy(forbidden));
      })
      .catch((cause) => {
        if (mounted.current && !probe.signal.aborted)
          setError(
            cause instanceof ApiError && cause.status === 403
              ? copy(forbidden)
              : copy('暂时无法读取插件管理能力，请稍后重新打开。')
          );
      });
    return () => {
      mounted.current = false;
      probe.abort();
      picking.current?.abort();
      saving.current?.abort();
    };
  }, []);

  const select = async (selection: FileList | null) => {
    picking.current?.abort();
    const request = new AbortController();
    picking.current = request;
    setPicked(null);
    setChecked(null);
    setError('');
    setHead(undefined);
    const files = Array.from(selection ?? []);
    if (!files.length) return;
    key.current = createClientIdempotencyKey('creator-plugin');
    setReading(true);
    try {
      const entries = await readLocalEntries(files, request.signal);
      const own = entries.find((file) => file.path === manifestPath);
      const name = packageJsonName(entries.find((file) => file.path === 'package.json'));
      // A code directory without a manifest gets a first one to complete.
      const generated = !own && !!name;
      const text = own
        ? new TextDecoder().decode(own.content)
        : generated
          ? pluginManifestFile({ packageName: name!, title: pluginResourceName(name!) })
          : '';
      if (!text)
        throw new Error(
          copy(
            entries.some((file) => file.path === 'plugin.json')
              ? '这个目录使用 plugin.json，请先在其中补一份 keeco.yaml。'
              : '请选择包含 keeco.yaml 的插件目录。'
          )
        );
      if (!request.signal.aborted) {
        setManifest(text);
        setPicked({ files: entries, generated });
      }
    } catch (cause) {
      if (!request.signal.aborted)
        setError(cause instanceof Error ? cause.message : copy('无法读取所选文件，请重新选择。'));
    } finally {
      if (!request.signal.aborted) setReading(false);
    }
  };

  // Every change to the manifest is checked with the parser KeeCo installs from.
  useEffect(() => {
    if (!picked) return;
    const request = new AbortController();
    const timer = setTimeout(() => {
      void inspectLocalEntries('keeco-manifest', withManifest(picked.files, manifest))
        .then((preview) => {
          if (!request.signal.aborted) setChecked({ for: manifest, preview, problem: '' });
        })
        .catch((cause) => {
          if (request.signal.aborted) return;
          setChecked({
            for: manifest,
            preview: null,
            problem: cause instanceof Error ? cause.message : String(cause)
          });
        });
    }, 250);
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [picked, manifest]);

  // Only a check of the text on screen can stand behind a save.
  const current = checked?.for === manifest ? checked : null;
  const resource = current?.preview?.view;
  const anotherKind =
    resource?.rootKind && resource.rootKind !== 'Plugin' && resource.rootKind !== 'Model'
      ? resourceKindLabel(resource.rootKind)
      : '';
  const canSave = !!picked && ready && !!resource && !resource.assemblyOnly && !anotherKind;
  const submit = async () => {
    if (!canSave || !picked || saving.current) return;
    const request = new AbortController();
    saving.current = request;
    setBusy(true);
    setError('');
    let imported: Revision | undefined;
    try {
      const result = await apiCommand<{ revision: Revision }>('/api/v1/standard-plugins/imports', {
        idempotencyKey: key.current,
        format: 'keeco-manifest',
        ...(head ? { expectedHeadDigest: head } : {}),
        authored: true,
        files: withManifest(picked.files, manifest).map((file) => ({
          path: file.path,
          contentBase64: encodeBase64Text(file.content)
        }))
      });
      imported = result.revision;
      await installImportedPlugin(imported, key.current + ':install');
      if (mounted.current) onSaved();
    } catch (cause) {
      if (!mounted.current || request.signal.aborted) return;
      if (imported) return onSaved(installFailure(cause));
      const failure =
        cause instanceof ApiError
          ? (
              cause.body as {
                error?: { code?: string; expectedHeadDigest?: string; reason?: string };
              } | null
            )?.error
          : undefined;
      if (cause instanceof ApiError && cause.status === 403) return setError(copy(forbidden));
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        failure?.code === 'archive_version_exists' &&
        typeof failure.expectedHeadDigest === 'string' &&
        /^sha256:[0-9a-f]{64}$/.test(failure.expectedHeadDigest)
      ) {
        setHead(failure.expectedHeadDigest);
        key.current = createClientIdempotencyKey('creator-plugin');
        return setError(copy('已有这个插件。再保存一次会把它导入为新版本。'));
      }
      if (
        failure?.reason === 'manifest_plugin_declaration_unsupported' ||
        failure?.reason === 'bundle_contract_required'
      )
        return setError(standardPluginFailure(failure.reason));
      setError(copy('导入未完成，请检查插件内容或稍后重试。'));
    } finally {
      saving.current = null;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={copy('新建插件')}
      onCancel={onClose}
      overlaySize="standard"
      closable={!busy}
      mask={{ closable: !busy }}
      keyboard={!busy}
      footer={
        <>
          <Button type="text" onClick={onClose} disabled={busy}>
            {copy('取消')}
          </Button>
          {picked && (
            <Button variant="outlined" disabled={busy} onClick={() => void select(null)}>
              {copy('重新选择')}
            </Button>
          )}
          {picked &&
            (head && resource ? (
              <ImportVersionConfirmation
                name={resource.name}
                busy={busy}
                disabled={!canSave}
                onConfirm={submit}
              />
            ) : (
              <Button
                type="primary"
                loading={busy}
                disabled={!canSave || busy}
                onClick={() => void submit()}
              >
                {copy('保存')}
              </Button>
            ))}
        </>
      }
    >
      <div className="creator-plugin-editor">
        {error && <Alert showIcon type="error" title={error} />}
        {picked ? (
          <>
            <ViewTabs
              id={tabs}
              appearance="segmented"
              label={copy('编辑视图')}
              value={view}
              onChange={setView}
              items={[
                { key: 'preview', label: copy('预览') },
                { key: 'manifest', label: 'keeco.yaml' }
              ]}
            />
            {picked.generated && (
              <StatusNotice as="p" tone="info">
                {copy('这个目录没有 keeco.yaml，已按模板生成一份。请补全后保存。')}
              </StatusNotice>
            )}
            {resource?.rootKind === 'Model' && (
              <Alert showIcon type="info" title={copy(modelServiceInstallNotice)} />
            )}
            {anotherKind && (
              <Alert
                showIcon
                type="warning"
                title={copy('这份清单是{{kind}}，不是插件。', { kind: anotherKind })}
              />
            )}
            {/* A manifest that does not parse is wrong whichever view is open. */}
            {current?.problem && <Alert showIcon type="error" title={current.problem} />}
            {view === 'manifest' ? (
              <MultilineInput
                aria-label="keeco.yaml"
                monospace
                value={manifest}
                rows={24}
                spellCheck={false}
                onChange={(event) => setManifest(event.target.value)}
              />
            ) : current?.preview ? (
              <LocalPluginPreviewPanel preview={current.preview} />
            ) : (
              <StatusNotice as="p" tone="loading" role="status">
                {copy('正在解析安装包…')}
              </StatusNotice>
            )}
          </>
        ) : (
          <div className="creator-plugin-picker">
            <div>
              <strong>{copy('插件目录')}</strong>
              <FilePicker
                buttonProps={{ type: 'primary' }}
                multiple
                showSelection={false}
                aria-label={copy('插件目录')}
                disabled={busy || !ready}
                ref={(node) => {
                  node?.setAttribute('webkitdirectory', '');
                }}
                onChange={(event) => void select(event.target.files)}
              />
            </div>
            <div>
              <strong>{copy('起始模板')}</strong>
              <Button
                onClick={() =>
                  downloadPackage(
                    'keeco-plugin-starter',
                    pluginStarterFiles({
                      packageName: 'my-plugin-' + Math.random().toString(16).slice(2, 6),
                      title: copy('我的插件')
                    })
                  )
                }
              >
                {copy('下载')}
              </Button>
            </div>
          </div>
        )}
        {reading && (
          <StatusNotice as="p" tone="loading" role="status">
            {copy('正在解析安装包…')}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}

import { ImportVersionConfirmation } from './ImportVersionConfirmation';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { CapabilityRecordHeader } from '@keeco/components/advanced/market/PluginDetailLayout';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { localizedAsset } from '@keeco/contracts';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { LocalPluginPreviewPanel } from './LocalPluginPreviewPanel';
import { readLocalPlugin, type LocalPluginPreview } from './localPluginPreview';
import { FilePicker } from '@keeco/components/basic/SpecialFields';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal } from '@keeco/components/basic';
import { apiCommand, apiGet } from '../../shared/api/client';
import { createClientIdempotencyKey } from '../../shared/api/idempotency';
import { ApiError } from '../../shared/api/errors';
import { standardPluginFailure } from '../plugins/catalog/standardFailure';
import { installImportedPlugin, modelServiceInstallNotice } from './pluginInstallationActions';
import { PluginAddPage } from './capabilities/plugin-add/PluginAddPage';
import type { CatalogInstall } from './capabilityInventory';
import { catalogStatus, catalogStatusLabel } from './PluginCatalogStatus';

type InstallTarget = { id: string; packageId: string; controlVersion: number };
type ImportConflict = {
  code?: string;
  expectedHeadDigest?: string;
  installation?: InstallTarget;
  alreadyInstalled?: boolean;
};

type Revision = Pick<
  import('./pluginLibraryPresentation').PluginPackage,
  'packageId' | 'packageKey' | 'components'
>;
export function StandardPluginImportModal({
  skillOnly = false,
  page = false,
  installations,
  onClose,
  onImported
}: {
  skillOnly?: boolean;
  page?: boolean;
  installations?: CatalogInstall[] | undefined;
  onClose(): void;
  onImported(revision: Revision, installError?: string): void;
}) {
  const language = useInterfaceLanguage();
  const [reviewing, setReviewing] = useState(false);
  const [preview, setPreview] = useState<LocalPluginPreview>();
  const [directory, setDirectory] = useState('');
  const [reading, setReading] = useState(false);
  const readController = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const forbidden = skillOnly
    ? '当前空间不允许导入技能。'
    : '无权管理该范围的插件；企业插件需要相应的企业授权。';
  const [ready, setReady] = useState(false);
  const [head, setHead] = useState<string>();
  const [replacement, setReplacement] = useState<InstallTarget>();
  const [alreadyInstalled, setAlreadyInstalled] = useState(false);
  const pluginImport = preview && preview.format !== 'skill' && !preview.view.standaloneSkill;
  const submitLabel = pluginImport ? '确认导入并安装' : '确认导入技能';
  const select = async (selection: FileList | null) => {
    readController.current?.abort();
    setPreview(undefined);
    setReviewing(false);
    setError('');
    setHead(undefined);
    setReplacement(undefined);
    setAlreadyInstalled(false);
    key.current = createClientIdempotencyKey('standard-plugin-import');
    const files = Array.from(selection ?? []);
    setDirectory(files[0]?.webkitRelativePath?.split('/')[0] ?? '');
    setReading(files.length > 0);
    if (!files.length) return;
    const request = new AbortController();
    readController.current = request;
    try {
      const parsed = await readLocalPlugin(files, skillOnly, request.signal);
      if (!request.signal.aborted) setPreview(parsed);
    } catch (cause) {
      if (!request.signal.aborted)
        setError(
          cause instanceof Error ? cause.message : interfaceCopy('无法读取所选文件，请重新选择。')
        );
    } finally {
      if (!request.signal.aborted) setReading(false);
    }
  };
  const key = useRef(createClientIdempotencyKey('standard-plugin-import'));
  const controller = useRef<AbortController | null>(null);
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
        if (!capabilities.import) setError(interfaceCopy(forbidden));
      })
      .catch((cause) => {
        if (mounted.current && !probe.signal.aborted)
          setError(
            cause instanceof ApiError && cause.status === 403
              ? interfaceCopy(forbidden)
              : skillOnly
                ? interfaceCopy('暂时无法读取技能导入设置，请重新打开。')
                : '暂时无法读取插件管理能力，请稍后重新打开。'
          );
      });
    return () => {
      mounted.current = false;
      probe.abort();
      readController.current?.abort();
      controller.current?.abort();
    };
  }, [skillOnly, forbidden]);
  const submit = async () => {
    if (!preview || preview.view.assemblyOnly || controller.current || !ready || alreadyInstalled)
      return;
    setBusy(true);
    setError('');
    const request = new AbortController();
    controller.current = request;
    let imported: Revision | undefined;
    try {
      const { format } = preview;
      const result = await apiCommand<{ revision: Revision }>(
        '/api/v1/standard-plugins/imports',
        {
          idempotencyKey: key.current,
          format,
          ...(pluginImport ? { checkForReplacement: true } : {}),
          ...(head ? { expectedHeadDigest: head } : {}),
          files: preview.files.map((file) => ({
            path: file.path,
            contentBase64: encodeBase64Text(file.content)
          }))
        },
        { signal: request.signal }
      );
      request.signal.throwIfAborted();
      imported = result.revision;
      if (replacement && replacement.packageId !== imported.packageId) {
        const updated = await apiCommand<{ observedState: string }>(
          '/api/v1/standard-plugins/installations/' + replacement.id + '/upgrade',
          {
            targetPackageId: imported.packageId,
            expectedControlVersion: replacement.controlVersion
          }
        );
        if (updated.observedState === 'releasing') {
          if (mounted.current)
            onImported(imported, interfaceCopy('插件已导入。正在等待当前任务结束，随后替换安装。'));
          return;
        }
      } else if (pluginImport) {
        await installImportedPlugin(imported, key.current + ':install');
      }
      if (mounted.current) onImported(imported);
    } catch (cause) {
      if (mounted.current && !request.signal.aborted) {
        if (imported) {
          const diagnostic =
            cause instanceof ApiError
              ? (cause.body as { error?: { reason?: string; message?: string } } | null)?.error
              : undefined;
          if (diagnostic?.reason === 'manifest_dependency_unresolved' && diagnostic.message) {
            onImported(imported, diagnostic.message);
            return;
          }
          const message =
            cause instanceof ApiError && cause.status === 409
              ? replacement
                ? '插件已导入。现有安装已变化，请重新打开导入窗口确认覆盖。'
                : '插件已导入。请在安装管理中检查现有版本，再决定是否升级。'
              : cause instanceof ApiError && cause.status === 403
                ? '插件已导入。当前账号没有安装权限。'
                : '插件已导入。请查看当前安装状态，必要时重试安装。';
          onImported(imported, interfaceCopy(message));
          return;
        }
        const reason =
          cause instanceof ApiError
            ? (cause.body as { error?: { reason?: string } } | null)?.error?.reason
            : undefined;
        if (
          reason === 'manifest_plugin_declaration_unsupported' ||
          reason === 'bundle_contract_required'
        ) {
          setError(standardPluginFailure(reason));
          return;
        }
        const conflict =
          cause instanceof ApiError && cause.status === 409
            ? (cause.body as { error?: ImportConflict } | null)?.error
            : undefined;
        if (
          (conflict?.code === 'skill_version_exists' ||
            conflict?.code === 'archive_version_exists') &&
          typeof conflict.expectedHeadDigest === 'string' &&
          /^sha256:[0-9a-f]{64}$/.test(conflict.expectedHeadDigest)
        ) {
          setHead(conflict.expectedHeadDigest);
          setReplacement(conflict.installation);
          setAlreadyInstalled(conflict.alreadyInstalled === true);
          key.current = createClientIdempotencyKey('standard-plugin-import');
          return;
        }
        setError(
          cause instanceof ApiError
            ? cause.status === 403
              ? interfaceCopy(forbidden)
              : skillOnly
                ? interfaceCopy('导入失败，请检查 SKILL.md 的名称、描述和正文后重试。')
                : '导入未完成，请检查插件内容或稍后重试。'
            : cause instanceof Error
              ? cause.message
              : '导入未完成，请重试。'
        );
      }
    } finally {
      controller.current = null;
      if (mounted.current) setBusy(false);
    }
  };
  const revision = preview?.view.revision;
  const summary = page && pluginImport && !preview.view.assemblyOnly && !reviewing;
  const facts = preview && (
    <dl className="capability-import-facts">
      {(directory || summary) && (
        <div>
          <dt>{interfaceCopy(directory ? '目录' : '插件')}</dt>
          <dd>{directory || localizedAsset(preview.view, language).name}</dd>
        </div>
      )}
      <div>
        <dt>{interfaceCopy(page ? '清单' : '文件')}</dt>
        <dd>
          {
            {
              'keeco-manifest': 'keeco.yaml',
              'agent-plugins': 'plugin.json',
              bundle: 'package.json',
              skill: 'SKILL.md'
            }[preview.format]
          }
        </dd>
      </div>
      {summary && preview.view.version && (
        <div>
          <dt>{interfaceCopy('版本')}</dt>
          <dd>{preview.view.version}</dd>
        </div>
      )}
      {summary && revision && installations && (
        <div>
          <dt>{interfaceCopy('当前状态')}</dt>
          <dd>
            {catalogStatusLabel(
              catalogStatus(
                installations.filter((row) => row.revision.packageKey === revision.packageKey),
                revision
              )
            )}
          </dd>
        </div>
      )}
      {page && !!preview.view.websiteHosts?.length && (
        <div>
          <dt>{interfaceCopy('网站范围')}</dt>
          <dd>{preview.view.websiteHosts.join(' · ')}</dd>
        </div>
      )}
    </dl>
  );
  if (summary)
    return (
      <PluginAddPage title={interfaceCopy('导入插件')} busy={busy} onBack={onClose}>
        <p role="status">
          {interfaceCopy(
            preview.view.websiteHosts?.length
              ? '找到 1 个插件。安装前请核对来源、版本和网站访问范围。'
              : '安装前请核对来源、版本和访问范围。'
          )}
        </p>
        {facts}
        <footer>
          <Button variant="outlined" onClick={() => void select(null)}>
            {interfaceCopy('重新选择')}
          </Button>
          <Button type="primary" onClick={() => setReviewing(true)}>
            {interfaceCopy('查看插件')}
          </Button>
        </footer>
      </PluginAddPage>
    );
  const actions = (
    <>
      <Button className="keeco-decision-cancel" disabled={busy} onClick={onClose}>
        {interfaceCopy(alreadyInstalled ? '关闭' : '取消')}
      </Button>
      {preview && (
        <Button variant="outlined" disabled={busy} onClick={() => void select(null)}>
          {interfaceCopy('重新选择')}
        </Button>
      )}
      {preview &&
        !preview.view.assemblyOnly &&
        !alreadyInstalled &&
        (head ? (
          <ImportVersionConfirmation
            name={preview.view.name}
            skill={!pluginImport}
            overwrite={!!pluginImport}
            busy={busy}
            disabled={!ready}
            onConfirm={submit}
          />
        ) : (
          <Button
            type="primary"
            loading={busy}
            disabled={busy || !ready}
            onClick={() => void submit()}
          >
            {interfaceCopy(submitLabel)}
          </Button>
        ))}
    </>
  );
  const content = (
    <>
      {preview ? (
        <LocalPluginPreviewPanel
          preview={preview}
          notice={
            <>
              {facts}
              {preview.view.rootKind === 'Model' && !alreadyInstalled && (
                <Alert showIcon type="info" title={interfaceCopy(modelServiceInstallNotice)} />
              )}
              {head && !error && (
                <Alert
                  showIcon
                  type={alreadyInstalled ? 'info' : 'warning'}
                  title={interfaceCopy(
                    alreadyInstalled
                      ? '所选安装包与已安装的插件完全一致。'
                      : pluginImport
                        ? '已有同名插件，导入发生冲突。请选择覆盖导入或取消。'
                        : '此技能已有版本。可以保留现有安装并导入新版本。'
                  )}
                />
              )}
            </>
          }
        />
      ) : (
        <div className="capability-import-options">
          <div>
            <strong>{interfaceCopy(skillOnly ? '技能目录' : '插件目录')}</strong>
            <FilePicker
              multiple
              showSelection={false}
              aria-label={interfaceCopy(skillOnly ? '技能目录' : '插件目录')}
              disabled={busy || !ready}
              ref={(node) => {
                node?.setAttribute('webkitdirectory', '');
              }}
              onChange={(event) => select(event.target.files)}
            />
          </div>
          <div>
            <strong>{interfaceCopy(skillOnly ? 'SKILL.md' : '清单或技能文件')}</strong>
            <FilePicker
              accept={skillOnly ? '.md' : '.yaml,.md'}
              showSelection={false}
              aria-label={interfaceCopy(skillOnly ? 'SKILL.md' : '清单或技能文件')}
              disabled={busy || !ready}
              onChange={(event) => select(event.target.files)}
            />
          </div>
        </div>
      )}
      {reading && (
        <StatusNotice as="p" tone="loading" className="capability-import-selection" role="status">
          {interfaceCopy('正在解析安装包…')}
        </StatusNotice>
      )}
      {error && <Alert showIcon type="error" title={error} />}
    </>
  );
  if (page)
    return (
      <PluginAddPage title={interfaceCopy('导入插件')} busy={busy} onBack={onClose}>
        {content}
        <footer>{actions}</footer>
      </PluginAddPage>
    );
  return (
    <Modal
      title={
        preview ? (
          interfaceCopy('导入预览')
        ) : (
          <CapabilityRecordHeader
            compact
            name={interfaceCopy(skillOnly ? '导入本地技能' : '导入插件')}
            icon={<CapabilityCatalogMark category={skillOnly ? 'skills' : 'plugins'} />}
          />
        )
      }
      open
      overlaySize={preview ? 'standard' : 'prompt'}
      onCancel={() => {
        if (!busy) onClose();
      }}
      footer={actions}
    >
      {content}
    </Modal>
  );
}

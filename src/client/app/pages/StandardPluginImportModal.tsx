import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { CapabilityRecordHeader } from '@keeco/components/advanced/market/PluginDetailLayout';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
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
import { installPersonalPlugin } from './pluginInstallationActions';

type Revision = Pick<
  import('./pluginLibraryPresentation').PluginPackage,
  'packageId' | 'packageKey' | 'components'
>;
export function StandardPluginImportModal({
  skillOnly = false,
  onClose,
  onImported
}: {
  skillOnly?: boolean;
  onClose(): void;
  onImported(revision: Revision, installError?: string): void;
}) {
  useInterfaceLanguage();
  const [preview, setPreview] = useState<LocalPluginPreview>();
  const [reading, setReading] = useState(false);
  const readController = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const forbidden = skillOnly
    ? '当前空间不允许导入技能。'
    : '无权管理该范围的插件；企业插件需要相应的企业授权。';
  const [ready, setReady] = useState(false);
  const [head, setHead] = useState<string>();
  const submitLabel = head
    ? '导入新版本'
    : preview?.format === 'skill' || preview?.view.standaloneSkill
      ? '确认导入技能'
      : '确认导入并安装';
  const select = async (selection: FileList | null) => {
    readController.current?.abort();
    setPreview(undefined);
    setError('');
    setHead(undefined);
    key.current = createClientIdempotencyKey('standard-plugin-import');
    const files = Array.from(selection ?? []);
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
    if (!preview || preview.view.assemblyOnly || controller.current || !ready) return;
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
      if (format !== 'skill' && !preview.view.standaloneSkill)
        await installPersonalPlugin(imported.packageId, key.current + ':install');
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
              ? '插件已导入。请在安装管理中检查现有版本，再决定是否升级。'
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
            ? (cause.body as { error?: { code?: string; expectedHeadDigest?: string } } | null)
                ?.error
            : undefined;
        if (
          (conflict?.code === 'skill_version_exists' ||
            conflict?.code === 'archive_version_exists') &&
          typeof conflict.expectedHeadDigest === 'string' &&
          /^sha256:[0-9a-f]{64}$/.test(conflict.expectedHeadDigest)
        ) {
          setHead(conflict.expectedHeadDigest);
          key.current = createClientIdempotencyKey('standard-plugin-import');
          setError(
            conflict.code === 'skill_version_exists'
              ? '此技能已有版本。可以保留现有安装并导入新版本。'
              : interfaceCopy('已存在此发行包。可以导入新版本，再从安装管理中升级。')
          );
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
      overlaySize="standard"
      onCancel={onClose}
      footer={
        <>
          <Button onClick={onClose}>{interfaceCopy('取消')}</Button>
          {preview && (
            <Button disabled={busy} onClick={() => void select(null)}>
              {interfaceCopy('重新选择')}
            </Button>
          )}
          {preview && !preview.view.assemblyOnly && (
            <Button
              type="primary"
              loading={busy}
              disabled={busy || !ready}
              onClick={() => void submit()}
            >
              {interfaceCopy(submitLabel)}
            </Button>
          )}
        </>
      }
    >
      {preview ? (
        <LocalPluginPreviewPanel preview={preview} />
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
    </Modal>
  );
}

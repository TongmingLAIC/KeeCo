import { ResourceIconImage } from '@keeco/shared/icons/ResourceIconImage';
import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Disclosure, GlobalTagList } from '@keeco/components/basic';
import { localizedAsset, localizedAssetTags } from '@keeco/contracts';
import { CapabilityRecordHeader } from '@keeco/components/advanced/market/PluginDetailLayout';
import { ResourceDocument } from '@keeco/components/advanced/resourceDocument/ResourceDocument';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { apiCommand } from '../../shared/api/client';
import { createClientIdempotencyKey } from '../../shared/api/idempotency';
import { ApiError } from '../../shared/api/errors';
import type { LocalPluginPreview } from './localPluginPreview';
import { catalogTagLabels } from './pluginLibraryPresentation';
import './LocalPluginPreviewPanel.css';

function PreviewDocument({ title, markdown }: { title: string; markdown: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure onToggle={(e) => setOpen(e.currentTarget.open)}>
      <Disclosure.Summary>{title}</Disclosure.Summary>
      {open && (
        <ResourceDocument
          markdown={markdown}
          showContents={false}
          components={{ img: ({ alt }) => <span>{alt}</span> }}
        />
      )}
    </Disclosure>
  );
}

function InstallDependency({
  dependency,
  preview
}: {
  dependency: { alias: string; source: string };
  preview: LocalPluginPreview;
}) {
  const [state, setState] = useState<'ready' | 'loading' | 'installed'>('ready');
  const [failure, setFailure] = useState('');
  const key = useRef(createClientIdempotencyKey('manifest-dependency'));
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function install() {
    const file = preview.files.find((file) => file.path === 'keeco.yaml');
    if (!file || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setState('loading');
    setFailure('');
    try {
      await apiCommand(
        '/api/v1/standard-plugins/manifest-dependencies/installations',
        {
          ...dependency,
          parentManifest: new TextDecoder().decode(file.content),
          idempotencyKey: key.current
        },
        { signal: request.signal }
      );
      if (!request.signal.aborted) setState('installed');
    } catch (cause) {
      if (!request.signal.aborted) {
        setState('ready');
        setFailure(
          cause instanceof ApiError && cause.status === 403
            ? '当前账号没有安装权限。'
            : cause instanceof ApiError && cause.status === 409
              ? '当前安装使用其他修订，请在安装管理中核对版本。'
              : '无法安装依赖，请核对清单地址、成员和版本。'
        );
      }
    } finally {
      pending.current = null;
    }
  }
  return (
    <>
      <Button
        disabled={state !== 'ready'}
        loading={state === 'loading'}
        onClick={() => void install()}
      >
        {copy(state === 'installed' ? '已安装' : '安装依赖')}
      </Button>
      {failure && <Alert type="error" title={copy(failure)} />}
    </>
  );
}

export function LocalPluginPreviewPanel({ preview }: { preview: LocalPluginPreview }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  const { view, format } = preview;
  const language = useInterfaceLanguage();
  const root = localizedAsset(view, language);
  const tags = view.localizedTags
    ? catalogTagLabels(view.localizedTags, language)
    : localizedAssetTags(view, language).map((tag) => tag.label);
  const groups = view.groups.filter((group) => group.members.length);
  const formatName = {
    'agent-plugins': 'Agent Plugins 1.0.0',
    bundle: 'KeeCo Bundle',
    'keeco-manifest': 'KeeCo v1alpha1',
    skill: 'Agent Skills'
  }[format];
  return (
    <section className="local-plugin-preview" aria-label={copy('导入预览')}>
      <CapabilityRecordHeader
        compact
        headingRef={heading}
        name={root.name}
        titleTags={tags.length > 0 && <GlobalTagList labels={tags} size="small" />}
        icon={
          <ResourceIconImage src={view.icon} size={32} className="capability-mark">
            <CapabilityCatalogMark
              category={format === 'skill' || view.standaloneSkill ? 'skills' : 'plugins'}
            />
          </ResourceIconImage>
        }
        description={root.description}
        publisher={[view.publisher, view.version && copy('版本 {{v0}}', { v0: view.version })]
          .filter(Boolean)
          .join(' · ')}
      />
      <p className="local-plugin-preview-source">
        {formatName} · {copy('{{count}} 个文件', { count: preview.files.length })}
      </p>
      {groups.map((group) => (
        <section key={group.label}>
          <h3>{copy(group.label)}</h3>
          <ul>
            {group.members.map((member, index) => {
              const text = localizedAsset(member, language);
              const description = [member.transport, text.description].filter(Boolean).join(' · ');
              const labels = localizedAssetTags(member, language).map((tag) => tag.label);
              return (
                <li key={member.key ?? index}>
                  {member.icon && (
                    <ResourceIconImage
                      src={member.icon}
                      size={19}
                      className="local-plugin-member-icon"
                    />
                  )}
                  <strong>{text.name}</strong>
                  {description && <p>{description}</p>}
                  {labels.length > 0 && <GlobalTagList labels={labels} size="small" />}
                  {member.dependency && (
                    <InstallDependency dependency={member.dependency} preview={preview} />
                  )}
                  {member.markdown && (
                    <PreviewDocument title={copy('查看技能说明')} markdown={member.markdown} />
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      {!groups.length && format !== 'keeco-manifest' && <p>{copy('未识别到可用组件。')}</p>}
      {preview.readme && (
        <PreviewDocument title={copy('插件说明（README）')} markdown={preview.readme} />
      )}
      {view.warnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          title={copy('解析提示')}
          description={
            <ul>
              {view.warnings.map((warning, index) => (
                <li key={index}>{format === 'keeco-manifest' ? copy(warning) : warning}</li>
              ))}
            </ul>
          }
        />
      )}
    </section>
  );
}

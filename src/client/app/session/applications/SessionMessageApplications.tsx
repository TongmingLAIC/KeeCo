import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { appSessionSnapshotsSchema, sessionPluginHistorySchema } from '@keeco/contracts';
import { ConversationDisclosure } from '@keeco/components/advanced/ConversationContent';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PluginIdentityIcon } from '../../plugins/catalog/PluginIdentityIcon';
import { pluginOperation } from '../../plugins/catalog/sessionPluginOperation';
import { SessionMessagePluginReferences } from './SessionMessagePluginReferences';
import './sessionMessageApplications.css';

/** Historical presentation only: no catalogue requests and no executable grants. */
export function SessionMessageApplications({ value }: { value: unknown }) {
  useInterfaceLanguage();
  if (value === undefined) return null;
  const parsed = appSessionSnapshotsSchema.safeParse(value);
  if (!parsed.success)
    return (
      <StatusNotice as="p" tone="warning" role="status">
        {copy('应用记录无法读取，请刷新会话重试。')}
      </StatusNotice>
    );
  if (!parsed.data.length) return null;
  return (
    <ConversationDisclosure className="session-message-applications">
      <ConversationDisclosure.Summary>
        {copy('本轮应用')} · {parsed.data.map((app) => app.name).join('、')}
      </ConversationDisclosure.Summary>
      <p>{copy('发送时选择的功能，实际调用见过程记录。')}</p>
      <ul>
        {parsed.data.map((app) => (
          <li key={app.installationId}>
            <strong>{app.name}</strong> · {copy('版本')} {app.version}
            <ul aria-label={copy('{{v0}}的所选功能', { v0: app.name })}>
              {app.capabilities.map((capability) => (
                <li key={capability.id}>{capability.title}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </ConversationDisclosure>
  );
}

export function SessionMessagePlugins({ value }: { value: unknown }) {
  useInterfaceLanguage();
  if (value === undefined) return null;
  const result = sessionPluginHistorySchema.safeParse(value);
  if (!result.success)
    return (
      <StatusNotice as="span" tone="warning" role="status">
        {copy('插件记录无法读取，请刷新会话重试。')}
      </StatusNotice>
    );
  if (!result.data.length) return null;
  const plugins = result.data.map((row, index) => ({
    index,
    info: {
      name: row.name,
      mark: row.product ? <PluginIdentityIcon product={row.product} /> : undefined,
      version: row.version,
      summary: row.product?.summary,
      publisher: row.product?.publisher,
      capabilities: row.operations.map((operation, index) => ({
        id: String(index),
        name: pluginOperation(operation, row.product).name
      }))
    }
  }));
  return <SessionMessagePluginReferences references={plugins} allReferences={plugins} />;
}

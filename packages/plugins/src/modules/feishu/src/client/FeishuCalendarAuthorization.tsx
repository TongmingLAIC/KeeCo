import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button } from '@keeco/components/basic';
import { feishuResourcesApi } from '@keeco/plugins/feishu/client/resourceApi';
import { useFeishuResourceClient } from '@keeco/plugins/feishu/client/useFeishuResourceClient';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { ExternalAuthorization } from './ExternalAuthorization';

const copy = (value: string) => interfaceCopy(value);
type Operation = 'read' | 'update' | 'delete';
type Authorization = Awaited<ReturnType<typeof feishuResourcesApi.feishuAuthorization>>;
const operations = [
  ['read', '读取日历授权'],
  ['update', '修改日程授权'],
  ['delete', '删除日程授权']
] as const;

/** Platform consent stays tied to the installed App and external identity. It
 * does not grant a KeeCo domain permission or change selected calendars. */
export function FeishuCalendarAuthorization({
  installationId,
  disabled
}: {
  installationId: string;
  disabled: boolean;
}) {
  const generation = useRef(0);
  const api = useFeishuResourceClient();
  const [pending, setPending] = useState<Operation | null>(null);
  const [authorization, setAuthorization] = useState<{
    operation: Operation;
    value: Authorization;
    generation: number;
  } | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => {
    generation.current++;
    setPending(null);
    setAuthorization(null);
    setMessage(null);
    return () => {
      generation.current++;
    };
  }, [installationId, disabled]);
  async function check(operation: Operation, completed = false) {
    const saved = generation.current;
    setPending(operation);
    setMessage(null);
    try {
      const value = await api.feishuAuthorization(installationId, undefined, operation);
      if (saved !== generation.current) return;
      const usable =
        value.status === 'active' &&
        value.missingScopes.length === 0 &&
        (!value.expiresAt || Date.parse(value.expiresAt) > Date.now());
      if (usable) {
        setMessage({
          text: '飞书授权已具备所选范围；使用时仍需日程权限与日历访问权限。',
          error: false
        });
      } else if (completed) {
        setMessage({ text: '飞书尚未授予所需范围，请检查平台权限后重试。', error: true });
      } else {
        setAuthorization({ operation, value, generation: saved });
      }
    } catch {
      if (saved === generation.current)
        setMessage({ text: '无法读取此项授权，请检查安装版本与用户授权后重试。', error: true });
    } finally {
      if (saved === generation.current) setPending(null);
    }
  }
  return (
    <section className="plugin-resource-section">
      <h2>{copy('日历授权')}</h2>
      <div className="plugin-resource-permission-actions">
        {operations.map(([operation, label]) => (
          <Button
            key={operation}
            variant="outlined"
            disabled={disabled || pending !== null || authorization !== null}
            loading={pending === operation}
            onClick={() => void check(operation)}
          >
            {copy(label)}
          </Button>
        ))}
      </div>
      {message && (
        <StatusNotice
          as="p"
          tone={message.error ? 'error' : 'info'}
          role={message.error ? 'alert' : 'status'}
        >
          {copy(message.text)}
        </StatusNotice>
      )}
      {authorization && !disabled && (
        <ExternalAuthorization
          authMethod={authorization.value.authMethod}
          requestedScopes={authorization.value.requestedScopes}
          appId={authorization.value.providerAppId}
          connectionId={authorization.value.connectionId}
          onClose={() => {
            generation.current++;
            setAuthorization(null);
          }}
          onAuthorized={(connection) => {
            if (
              generation.current !== authorization.generation ||
              connection.connectionId !== authorization.value.connectionId ||
              connection.appId !== authorization.value.providerAppId
            )
              return;
            setAuthorization(null);
            void check(authorization.operation, true);
          }}
        />
      )}
    </section>
  );
}

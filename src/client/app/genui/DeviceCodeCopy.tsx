import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './DeviceCodeCopy.css';

const sources = {
  'device.sms.read': 'sms',
  'device.mms.read': 'mms',
  'device.systemNotifications.read': 'notification'
} as const;

/** The run only ever holds the masked message. The person's tap has the phone read that one
 * message again and put its code on the clipboard; the code never comes back to this page. */
export function DeviceCodeCopy({ tool, result }: { tool: unknown; result: unknown }) {
  if (typeof tool !== 'string' || !Object.hasOwn(sources, tool)) return null;
  const source = sources[tool as keyof typeof sources];
  const output =
    result && typeof result === 'object' && 'value' in result
      ? (result as { value: unknown }).value
      : result;
  const records = (
    output && typeof output === 'object' && 'records' in output && Array.isArray(output.records)
      ? (output.records as Record<string, unknown>[])
      : []
  ).filter((record) => record?.redacted === true && typeof record.ref === 'string');
  return records.length ? <CodeActions source={source} records={records} /> : null;
}

function CodeActions({
  source,
  records
}: {
  source: (typeof sources)[keyof typeof sources];
  records: Record<string, unknown>[];
}) {
  const supported = useQuery({
    queryKey: ['mobile-device', 'capabilities'],
    queryFn: ({ signal }) => mobileDeviceCapabilities(signal)
  });
  const copy = useMutation({
    mutationFn: (ref: string) => performMobileDeviceAction('code.copy', { source, ref })
  });
  if (!supported.data?.includes('code.copy')) return null;
  return (
    <ul className="device-code-copy" aria-label={interfaceCopy('验证码')}>
      {records.map((record) => {
        const ref = record.ref as string;
        return (
          <li key={ref}>
            <span>{String(record.body ?? record.text ?? record.title ?? '')}</span>
            <Button htmlType="button" disabled={copy.isPending} onClick={() => copy.mutate(ref)}>
              {interfaceCopy(
                copy.isSuccess && copy.variables === ref ? '已复制验证码' : '复制验证码'
              )}
            </Button>
          </li>
        );
      })}
      {copy.isError && (
        <li>
          <StatusNotice tone="error">
            {copy.error instanceof Error ? copy.error.message : interfaceCopy('操作失败')}
          </StatusNotice>
        </li>
      )}
    </ul>
  );
}

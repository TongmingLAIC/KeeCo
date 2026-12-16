import { Select } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export type PeerNetworkDuration = number | 'auto';

export function peerNetworkDurationInput(duration: PeerNetworkDuration, enabled = true) {
  return {
    ttlSeconds: duration === 'auto' ? 3600 : duration,
    ...(enabled && duration === 'auto' ? { autoRenew: true } : {})
  };
}

export function PeerNetworkDurationField({
  value,
  onChange,
  disabled
}: {
  value: PeerNetworkDuration;
  onChange(value: PeerNetworkDuration): void;
  disabled: boolean;
}) {
  return (
    <>
      <label>
        {interfaceCopy('允许连接多久')}
        <Select
          aria-label={interfaceCopy('允许连接多久')}
          disabled={disabled}
          value={value}
          onChange={onChange}
          options={[
            { value: 900, label: interfaceCopy('15 分钟') },
            { value: 3600, label: interfaceCopy('1 小时') },
            { value: 86400, label: interfaceCopy('24 小时') },
            { value: 'auto', label: interfaceCopy('持续允许') }
          ]}
        />
      </label>
      {value === 'auto' && (
        <p>
          {interfaceCopy(
            '双方都选择“持续允许”后才会自动续期。任一方可随时停止跨网络连接，资源访问仍需单独授权。'
          )}
        </p>
      )}
    </>
  );
}

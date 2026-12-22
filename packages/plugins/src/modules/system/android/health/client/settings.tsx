import type { DeviceSettingsProps } from '../../../../system-shared/client/DeviceControls';
import { HealthSettings } from '../../../../system-shared/client/HealthSettings';

export default function AndroidHealth(props: DeviceSettingsProps) {
  return (
    <HealthSettings
      {...props}
      permissionDenied="未获读取权限。请在 Health Connect 的“应用权限”中选择 KeeCo，允许读取该项后重试。"
    />
  );
}

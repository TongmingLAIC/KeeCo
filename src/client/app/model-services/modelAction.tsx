import { modelProtocolRole } from '@keeco/contracts/model-protocol';
import { ModelExtensionAction } from './ModelExtensionAction';
import { ModelRealtimeAction } from './ModelRealtimeAction';
import { ModelVideoAction } from './ModelVideoAction';

export function hasModelAction(protocols?: readonly string[]) {
  return protocols?.some((protocol) =>
    ['extension', 'realtime', 'video'].includes(modelProtocolRole(protocol) ?? '')
  );
}

export function ModelActions({
  protocols,
  ...props
}: {
  protocols: readonly string[] | undefined;
  model: string;
  disabled?: boolean;
}) {
  const video = protocols?.find((protocol) => modelProtocolRole(protocol) === 'video');
  return (
    <>
      {protocols?.includes('model.extension') && <ModelExtensionAction {...props} />}
      {protocols?.includes('model.realtime') && <ModelRealtimeAction {...props} />}
      {video && <ModelVideoAction {...props} protocol={video} />}
    </>
  );
}

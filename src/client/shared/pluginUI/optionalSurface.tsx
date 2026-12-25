import type { ComponentType } from 'react';
import { interfaceCopy } from '../interfaceCopy';

export function UnavailableSurface() {
  return <div role="status">{interfaceCopy('当前入口不可用。')}</div>;
}

export function UnavailableDialog({ open }: { open: boolean }) {
  return open ? <UnavailableSurface /> : null;
}

export function optionalSurface<Service, Props extends object>(
  service: Service | undefined,
  View: ComponentType<Props & { provided: Service }>
): ComponentType<Props> {
  return service === undefined
    ? UnavailableSurface
    : function ProvidedSurface(props: Props) {
        return <View {...props} provided={service} />;
      };
}

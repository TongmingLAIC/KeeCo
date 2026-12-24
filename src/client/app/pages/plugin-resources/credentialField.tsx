import { useCallback, useRef, useState, type ComponentType } from 'react';
import type { CredentialFieldProps } from '@keeco/shared/pluginUI/credentialField';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';

const Field = optionalContribution<ComponentType<CredentialFieldProps>>(
  'catalog.credentialField',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.credentialField.ts',
    { eager: true, import: 'default' }
  )
);
export function CredentialReferenceField(props: CredentialFieldProps) {
  return Field ? (
    <Field {...props} />
  ) : (
    <StatusNotice tone="warning" role="alert">
      {interfaceCopy('当前入口不可用。')}
    </StatusNotice>
  );
}

export function useAppStoreCredentialPending() {
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const report = useCallback((field: string, active: boolean) => {
    if (active) pending.current.add(field);
    else pending.current.delete(field);
    setBusy(pending.current.size > 0);
  }, []);
  return { busy, report, isBusy: () => pending.current.size > 0 };
}

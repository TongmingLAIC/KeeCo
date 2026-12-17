import { tenantModalSlots } from './TenantFormLayout';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { useEffect } from 'react';
import { useBlocker } from 'react-router-dom';
import { TriangleAlert } from 'lucide-react';
import { DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { Modal } from '@keeco/components/basic';

/** Mounted only while a tenant form has unsaved changes. */
export function TenantDraftGuard({
  closing,
  saving,
  onStay,
  onDiscard,
  originalName
}: {
  closing: boolean;
  saving: boolean;
  onStay: () => void;
  onDiscard: () => void;
  originalName?: string;
}) {
  const drafts = useManagementDraft(true, saving, true);
  const blocker = useBlocker(() => !drafts?.approved());
  useEffect(() => {
    const confirmUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', confirmUnload);
    return () => window.removeEventListener('beforeunload', confirmUnload);
  }, []);
  return (
    <Modal
      classNames={tenantModalSlots}
      open={closing || blocker.state === 'blocked'}
      className="platform-record-overlay"
      title={
        <DetailSummary
          icon={<TriangleAlert size={20} aria-hidden />}
          title={
            saving ? '正在保存更改' : originalName ? '放弃修改企业名称？' : '放弃未保存的更改？'
          }
        />
      }
      okText="放弃更改"
      cancelText={saving ? '继续等待' : '继续编辑'}
      cancelButtonProps={{ variant: 'outlined' }}
      okButtonProps={{ danger: !originalName, disabled: saving }}
      onOk={() => {
        onDiscard();
        if (blocker.state === 'blocked') blocker.proceed();
      }}
      onCancel={() => {
        onStay();
        if (blocker.state === 'blocked') blocker.reset();
      }}
    >
      {!saving && originalName && (
        <>
          <p>放弃后，刚才填写的新名称不会保存。</p>
          <FieldGrid columns={1} items={[{ label: '保留名称', value: originalName }]} />
        </>
      )}
    </Modal>
  );
}

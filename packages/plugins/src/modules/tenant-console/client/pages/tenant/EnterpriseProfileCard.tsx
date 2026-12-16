import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Input, Modal } from '@keeco/components/basic';
import { useCan, useCurrentUser } from '@keeco/shared/auth';
import { apiRequest } from '@keeco/shared/api/client';

export function EnterpriseProfileCard() {
  const canEdit = useCan('tenant.manage');
  const user = useCurrentUser();
  const profile = useQuery({
    queryKey: ['enterprise-management-profile', user?.tenantId],
    queryFn: () => apiRequest<{ id: string; name: string }>('/api/v1/org/profile')
  });
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await apiRequest('/api/v1/org/profile', { method: 'POST', body: { name: name.trim() } });
      await profile.refetch();
      setEditing(false);
    } catch {
      setError('企业名称暂时未能保存，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="企业资料">
      <h2>{profile.data?.name ?? '企业资料'}</h2>
      {profile.isError && (
        <StatusNotice as="p" tone="warning" role="alert">
          企业资料暂时无法读取。
        </StatusNotice>
      )}
      {canEdit && profile.data && (
        <Button
          type="text"
          onClick={() => {
            setName(profile.data.name);
            setError('');
            setEditing(true);
          }}
        >
          编辑企业名称
        </Button>
      )}
      <Modal
        title="编辑企业名称"
        open={editing}
        overlaySize="compact"
        onCancel={() => {
          if (!busy) setEditing(false);
        }}
        onOk={() => void save()}
        confirmLoading={busy}
        okButtonProps={{ disabled: !name.trim() }}
        okText="保存"
        cancelText="取消"
      >
        <p>名称会展示在成员的企业资源卡片中。</p>
        <label>
          企业名称
          <Input
            aria-label="企业名称"
            value={name}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </Modal>
    </section>
  );
}

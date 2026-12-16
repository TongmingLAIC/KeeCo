export const tenantModalSlots = {
  container: 'tenant-modal-container',
  header: 'tenant-modal-header',
  close: 'tenant-modal-close',
  body: 'tenant-modal-body',
  footer: 'tenant-modal-footer'
};

export const tenantRecordForm = {
  requiredMark: false,
  layout: 'horizontal',
  labelAlign: 'left',
  className: 'platform-record-form',
  labelCol: { className: 'tenant-form-label' },
  colon: false,
  clearOnDestroy: true
} as const;

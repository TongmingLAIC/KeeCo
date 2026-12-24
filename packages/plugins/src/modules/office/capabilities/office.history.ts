export {
  OFFICE_COMMITTED_RECEIPT_OPERATIONS,
  isOfficeCommittedReceiptOperation,
  isOfficeCommittedTool,
  openOfficeDeliverables,
  savedOfficeDocuments,
  officeReceipt,
  verifyOfficeUndoRevisions,
  officeReceiptAttachmentProof,
  createOfficeEvidenceAuthorizer,
  officeHistoryView,
  officeHistoryInspectionView,
  officeHistoryFact
} from '../host/history.js';
export type {
  OfficeCommittedReceiptOperation,
  OpenOfficeDeliverable,
  OfficeHistoryEntry,
  OfficeHistoryLedger,
  OfficeReceiptAttachmentMetadata
} from '../host/history.js';

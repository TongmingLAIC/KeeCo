import { collaborationTools } from './collaboration-mcp.js';
import { driveSubscriptions, driveTransfers } from './drive-mcp.js';
import { attachmentTools } from './attachment-mcp.js';
import { moveFile } from './move-mcp.js';
import { tableWrites } from './table-mcp.js';
import { okrTools } from './okr-mcp.js';
import { slideReverts } from './slides-mcp.js';
import { createDraft, getDraft, sendDraft } from './mail-mcp.js';
import { sendMedia, sendPost } from './inbox-mcp.js';

const entries = [
  ...tableWrites,
  ...okrTools,
  ...slideReverts,
  ...driveTransfers,
  ...driveSubscriptions,
  ...attachmentTools,
  moveFile,
  createDraft,
  getDraft,
  sendDraft,
  sendPost,
  sendMedia,
  ...collaborationTools
];
export const localCatalog = new Map(entries.map((entry) => [entry.operation.name, entry]));

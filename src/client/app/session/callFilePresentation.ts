import { recordedTools } from '../plugins/recordedTools';
import { toolMetadata } from '../plugins/sessionCalls';
import type { SavedProjectFile, CallFilePreview } from '@keeco/shared/pluginUI/callPresentation';
export type { SavedProjectFile } from '@keeco/shared/pluginUI/callPresentation';
import { currentCapabilityId } from '@keeco/contracts';
import {
  callFileCategory,
  decodeCallValue,
  formatCallValue,
  presentCall,
  record
} from './callPresentation';
import type { SessionItemView } from './types';

export interface CallFile {
  name: string;
  path: string;
  projectChangePath?: string;
  projectReadPath?: string;
  documentId?: string | undefined;
  resourceId?: string | undefined;
  versionRef?: string | undefined;
  content?: string | undefined;
  links?: CallFilePreview['links'];
}

/** Recognize the project file owner's mutation receipt, including native envelopes. */
export function savedProjectFile(item: SessionItemView): SavedProjectFile | undefined {
  const payload = item.payload;
  const data = record(payload);
  if (data?.externalActivity) return;
  const identity = data?.tool ?? data?.title;
  const tool = typeof identity === 'string' ? currentCapabilityId(identity) : undefined;
  const saved = tool && toolMetadata(tool)?.savedFile;
  if (!saved) return;
  const call = presentCall(payload);
  if (call.identity !== tool || call.status !== 'succeeded' || call.error) return;
  return saved(item.itemId, call.callResult);
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Use file identities from the tool receipt, never infer a resource from prose. */
export function callFile(
  item: SessionItemView,
  descendants: readonly SessionItemView[]
): CallFile | undefined {
  const payload = record(item.payload);
  const receipt = record(decodeCallValue(payload?.receipt ?? payload?.detail));
  const plugin = recordedTools.owner(payload?.tool);
  const pluginReceipt = payload && plugin?.decode(payload);
  const parameters = pluginReceipt?.parameters ?? record(decodeCallValue(receipt?.parameters));
  const args = record(decodeCallValue(parameters?.arguments)) ?? parameters;
  const output = pluginReceipt ? pluginReceipt.output : decodeCallValue(receipt?.output);
  const fields = record(output);
  const view = presentCall(item.payload);
  const metadata = toolMetadata(view.identity);
  const preview = view.status === 'succeeded' && metadata?.preview?.(fields);
  if (preview) return preview;
  const document = pluginReceipt?.document;
  const documentId = string(document?.documentId ?? document?.targetId);
  const resource = ['session.resource.read', 'session.resource.link'].includes(view.identity);
  const resourceId = resource ? string(args?.resourceId) : undefined;
  const result = record(view.output);
  const completed = ['succeeded', 'completed'].includes(view.status) && fields?.isError !== true;
  const projectChangePath = completed ? metadata?.changedPath?.(result, args) : undefined;
  const path =
    projectChangePath ??
    string(fields?.path ?? fields?.filePath ?? args?.path ?? args?.filePath ?? args?.file_path) ??
    (['fileRead', 'fileWrite'].includes(view.activity?.action ?? '')
      ? string(view.activity?.target)
      : undefined);
  const projectReadPath = completed ? metadata?.readPath?.(path) : undefined;
  const name = document
    ? (document.name ?? plugin?.targetName?.(item, descendants))
    : (path?.split(/[\\/]/).filter(Boolean).pop() ??
      (resource ? string(fields?.sourceName ?? fields?.name) : undefined));
  if (!name) return;
  const fileCategory = callFileCategory(view);
  if (!document && !resource && !fileCategory) return;
  const cwd = string(args?.workdir ?? args?.cwd ?? receipt?.workdir);
  const fullPath =
    path && cwd && !/^(?:[/\\]|[a-z]:[\\/])/i.test(path)
      ? `${cwd.replace(/[\\/]$/, '')}/${path}`
      : path;
  const text =
    typeof view.output === 'string'
      ? view.output
      : (result?.text ?? result?.content ?? fields?.text ?? fields?.content);
  return {
    name,
    path: fullPath ?? string(fields?.sourcePath) ?? name,
    ...(projectChangePath ? { projectChangePath } : {}),
    ...(projectReadPath ? { projectReadPath } : {}),
    documentId,
    resourceId,
    versionRef: resource ? string(args?.versionRef) : undefined,
    content:
      view.documentText ??
      (typeof text === 'string' ? text : undefined) ??
      (fileCategory === 'edit' ? string(args?.content ?? args?.text) : undefined)
  };
}

/** Display actual terminal streams without their transport envelope. */
export function callOutputText(output: unknown): string {
  const fields = record(output);
  if (fields && (typeof fields.stdout === 'string' || typeof fields.stderr === 'string')) {
    return [fields.stdout, fields.stderr]
      .filter((value) => typeof value === 'string' && value.length > 0)
      .join('\n');
  }
  return formatCallValue(output);
}

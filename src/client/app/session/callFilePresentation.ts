import { currentCapabilityId, projectFilePathSchema } from '@keeco/contracts';
import {
  callFileCategory,
  decodeCallValue,
  formatCallValue,
  officeTargetName,
  officeFileName,
  officeCallReceipt,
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
  reportId?: string;
}

export interface SavedProjectFile {
  itemId: string;
  path: string;
  version: number;
  digest: string;
}

/** Recognize the project file owner's mutation receipt, including native envelopes. */
export function savedProjectFile(item: SessionItemView): SavedProjectFile | undefined {
  const payload = item.payload;
  const data = record(payload);
  if (data?.externalActivity) return;
  const identity = data?.tool ?? data?.title;
  const tool = typeof identity === 'string' ? currentCapabilityId(identity) : undefined;
  if (tool !== 'workspace.files.write' && tool !== 'workspace.files.edit') return;
  const call = presentCall(payload);
  if (call.identity !== tool || call.status !== 'succeeded' || call.error) return;
  const file = record(record(call.callResult)?.file);
  if (!file || file.lifecycle !== 'alive') return;
  const { path, version, digest } = file;
  if (
    typeof path !== 'string' ||
    !projectFilePathSchema.safeParse(path).success ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof digest !== 'string' ||
    !/^(?:sha256:)?[a-f0-9]{64}$/.test(digest)
  )
    return;
  return { itemId: item.itemId, path, version, digest };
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
  const officeReceipt = officeCallReceipt(payload);
  const parameters = officeReceipt?.parameters ?? record(decodeCallValue(receipt?.parameters));
  const args = record(decodeCallValue(parameters?.arguments)) ?? parameters;
  const output = officeReceipt ? officeReceipt.output : decodeCallValue(receipt?.output);
  const fields = record(output);
  const view = presentCall(item.payload);
  if (
    view.identity === 'report.html' &&
    view.status === 'succeeded' &&
    fields?.saved === true &&
    typeof fields.artifactId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(fields.artifactId)
  )
    return {
      name: string(fields.title) ?? 'HTML 报告',
      path: '已保存的 HTML 报告',
      reportId: fields.artifactId
    };
  const office = Boolean(officeReceipt);
  const documentId = office ? string(fields?.documentId ?? args?.documentId) : undefined;
  const resource = ['session.resource.read', 'session.resource.link'].includes(view.identity);
  const resourceId = resource ? string(args?.resourceId) : undefined;
  const result = record(view.output);
  let projectChangePath: string | undefined;
  if (
    ['succeeded', 'completed'].includes(view.status) &&
    fields?.isError !== true &&
    (['workspace.files.write', 'workspace.files.edit', 'workspace.files.remove'].includes(
      view.identity
    ) ||
      (view.identity === 'workspace.files.remove_node' && result?.kind === 'file'))
  ) {
    projectChangePath = projectFilePathSchema.safeParse(
      record(result?.file)?.path ?? result?.path ?? args?.path
    ).data;
  }
  const path =
    projectChangePath ??
    string(fields?.path ?? fields?.filePath ?? args?.path ?? args?.filePath ?? args?.file_path) ??
    (['fileRead', 'fileWrite'].includes(view.activity?.action ?? '')
      ? string(view.activity?.target)
      : undefined);
  const projectReadPath =
    view.identity === 'workspace.files.read' &&
    ['succeeded', 'completed'].includes(view.status) &&
    fields?.isError !== true
      ? projectFilePathSchema.safeParse(path).data
      : undefined;
  const name = office
    ? (officeFileName(fields) ?? officeTargetName(item, descendants))
    : (path?.split(/[\\/]/).filter(Boolean).pop() ??
      (resource ? string(fields?.sourceName ?? fields?.name) : undefined));
  if (!name) return;
  const fileCategory = callFileCategory(view);
  if (!office && !resource && !fileCategory) return;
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

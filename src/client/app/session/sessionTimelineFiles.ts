import {
  projectFilePathSchema,
  SESSION_PROJECT_FILE_PREFIX,
  sessionProjectFileReference,
  type SessionResourceLink
} from '@keeco/contracts';
import { isOlderArtifactVersion } from '../../shared/domain/artifactPayload';
import { officeCallReceipt, officeArtifactReceipt, record } from './callPresentation';
import type { SavedProjectFile } from './callFilePresentation';
import type { PresentationEntry, TurnEntry } from './timelinePresentation';
import type { SessionItemView } from './types';

export type TimelineFile = Pick<
  SessionResourceLink,
  | 'linkId'
  | 'sessionId'
  | 'resourceId'
  | 'versionRef'
  | 'sourceRef'
  | 'linkedAt'
  | 'answeringInputSeq'
  | 'projectFilePath'
>;

export function deliveryProjectFile(link: TimelineFile): SavedProjectFile | undefined {
  if (!link.projectFilePath || !link.resourceId.startsWith(SESSION_PROJECT_FILE_PREFIX)) return;
  const itemId = link.resourceId.slice(SESSION_PROJECT_FILE_PREFIX.length);
  const revision = /^v([1-9]\d*):([a-f0-9]{64})$/.exec(link.versionRef);
  if (
    !itemId ||
    !revision ||
    !Number.isSafeInteger(Number(revision[1])) ||
    !projectFilePathSchema.safeParse(link.projectFilePath).success
  )
    return;
  return { itemId, path: link.projectFilePath, version: Number(revision[1]), digest: revision[2]! };
}

export function visibleSessionFiles(
  sessionId: string,
  items: readonly SessionItemView[],
  links: readonly SessionResourceLink[] | undefined
) {
  const removed = new Set<string>();
  const notices: TimelineFile[] = [];
  for (const item of items) {
    if (item.sessionId !== sessionId || item.kind !== 'resource_notice') continue;
    const p = record(item.payload);
    if (!p || p.relation !== 'artifact_delivery') continue;
    const linkId = typeof p.linkId === 'string' ? p.linkId : item.itemId.replace(/^resource:/, '');
    if (p.unlinked || p.lastEventType === 'resource.unlinked') {
      removed.add(linkId);
    } else if (typeof p.resourceId === 'string' && typeof p.versionRef === 'string') {
      notices.push({
        linkId,
        sessionId,
        resourceId: p.resourceId,
        versionRef: p.versionRef,
        sourceRef: typeof p.sourceRef === 'string' ? p.sourceRef : '',
        linkedAt: typeof p.timelineAt === 'string' ? p.timelineAt : '',
        ...(typeof p.answeringInputSeq === 'number'
          ? { answeringInputSeq: p.answeringInputSeq }
          : {})
      });
    }
  }
  const deliveries =
    links?.filter(
      (link) =>
        link.sessionId === sessionId && link.relation === 'artifact_delivery' && !link.unlinkedAt
    ) ?? notices;
  return deliveries.filter((link) => !removed.has(link.linkId));
}

interface FileRound {
  key: string;
  head?: SessionItemView;
  entries: PresentationEntry[];
}

// The input visibility floor can predate the answering input. Only the answering
// sequence or an exact producer reference identifies a reply.
export function placeSessionFiles(
  sessionId: string,
  rounds: readonly FileRound[],
  items: readonly SessionItemView[],
  links: readonly TimelineFile[]
) {
  const byRound = new Map<string, TimelineFile[]>();
  const projectFilesByTurn = new Map<TurnEntry, readonly SavedProjectFile[]>();
  const byTurn = new Map<TurnEntry, TimelineFile[]>();
  const placed = { byRound, byTurn, projectFilesByTurn };
  if (!links.length) return placed;
  const projectTurns = new Map<string, TurnEntry>();
  const turnsByRound = new Map<string, TurnEntry[]>();
  const sourceTurns = new Map<string, TurnEntry>();
  const projectKey = (round: string, path: string) => JSON.stringify([round, path]);
  const destinations = new Map<string, string | null>();
  const place = (ref: unknown, round: string) => {
    if (typeof ref !== 'string' || !ref) return;
    if (!destinations.has(ref)) destinations.set(ref, round);
    else if (destinations.get(ref) !== round) destinations.set(ref, null);
  };
  const displayed = new Set<string>();
  const visibleVersions = new Set<string>();
  const latestPlaced = new Map<string, string>();
  const notePlaced = (id: string, version: string) => {
    if (!isOlderArtifactVersion(version, latestPlaced.get(id))) latestPlaced.set(id, version);
  };
  const locateItem = (item: SessionItemView, round: string) => {
    const p = record(item.payload);
    place(item.itemId, round);
    place('message:' + item.itemId, round);
    if (typeof p?.callId === 'string') place('call:' + p.callId, round);
    if (typeof p?.runId === 'string') place('run:' + p.runId, round);
    if (item.kind === 'user_message') {
      if (typeof p?.inputId === 'string') place('input:' + p.inputId, round);
      const seq = p?.answeringInputSeq ?? p?.inputSeq ?? item.process?.inputSeq;
      if (typeof seq === 'number') place('seq:' + seq, round);
    }
    if (item.kind === 'call' && p && ['succeeded', 'completed'].includes(String(p.status))) {
      const receipt = officeCallReceipt(p);
      const output = record(receipt?.output);
      const version =
        receipt?.operation === 'export' &&
        typeof output?.documentId === 'string' &&
        Number.isSafeInteger(output.version) &&
        Number(output.version) > 0 &&
        typeof output.digest === 'string' &&
        /^(?:sha256:)?[a-f0-9]{64}$/.test(output.digest)
          ? { resourceId: 'document:' + output.documentId, versionRef: 'v' + output.version }
          : receipt && officeArtifactReceipt(item);
      if (version)
        place('file-version:' + JSON.stringify([version.resourceId, version.versionRef]), round);
    }
    if (item.kind === 'artifact_version') {
      displayed.add(JSON.stringify([round, p?.resourceId, p?.versionRef]));
      visibleVersions.add(JSON.stringify([p?.resourceId, p?.versionRef]));
      if (typeof p?.resourceId === 'string' && typeof p.versionRef === 'string')
        notePlaced(p.resourceId, p.versionRef);
    }
  };
  for (const round of rounds) {
    if (round.head) locateItem(round.head, round.key);
    for (const entry of round.entries) {
      if (entry.kind === 'item') locateItem(entry.item, round.key);
      if (entry.kind !== 'turn') continue;
      const turns = turnsByRound.get(round.key) ?? [];
      turns.push(entry);
      turnsByRound.set(round.key, turns);
      for (const file of entry.projectFiles ?? []) {
        projectTurns.set(projectKey(round.key, file.path), entry);
        const ref = sessionProjectFileReference(file.itemId, file.version, file.digest);
        place(file.itemId, round.key);
        displayed.add(JSON.stringify([round.key, ref.resourceId, ref.versionRef]));
        visibleVersions.add(JSON.stringify([ref.resourceId, ref.versionRef]));
      }
      for (const run of entry.runIds ?? []) place('run:' + run, round.key);
      if (entry.inputSeq) place('seq:' + entry.inputSeq, round.key);
      const references = [
        entry.answer,
        ...entry.inline,
        ...entry.files,
        ...entry.surfaces,
        ...(entry.process?.entries ?? [])
      ];
      for (const ref of references)
        if (ref?.kind === 'item') {
          locateItem(ref.item, round.key);
          sourceTurns.set(ref.item.itemId, entry);
          sourceTurns.set('message:' + ref.item.itemId, entry);
          const callId = record(ref.item.payload)?.callId;
          if (typeof callId === 'string') sourceTurns.set('call:' + callId, entry);
        }
    }
  }
  // A visible folded item may establish a call's run even when its tool row
  // is collapsed into the parent operation.
  for (const item of items) {
    const p = record(item.payload);
    const round =
      (typeof p?.runId === 'string' && destinations.get('run:' + p.runId)) ||
      (typeof p?.answeringInputSeq === 'number' && destinations.get('seq:' + p.answeringInputSeq));
    if (round && (item.kind === 'call' || item.kind === 'agent_message')) locateItem(item, round);
  }

  const latest = new Map<
    string,
    { file: TimelineFile; source: string; project?: SavedProjectFile | undefined }
  >();
  for (const file of links) {
    if (file.sessionId !== sessionId) continue;
    const source =
      destinations.get(file.sourceRef) ??
      (file.answeringInputSeq ? destinations.get('seq:' + file.answeringInputSeq) : undefined) ??
      destinations.get('file-version:' + JSON.stringify([file.resourceId, file.versionRef])) ??
      '';
    if (source) notePlaced(file.resourceId, file.versionRef);
    const project = deliveryProjectFile(file);
    const key = JSON.stringify([
      source,
      project ? 'project' : 'resource',
      project?.path ?? file.resourceId
    ]);
    const current = latest.get(key);
    if (
      !current ||
      (project && current.project
        ? project.version > current.project.version ||
          (project.version === current.project.version && file.linkedAt >= current.file.linkedAt)
        : isOlderArtifactVersion(current.file.versionRef, file.versionRef) ||
          (!isOlderArtifactVersion(file.versionRef, current.file.versionRef) &&
            file.linkedAt >= current.file.linkedAt))
    )
      latest.set(key, { file, source, project });
  }
  for (const { file, source, project } of latest.values()) {
    const turns = turnsByRound.get(source);
    const origin = sourceTurns.get(file.sourceRef);
    const destination =
      origin && turns?.includes(origin) ? origin : turns?.length === 1 ? turns[0] : undefined;
    if (source && project) {
      const turn = projectTurns.get(projectKey(source, project.path)) ?? destination;
      if (turn) {
        const files = projectFilesByTurn.get(turn) ?? turn.projectFiles ?? [];
        const receipt = files.find((x) => x.path === project.path);
        if (
          !receipt ||
          receipt.version < project.version ||
          (receipt.version === project.version && receipt.itemId !== project.itemId)
        ) {
          projectFilesByTurn.set(
            turn,
            receipt ? files.map((file) => (file === receipt ? project : file)) : [...files, project]
          );
        }
        continue;
      }
    }
    if (
      displayed.has(JSON.stringify([source, file.resourceId, file.versionRef])) ||
      (!source &&
        (visibleVersions.has(JSON.stringify([file.resourceId, file.versionRef])) ||
          isOlderArtifactVersion(file.versionRef, latestPlaced.get(file.resourceId))))
    )
      continue;
    if (source && destination && !project) {
      const files = byTurn.get(destination) ?? [];
      files.push(file);
      byTurn.set(destination, files);
      continue;
    }
    const files = byRound.get(source) ?? [];
    files.push(file);
    byRound.set(source, files);
  }
  return placed;
}

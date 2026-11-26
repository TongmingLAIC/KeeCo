/**
 * 统一 Session — partitioned local draft storage.
 *
 * One draft per (user, session scope): the unsent text in the composer
 * survives reloads and navigation between sessions, never leaks across users,
 * and is best-effort only — storage failures degrade to no persistence, never
 * to a broken composer. Business state (tokens, sessions) lives on the
 * server; this is pure input text.
 *
 * Old local keys are consumed once at the migration boundary. New drafts use
 * only the Session namespace; removing an obsolete product does not lose text.
 */

import {
  sessionDocumentReferenceSchema,
  sessionPresetIdSchema,
  sessionPluginSelectionSchema,
  sessionPluginSelectionKey,
  type SessionPluginSelection,
  type SessionDocumentReference
} from '@keeco/contracts';
import {
  materialDraftSchema,
  type MaterialDraft
} from '@keeco/plugins/documents/client/materialDraft';
import { readAgentMentionNavigationState, type AgentLaunchSummary } from '../agentLaunchNavigation';

export type SessionDraftAgent = Pick<
  AgentLaunchSummary,
  'id' | 'name' | 'installationId' | 'installationRevisionId'
>;

const KEY_PREFIX = 'keeco.session.draft';
const LEGACY_KEY_PREFIX = 'keeco.assistant.draft';
const REFERENCES_PREFIX = 'keeco.session.references';
const SKILLS_PREFIX = 'keeco.session.skills';
const CAPABILITIES_PREFIX = 'keeco.session.capabilities';
const ATTACHMENTS_PREFIX = 'keeco.session.attachments';
const RECOVERY_PREFIX = 'keeco.session.recovery';
const BUNDLE_PREFIX = 'keeco.session.bundle';
const MATERIAL_DRAFT_PREFIX = 'keeco.session.material-draft';
const DOCUMENTS_PREFIX = 'keeco.session.documents';
const AGENT_PREFIX = 'keeco.session.agent';
const DRAFT_FIELDS = [
  KEY_PREFIX,
  REFERENCES_PREFIX,
  SKILLS_PREFIX,
  CAPABILITIES_PREFIX,
  ATTACHMENTS_PREFIX,
  DOCUMENTS_PREFIX,
  MATERIAL_DRAFT_PREFIX,
  AGENT_PREFIX
] as const;
export type SessionDraftSnapshot = Record<string, string | null>;
type DraftBundle = {
  values: SessionDraftSnapshot;
  previous?: SessionDraftSnapshot;
  history?: SessionDraftSnapshot[];
};

// Transferred drafts are one localStorage record: text and attachments commit together.
// Existing per-field keys remain readable until a scope is transferred.
function bundleAddress(key: string) {
  const field = DRAFT_FIELDS.find((prefix) => key.startsWith(prefix + '.'));
  return field ? { field, key: BUNDLE_PREFIX + key.slice(field.length) } : null;
}
function readDraftValue(storage: Storage, key: string): string | null {
  const address = bundleAddress(key);
  const raw = address && storage.getItem(address.key);
  if (raw) return (JSON.parse(raw) as DraftBundle).values[address!.field] ?? null;
  return storage.getItem(key);
}
function writeDraftValue(storage: Storage, key: string, value: string | null) {
  const address = bundleAddress(key);
  const raw = address && storage.getItem(address.key);
  if (raw) {
    const bundle = JSON.parse(raw) as DraftBundle;
    bundle.values[address!.field] = value;
    storage.setItem(address!.key, JSON.stringify(bundle));
  } else if (value === null) storage.removeItem(key);
  else storage.setItem(key, value);
}
function draftRead(key: string) {
  const storage = safeStorage();
  return storage ? readDraftValue(storage, key) : null;
}
function draftWrite(key: string, value: string | null) {
  const storage = safeStorage();
  if (storage) writeDraftValue(storage, key, value);
}

export function captureSessionDraft(
  userId: string,
  scope: SessionDraftScope
): SessionDraftSnapshot {
  const storage = safeStorage();
  if (!storage) throw new Error('无法保存草稿，当前内容仍保留，请恢复浏览器存储后重试。');
  return Object.fromEntries(
    DRAFT_FIELDS.map((field) => [
      field,
      readDraftValue(storage, field + '.' + userId + '.' + scope)
    ])
  );
}
export function sessionDraftHasContent(snapshot: SessionDraftSnapshot): boolean {
  return DRAFT_FIELDS.some((field) => {
    const raw = snapshot[field];
    if (!raw || raw === '[]') return false;
    if (field === CAPABILITIES_PREFIX) {
      const capabilities = loadCapabilitiesObject(JSON.parse(raw));
      return (
        !!capabilities &&
        (capabilities.modelId !== 'auto' ||
          !!capabilities.goal ||
          !!capabilities.plugins.length ||
          !!capabilities.knowledgeBaseIds.length ||
          !!capabilities.runtimeMode)
      );
    }
    return true;
  });
}
/** Source is retained as a safety copy. Target's old draft stays recoverable in the same atomic record. */
export function transferSessionDraft(
  userId: string,
  target: SessionDraftScope,
  values: SessionDraftSnapshot,
  expectedTarget: SessionDraftSnapshot
) {
  const storage = safeStorage();
  if (!storage) throw new Error('无法保存草稿，尚未切换项目。');
  if (JSON.stringify(captureSessionDraft(userId, target)) !== JSON.stringify(expectedTarget))
    throw new Error('目标草稿已在其他页面更新，请重新选择项目。');
  const key = BUNDLE_PREFIX + '.' + userId + '.' + target;
  const old = storage.getItem(key);
  const priorBundle = old ? (JSON.parse(old) as DraftBundle) : undefined;
  const prior = priorBundle?.previous;
  const bundle: DraftBundle = {
    values,
    previous: sessionDraftHasContent(expectedTarget) ? expectedTarget : prior,
    history: [
      ...(sessionDraftHasContent(expectedTarget) && prior ? [prior] : []),
      ...(priorBundle?.history ?? [])
    ]
  };
  storage.setItem(key, JSON.stringify(bundle));
}
export function hasPreviousSessionDraft(
  userId: string | undefined,
  scope: SessionDraftScope
): boolean {
  if (!userId) return false;
  try {
    const raw = safeStorage()?.getItem(BUNDLE_PREFIX + '.' + userId + '.' + scope);
    return !!raw && !!(JSON.parse(raw) as DraftBundle).previous;
  } catch {
    return false;
  }
}
export function restorePreviousSessionDraft(userId: string, scope: SessionDraftScope) {
  const storage = safeStorage();
  if (!storage) throw new Error('无法恢复草稿，请检查浏览器存储。');
  const key = BUNDLE_PREFIX + '.' + userId + '.' + scope;
  const raw = storage.getItem(key);
  if (!raw) return;
  const bundle = JSON.parse(raw) as DraftBundle;
  if (bundle.previous)
    storage.setItem(
      key,
      JSON.stringify({
        values: bundle.previous,
        previous: bundle.history?.[0] ?? bundle.values,
        history: bundle.history?.length ? [...bundle.history.slice(1), bundle.values] : []
      })
    );
}
export function loadSessionDraftAgent(
  userId: string | undefined,
  scope: SessionDraftScope
): SessionDraftAgent | undefined {
  if (!userId) return undefined;
  try {
    const value = JSON.parse(draftRead(AGENT_PREFIX + '.' + userId + '.' + scope) ?? 'null');
    const parsed = readAgentMentionNavigationState({ mentionAgent: value });
    return parsed
      ? {
          id: parsed.id,
          name: parsed.name,
          ...(parsed.installationId ? { installationId: parsed.installationId } : {}),
          ...(parsed.installationRevisionId
            ? { installationRevisionId: parsed.installationRevisionId }
            : {})
        }
      : undefined;
  } catch {
    return undefined;
  }
}
export function saveSessionDraftAgent(
  userId: string | undefined,
  scope: SessionDraftScope,
  value: SessionDraftAgent | undefined
) {
  if (!userId) return false;
  try {
    const storage = safeStorage();
    if (!storage) return false;
    writeDraftValue(
      storage,
      AGENT_PREFIX + '.' + userId + '.' + scope,
      value ? JSON.stringify(value) : null
    );
    return true;
  } catch {
    /* keep current selection */
    return false;
  }
}

export type SessionDraftScope =
  'new' | `session:${string}` | `project:${string}` | `companion:${string}`;

export function loadMaterialDraft(
  userId: string | undefined,
  scope: SessionDraftScope
): MaterialDraft | undefined {
  if (!userId) return;
  try {
    const result = materialDraftSchema.safeParse(
      JSON.parse(draftRead(MATERIAL_DRAFT_PREFIX + '.' + userId + '.' + scope) ?? 'null')
    );
    if (result.success && result.data.owner === userId) return result.data;
  } catch {
    /* Draft storage can be unavailable. */
  }
}

export function saveMaterialDraft(
  userId: string | undefined,
  scope: SessionDraftScope,
  draft?: MaterialDraft
) {
  if (!userId || (draft && draft.owner !== userId)) return;
  try {
    draftWrite(
      MATERIAL_DRAFT_PREFIX + '.' + userId + '.' + scope,
      draft ? JSON.stringify(draft) : null
    );
  } catch {
    /* The current composer keeps its draft. */
  }
}

export function loadSessionDocumentReferences(
  userId: string | undefined,
  scope: SessionDraftScope
): SessionDocumentReference[] {
  if (!userId) return [];
  try {
    const raw: unknown = JSON.parse(
      draftRead(`keeco.session.documents.${userId}.${scope}`) ?? '[]'
    );
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 16).flatMap((entry) => {
      const parsed = sessionDocumentReferenceSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}
export function saveSessionDocumentReferences(
  userId: string | undefined,
  scope: SessionDraftScope,
  references: readonly SessionDocumentReference[]
) {
  if (!userId) return;
  try {
    const key = `keeco.session.documents.${userId}.${scope}`;
    if (references.length) draftWrite(key, JSON.stringify(references.slice(0, 16)));
    else draftWrite(key, null);
  } catch {
    /* The pending references remain visible in memory. */
  }
}

function storageKey(userId: string, scope: SessionDraftScope): string {
  return `${KEY_PREFIX}.${userId}.${scope}`;
}

function safeStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadSessionDraft(userId: string | undefined, scope: SessionDraftScope): string {
  if (!userId) return '';
  const storage = safeStorage();
  if (!storage) return '';
  try {
    const current = readDraftValue(storage, storageKey(userId, scope));
    if (current !== null) return current;
    const legacyKey = `${LEGACY_KEY_PREFIX}.${userId}.${scope}`;
    const legacy = storage.getItem(legacyKey);
    if (legacy !== null) {
      storage.setItem(storageKey(userId, scope), legacy);
      storage.removeItem(legacyKey);
    }
    return legacy ?? '';
  } catch {
    return '';
  }
}

export function saveSessionDraft(
  userId: string | undefined,
  scope: SessionDraftScope,
  text: string
): void {
  if (!userId) return;
  const storage = safeStorage();
  if (!storage) return;
  const key = storageKey(userId, scope);
  try {
    writeDraftValue(storage, key, text ? text.slice(0, 32_000) : null);
  } catch {
    // Quota/private-mode: keep composing without persistence.
  }
}

export function clearSessionDraft(userId: string | undefined, scope: SessionDraftScope): void {
  if (!userId) return;
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.removeItem(BUNDLE_PREFIX + '.' + userId + '.' + scope);
    storage.removeItem(MATERIAL_DRAFT_PREFIX + '.' + userId + '.' + scope);
    storage.removeItem(DOCUMENTS_PREFIX + '.' + userId + '.' + scope);
    storage.removeItem(AGENT_PREFIX + '.' + userId + '.' + scope);
    storage.removeItem(storageKey(userId, scope));
    storage.removeItem(`${LEGACY_KEY_PREFIX}.${userId}.${scope}`);
    storage.removeItem(`${REFERENCES_PREFIX}.${userId}.${scope}`);
    storage.removeItem(`${SKILLS_PREFIX}.${userId}.${scope}`);
    storage.removeItem(`${CAPABILITIES_PREFIX}.${userId}.${scope}`);
    storage.removeItem(`${ATTACHMENTS_PREFIX}.${userId}.${scope}`);
  } catch {
    // Ignore.
  }
}

const draftUserGenerations = new Map<string, number>();

/** Invalidates asynchronous draft writers when the owner signs out. */
export function sessionDraftGeneration(userId: string | undefined): number {
  return userId ? (draftUserGenerations.get(userId) ?? 0) : 0;
}

/** Sign-out hook: drop every draft owned by this user. */
export function clearAllSessionDrafts(userId: string | undefined): void {
  if (!userId) return;
  draftUserGenerations.set(userId, sessionDraftGeneration(userId) + 1);
  const storage = safeStorage();
  if (!storage) return;
  try {
    const doomed: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (
        key &&
        [
          KEY_PREFIX,
          LEGACY_KEY_PREFIX,
          REFERENCES_PREFIX,
          SKILLS_PREFIX,
          CAPABILITIES_PREFIX,
          ATTACHMENTS_PREFIX,
          RECOVERY_PREFIX,
          BUNDLE_PREFIX,
          MATERIAL_DRAFT_PREFIX,
          DOCUMENTS_PREFIX,
          AGENT_PREFIX
        ].some((prefix) => key.startsWith(`${prefix}.${userId}.`))
      )
        doomed.push(key);
    }
    for (const key of doomed) storage.removeItem(key);
  } catch {
    // Ignore.
  }
}

export type SessionResourceReference = { resourceId: string; versionRef: string };
export function loadSessionReferences(
  userId: string | undefined,
  scope: SessionDraftScope
): SessionResourceReference[] {
  if (!userId) return [];
  try {
    const value: unknown = JSON.parse(draftRead(`${REFERENCES_PREFIX}.${userId}.${scope}`) ?? '[]');
    return Array.isArray(value)
      ? value
          .filter(
            (entry): entry is SessionResourceReference =>
              entry &&
              typeof entry === 'object' &&
              typeof entry.resourceId === 'string' &&
              entry.resourceId.length <= 200 &&
              typeof entry.versionRef === 'string' &&
              entry.versionRef.length <= 200
          )
          .slice(0, 16)
      : [];
  } catch {
    return [];
  }
}
export function saveSessionReferences(
  userId: string | undefined,
  scope: SessionDraftScope,
  references: readonly SessionResourceReference[]
): void {
  if (!userId) return;
  try {
    const key = `${REFERENCES_PREFIX}.${userId}.${scope}`;
    if (references.length) draftWrite(key, JSON.stringify(references));
    else draftWrite(key, null);
  } catch {
    /* Unsaved references still require server authorization. */
  }
}

/**
 * Composer skill selections retain the original store installation pin —
 * the server re-verifies the revision on every admission, so a stale pair is
 * refused, never silently upgraded. Same wire limits as the submit schema.
 */
export type SessionSkillSelection = {
  skillId: string;
  revisionId: string;
  /** Store acquisitions retain their installation. Standard plugins authorize the exact domain revision. */
  storeInstallationId?: string;
  storeInstallationRevisionId?: string;
};
export function loadSessionSkillSelections(
  userId: string | undefined,
  scope: SessionDraftScope
): SessionSkillSelection[] {
  if (!userId) return [];
  try {
    const value: unknown = JSON.parse(draftRead(`${SKILLS_PREFIX}.${userId}.${scope}`) ?? '[]');
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const selections: SessionSkillSelection[] = [];
    for (const entry of value) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.skillId !== 'string' ||
        entry.skillId.length < 1 ||
        entry.skillId.length > 200 ||
        typeof entry.revisionId !== 'string' ||
        entry.revisionId.length < 1 ||
        entry.revisionId.length > 200 ||
        seen.has(entry.skillId)
      )
        continue;
      seen.add(entry.skillId);
      selections.push({
        skillId: entry.skillId,
        revisionId: entry.revisionId,
        ...(typeof entry.storeInstallationId === 'string'
          ? { storeInstallationId: entry.storeInstallationId }
          : {}),
        ...(typeof entry.storeInstallationRevisionId === 'string'
          ? { storeInstallationRevisionId: entry.storeInstallationRevisionId }
          : {})
      });
      if (selections.length >= 8) break;
    }
    return selections;
  } catch {
    return [];
  }
}
export function saveSessionSkillSelections(
  userId: string | undefined,
  scope: SessionDraftScope,
  selections: readonly SessionSkillSelection[]
): void {
  if (!userId) return;
  try {
    const key = `${SKILLS_PREFIX}.${userId}.${scope}`;
    if (selections.length) draftWrite(key, JSON.stringify(selections.slice(0, 8)));
    else draftWrite(key, null);
  } catch {
    /* Unsaved selections still require server verification at admission. */
  }
}

/**
 * Refresh-recoverable capability selections (2026-10-01 handoff §1.2 group 5):
 * model, knowledge sources, plugins, execution options and the runtime mode
 * survive a reload in the same shape the submit schema accepts. Nothing here
 * authorizes anything — every value is re-verified by admission on send, so
 * a tampered draft only produces an honest refusal.
 */
export type SessionRuntimeModeSelection = { id: string; revision: string };

export interface SessionCapabilityDraft {
  /** The unsent draft is sent as a goal; the objective is the draft text itself. */
  goal?: true;
  modelId: string;
  knowledgeBaseIds: string[];
  plugins: SessionPluginSelection[];
  executionOptions: {
    preset?: import('@keeco/contracts').SessionPresetId;
    taskMode?: 'ask' | 'plan' | 'execute';
    approvalMode?: 'always_ask' | 'on_demand' | 'on_risk' | 'full_access';
    thinkingEffort?: 'low' | 'standard' | 'high';
    speedPreference?: 'fast' | 'balanced' | 'stable';
    modelParameters?: Record<string, string | number | boolean>;
  };
  runtimeMode: SessionRuntimeModeSelection | null;
}

const EMPTY_CAPABILITIES: SessionCapabilityDraft = {
  modelId: 'auto',
  knowledgeBaseIds: [],
  plugins: [],
  executionOptions: {},
  runtimeMode: null
};

/** Carry the accepted first input's preferences across the new-session route.
 * Existing preferences win when an idempotent response opens a session again.
 * Sent text, attachments and file references are not next-turn selections. */
export function seedSessionPreferences(
  userId: string | undefined,
  sessionId: string,
  capabilities: SessionCapabilityDraft,
  skills: readonly SessionSkillSelection[]
): void {
  if (!userId) return;
  const scope: SessionDraftScope = `session:${sessionId}`;
  try {
    const storage = safeStorage();
    if (!storage) return;
    if (
      storage.getItem(`${CAPABILITIES_PREFIX}.${userId}.${scope}`) !== null ||
      storage.getItem(`${SKILLS_PREFIX}.${userId}.${scope}`) !== null
    )
      return;
    saveSessionCapabilities(userId, scope, capabilities);
    saveSessionSkillSelections(userId, scope, skills);
  } catch {
    // Local persistence cannot change the server's acceptance result.
  }
}

function boundedStringArray(value: unknown, maxItems: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.length || entry.length > 200) return null;
    out.push(entry);
  }
  return out;
}

function loadCapabilitiesObject(value: unknown): SessionCapabilityDraft | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const modelId =
    typeof record['modelId'] === 'string' && record['modelId'].length <= 200
      ? record['modelId']
      : 'auto';
  const knowledgeBaseIds = boundedStringArray(record['knowledgeBaseIds'], 8);
  if (knowledgeBaseIds === null) return null;
  const parsedPlugins = sessionPluginSelectionSchema
    .array()
    .max(32)
    .safeParse(record['plugins'] ?? []);
  if (
    !parsedPlugins.success ||
    new Set(parsedPlugins.data.map(sessionPluginSelectionKey)).size !== parsedPlugins.data.length
  )
    return null;
  const plugins = parsedPlugins.data;
  const options = record['executionOptions'];
  if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
  const optionRecord = options as Record<string, unknown>;
  const preset = sessionPresetIdSchema.optional().safeParse(optionRecord['preset']);
  if (!preset.success) return null;
  if (
    optionRecord['taskMode'] !== undefined &&
    !['ask', 'plan', 'execute'].includes(String(optionRecord['taskMode']))
  )
    return null;
  if (
    optionRecord['approvalMode'] !== undefined &&
    !['always_ask', 'on_demand', 'on_risk', 'full_access'].includes(
      String(optionRecord['approvalMode'])
    )
  )
    return null;
  if (
    optionRecord['thinkingEffort'] !== undefined &&
    !['low', 'standard', 'high'].includes(String(optionRecord['thinkingEffort']))
  )
    return null;
  if (
    optionRecord['speedPreference'] !== undefined &&
    !['fast', 'balanced', 'stable'].includes(String(optionRecord['speedPreference']))
  )
    return null;
  const modelParameters: Record<string, string | number | boolean> = {};
  const parameters = optionRecord['modelParameters'];
  if (parameters !== undefined) {
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return null;
    const entries = Object.entries(parameters as Record<string, unknown>);
    if (entries.length > 32) return null;
    for (const [key, parameter] of entries) {
      if (
        key.length > 96 ||
        (typeof parameter !== 'string' &&
          typeof parameter !== 'number' &&
          typeof parameter !== 'boolean') ||
        (typeof parameter === 'string' && parameter.length > 1024)
      )
        return null;
      modelParameters[key] = parameter;
    }
  }
  let runtimeMode: SessionRuntimeModeSelection | null = null;
  if (record['runtimeMode'] !== null && record['runtimeMode'] !== undefined) {
    const mode = record['runtimeMode'] as Record<string, unknown>;
    if (
      typeof mode['id'] !== 'string' ||
      !mode['id'].length ||
      mode['id'].length > 200 ||
      typeof mode['revision'] !== 'string' ||
      !mode['revision'].length ||
      mode['revision'].length > 200
    )
      return null;
    runtimeMode = { id: mode['id'], revision: mode['revision'] };
  }
  return {
    modelId,
    knowledgeBaseIds,
    plugins,
    // Older local drafts persisted a budget object here instead of the flag.
    ...(record['goal'] === true ||
    (record['goal'] !== null &&
      typeof record['goal'] === 'object' &&
      !Array.isArray(record['goal']))
      ? { goal: true as const }
      : {}),
    executionOptions: {
      ...(preset.data ? { preset: preset.data } : {}),
      ...(optionRecord['taskMode'] !== undefined
        ? {
            taskMode: optionRecord[
              'taskMode'
            ] as SessionCapabilityDraft['executionOptions']['taskMode']
          }
        : {}),
      ...(optionRecord['approvalMode'] !== undefined
        ? {
            approvalMode: optionRecord[
              'approvalMode'
            ] as SessionCapabilityDraft['executionOptions']['approvalMode']
          }
        : {}),
      ...(optionRecord['thinkingEffort'] !== undefined
        ? {
            thinkingEffort: optionRecord[
              'thinkingEffort'
            ] as SessionCapabilityDraft['executionOptions']['thinkingEffort']
          }
        : {}),
      ...(optionRecord['speedPreference'] !== undefined
        ? {
            speedPreference: optionRecord[
              'speedPreference'
            ] as SessionCapabilityDraft['executionOptions']['speedPreference']
          }
        : {}),
      ...(Object.keys(modelParameters).length ? { modelParameters } : {})
    },
    runtimeMode
  };
}

export function loadSessionCapabilities(
  userId: string | undefined,
  scope: SessionDraftScope
): SessionCapabilityDraft {
  if (!userId) return { ...EMPTY_CAPABILITIES };
  try {
    const value: unknown = JSON.parse(
      draftRead(`${CAPABILITIES_PREFIX}.${userId}.${scope}`) ?? 'null'
    );
    return loadCapabilitiesObject(value) ?? { ...EMPTY_CAPABILITIES };
  } catch {
    return { ...EMPTY_CAPABILITIES };
  }
}

export function saveSessionCapabilities(
  userId: string | undefined,
  scope: SessionDraftScope,
  capabilities: SessionCapabilityDraft
): void {
  if (!userId) return;
  try {
    const key = `${CAPABILITIES_PREFIX}.${userId}.${scope}`;
    const empty =
      capabilities.modelId === 'auto' &&
      !capabilities.knowledgeBaseIds.length &&
      !capabilities.plugins.length &&
      !Object.keys(capabilities.executionOptions).length &&
      !capabilities.runtimeMode;
    if (empty) draftWrite(key, null);
    else draftWrite(key, JSON.stringify(capabilities));
  } catch {
    /* Unsaved capabilities still require server verification at admission. */
  }
}

/**
 * Uploaded attachment drafts: the server-side file ids survive a reload and
 * are re-fetched on restore (real views, never reconstructed ones). Files
 * that never finished uploading are honestly unrecoverable — only ids that
 * the attachment endpoint already accepted are kept here.
 */
export function loadSessionAttachmentRefs(
  userId: string | undefined,
  scope: SessionDraftScope
): { fileId: string; name: string; mimeType: string; sizeBytes: number }[] {
  if (!userId) return [];
  try {
    const value: unknown = JSON.parse(
      draftRead(`${ATTACHMENTS_PREFIX}.${userId}.${scope}`) ?? '[]'
    );
    if (!Array.isArray(value)) return [];
    const refs: { fileId: string; name: string; mimeType: string; sizeBytes: number }[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || refs.length >= 16) continue;
      const record = entry as Record<string, unknown>;
      if (
        typeof record['fileId'] !== 'string' ||
        !record['fileId'].length ||
        record['fileId'].length > 200 ||
        typeof record['name'] !== 'string' ||
        record['name'].length > 300 ||
        typeof record['mimeType'] !== 'string' ||
        record['mimeType'].length > 200 ||
        typeof record['sizeBytes'] !== 'number' ||
        !Number.isFinite(record['sizeBytes']) ||
        record['sizeBytes'] < 0
      )
        continue;
      refs.push({
        fileId: record['fileId'],
        name: record['name'],
        mimeType: record['mimeType'],
        sizeBytes: record['sizeBytes']
      });
    }
    return refs;
  } catch {
    return [];
  }
}

export function saveSessionAttachmentRefs(
  userId: string | undefined,
  scope: SessionDraftScope,
  refs: readonly { fileId: string; name: string; mimeType: string; sizeBytes: number }[]
): void {
  if (!userId) return;
  try {
    const key = `${ATTACHMENTS_PREFIX}.${userId}.${scope}`;
    if (refs.length) draftWrite(key, JSON.stringify(refs.slice(0, 16)));
    else draftWrite(key, null);
  } catch {
    /* Unsaved refs only mean re-adding the file after a reload. */
  }
}

/** Apply an authoritative checkpoint once; reloading must preserve later draft edits. */
export function applySessionRecoveryDraft(
  userId: string | undefined,
  scope: SessionDraftScope,
  recovery: import('./types').SessionRecoveryView | undefined
): boolean {
  if (!userId || !recovery) return false;
  const marker = 'keeco.session.recovery.' + userId + '.' + scope;
  try {
    if (draftRead(marker) === recovery.id) return false;
  } catch {
    /* best effort */
  }
  saveSessionDraft(userId, scope, recovery.draft.text);
  saveSessionCapabilities(userId, scope, {
    ...loadSessionCapabilities(userId, scope),
    runtimeMode: recovery.draft.runtimeMode
  });
  saveSessionReferences(userId, scope, []);
  saveSessionDocumentReferences(userId, scope, []);
  saveSessionAttachmentRefs(
    userId,
    scope,
    recovery.draft.attachmentVersionIds.map((fileId) => ({
      fileId,
      name: '正在恢复附件',
      mimeType: 'application/octet-stream',
      sizeBytes: 0
    }))
  );
  try {
    draftWrite(marker, recovery.id);
  } catch {
    /* in-memory editor still works */
  }
  return true;
}

export function sessionDraftSnapshotFrom(input: {
  text: string;
  attachments: ReturnType<typeof loadSessionAttachmentRefs>;
  capabilities: SessionCapabilityDraft;
  skills: SessionSkillSelection[];
  references: SessionResourceReference[];
  documents: SessionDocumentReference[];
  materialDraft?: MaterialDraft | undefined;
  agent?: SessionDraftAgent;
}): SessionDraftSnapshot {
  return {
    [KEY_PREFIX]: input.text || null,
    [REFERENCES_PREFIX]: JSON.stringify(input.references),
    [SKILLS_PREFIX]: JSON.stringify(input.skills),
    [CAPABILITIES_PREFIX]: JSON.stringify(input.capabilities),
    [ATTACHMENTS_PREFIX]: JSON.stringify(input.attachments),
    [DOCUMENTS_PREFIX]: JSON.stringify(input.documents),
    [MATERIAL_DRAFT_PREFIX]: input.materialDraft ? JSON.stringify(input.materialDraft) : null,
    [AGENT_PREFIX]: input.agent ? JSON.stringify(input.agent) : null
  };
}
/** Unlike best-effort autosave, project navigation must fail closed if storage fails. */
export function saveSessionDraftSnapshot(
  userId: string,
  scope: SessionDraftScope,
  values: SessionDraftSnapshot
) {
  const storage = safeStorage();
  if (!storage) throw new Error('无法保存草稿，尚未切换项目。');
  const key = BUNDLE_PREFIX + '.' + userId + '.' + scope;
  const raw = storage.getItem(key);
  const bundle = raw ? (JSON.parse(raw) as DraftBundle) : undefined;
  storage.setItem(
    key,
    JSON.stringify({ values, previous: bundle?.previous, history: bundle?.history })
  );
}

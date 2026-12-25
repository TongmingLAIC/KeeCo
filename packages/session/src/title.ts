import { effectiveRole, roleAllows, type SessionRecord } from './domain.js';
import { inputExcerptOf, type SessionActorRef, type SessionAdmissionStore } from './admission.js';
import type { SessionStore, SessionTenantScope } from './ports.js';

const TITLE_MAX_RUNES = 60;
const MANUAL_TITLE_MAX_RUNES = 200;
export const DEFAULT_SESSION_TITLE = '新的会话';
export const EXPLICIT_SESSION_TITLE_SOURCES = ['manual', 'requested'] as const;

// A channel or legacy title can be the first private input, even without a source marker.
export function visibleSessionTitle(
  title: string,
  source: unknown,
  historyFromInputSeq: number | undefined
): string {
  return historyFromInputSeq === 0 ||
    EXPLICIT_SESSION_TITLE_SOURCES.some((entry) => entry === source)
    ? title
    : DEFAULT_SESSION_TITLE;
}
/** Titles written by earlier entry adapters before the derived title existed. */
const AUTOMATIC_DEFAULTS = new Set([
  '',
  DEFAULT_SESSION_TITLE,
  'New conversation',
  '新会话',
  '新的协作',
  '新建对话'
]);

function oneLineTitle(text: string, maxRunes: number): string {
  const title = text
    // Format characters become spaces, except ZWJ and ZWNJ, which are part of
    // an emoji sequence or a word and must not be turned into a break.
    .split(/(?:(?![\u200C\u200D])[\s\p{Cc}\p{Cf}])/u)
    .filter((field) => field !== '')
    .join(' ')
    .trim();
  const runes = [...title];
  return runes.length > maxRunes ? `${runes.slice(0, maxRunes - 1).join('')}…` : title;
}

/**
 * The automatic title of a conversation: its first message on one line,
 * capped at 60 characters. Empty text yields '' (the reader shows its own
 * untitled label).
 */
export function deriveSessionTitle(text: string): string {
  return oneLineTitle(text, TITLE_MAX_RUNES);
}

/** First-input reader over the admission ledger, for {@link SessionTitlesOptions.firstInputText}. */
export function firstInputTextOf(
  admission: Pick<SessionAdmissionStore, 'listInputs'>
): NonNullable<SessionTitlesOptions['firstInputText']> {
  return async (scope, sessionId) => {
    const [first] = await admission.listInputs(scope, sessionId, {
      afterSeq: 0,
      limit: 1,
      withAuthorityCeiling: false
    });
    return first ? (inputExcerptOf(first.content).excerpt ?? null) : null;
  };
}

/** `manual`: typed by a person; `requested`: explicit rename through the legacy tool;
 * `delegated`: authorized management operation; `auto`: the agent's own summary. */
export type SessionTitleSource = 'manual' | 'requested' | 'auto' | 'delegated';

export type SessionTitleResult =
  | { outcome: 'renamed'; session: SessionRecord }
  | { outcome: 'kept'; reason: 'unchanged' | 'chosen_by_person'; session: SessionRecord }
  | { outcome: 'revision_conflict'; session: SessionRecord }
  | {
      outcome: 'refused';
      code: 'session_not_found' | 'permission_denied' | 'session_not_writable' | 'invalid_title';
      message: string;
    };

export interface SessionTitlesOptions {
  store: SessionStore;
  /** Text of the session's first input; enables the automatic-title check. */
  firstInputText?: (scope: SessionTenantScope, sessionId: string) => Promise<string | null>;
  now?: () => Date;
}

/**
 * One writer for session titles. Every accepted change appends a
 * `session.renamed` fact so other readers follow without polling; an
 * automatic rewrite never replaces a title a person chose.
 */
export class SessionTitles {
  private readonly store: SessionStore;
  private readonly firstInputText: SessionTitlesOptions['firstInputText'];
  private readonly now: () => Date;

  constructor(options: SessionTitlesOptions) {
    this.store = options.store;
    this.firstInputText = options.firstInputText;
    this.now = options.now ?? (() => new Date());
  }

  /** Recorded provenance wins; legacy titles fall back to the first message or placeholder. */
  async isAutomatic(scope: SessionTenantScope, session: SessionRecord): Promise<boolean> {
    if (
      session.titleSource === 'manual' ||
      session.titleSource === 'requested' ||
      session.titleSource === 'delegated'
    )
      return false;
    if (session.titleSource === 'auto') return true;
    if (AUTOMATIC_DEFAULTS.has(session.title.trim())) return true;
    const first = await this.firstInputText?.(scope, session.id);
    return first != null && deriveSessionTitle(first) === session.title;
  }

  async rename(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      title: string;
      source: SessionTitleSource;
      /** Manual edits name the revision they saw; agent writes use the current one. */
      expectedRevision?: number;
      /** Server-only conditional replacement, used when sending under the default title. */
      expectedTitle?: string;
      /** Idempotency of the announcement (e.g. the tool call id). */
      eventId: string;
      /** Server-only evidence of an explicit user rename action. Never model arguments. */
      userRequested?: boolean;
    }
  ): Promise<SessionTitleResult> {
    const title = oneLineTitle(
      input.title,
      input.source === 'manual' || input.source === 'delegated'
        ? MANUAL_TITLE_MAX_RUNES
        : TITLE_MAX_RUNES
    );
    if (!title) return { outcome: 'refused', code: 'invalid_title', message: '标题不能为空。' };
    const source =
      input.source === 'delegated' ||
      input.source === 'manual' ||
      (input.source === 'requested' && input.userRequested)
        ? input.source
        : 'auto';
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = await this.store.getSession(scope, sessionId);
      if (!session || session.lifecycle === 'tombstoned')
        return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
      const role = effectiveRole(
        await this.store.listMemberships(scope, sessionId),
        actor.type,
        actor.id
      );
      if (!role || !roleAllows(role, 'session.rename'))
        return {
          outcome: 'refused',
          code: 'permission_denied',
          message: '只有会话所有者可以修改标题。'
        };
      if (input.source !== 'manual' && session.lifecycle !== 'open')
        return { outcome: 'refused', code: 'session_not_writable', message: '会话不可写入。' };
      if (input.expectedTitle !== undefined && session.title !== input.expectedTitle)
        return { outcome: 'kept', reason: 'chosen_by_person', session };
      if (session.title === title && (source === 'auto' || session.titleSource === source)) {
        // Repair a crash after the title CAS but before its announcement.
        await this.announce(scope, actor, session, source, input.eventId);
        return { outcome: 'kept', reason: 'unchanged', session };
      }
      if (
        (input.source === 'auto' || (input.source === 'requested' && !input.userRequested)) &&
        input.expectedTitle === undefined &&
        !(await this.isAutomatic(scope, session))
      )
        return { outcome: 'kept', reason: 'chosen_by_person', session };
      const result = await this.store.renameSession(
        scope,
        sessionId,
        title,
        input.expectedRevision ?? session.revision,
        this.now(),
        source
      );
      if (result.outcome === 'revision_conflict') {
        if (input.expectedRevision !== undefined) return result;
        continue;
      }
      await this.announce(scope, actor, result.session, source, input.eventId);
      return { outcome: 'renamed', session: result.session };
    }
    const current = await this.store.getSession(scope, sessionId);
    return current
      ? { outcome: 'revision_conflict', session: current }
      : { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
  }

  private async announce(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    session: SessionRecord,
    source: SessionTitleSource,
    eventId: string
  ): Promise<void> {
    const id = `title:${eventId}`;
    await this.store.appendEvents(scope, session.id, [
      {
        eventId: id,
        type: 'session.renamed',
        source: { kind: 'session', id: session.id, eventId: id },
        actor: { type: actor.type, id: actor.id },
        payload: { title: session.title, revision: session.revision, source },
        occurredAt: this.now()
      }
    ]);
  }
}

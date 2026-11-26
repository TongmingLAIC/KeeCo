import {
  ChannelError,
  parseChannelInput,
  type ConversationAdmission,
  type ConversationStarter,
  type StartConversationRequest
} from '@keeco/channels';
import type { SessionService, SessionStore } from '@keeco/plugins/sessions';

/**
 * US11 channel entry (全入口收敛): the ConversationStarter bridge over the
 * unified Session surface. Every channel message now lands in ONE neutral
 * Session per channel conversation, with a single execution root.
 * The mapping is deliberately as thin as the P12 bridge it
 * replaces:
 *
 * - find-or-create: `ensureSessionByAlias` keyed (tenant, 'channel',
 *   channel-session-id) mints the session with the channel-mapped HUMAN as
 *   owner (admission's own owner minting would otherwise make the service
 *   lane the owner — the channel actor is the accountable principal).
 * - one input per message: `sessions.submit` with the deterministic token
 *   `channel:{channelSessionId}:{requestKey}` — the US11 item 1 independent
 *   namespace (渠道键去重独立命名空间). Redelivery replays the same input;
 *   a divergent payload on the same key conflicts (channel_invalid), exactly
 *   the legacy command contract.
 * - conversationId: the unified input id. The per-message run is locatable
 *   from the ledger alone by its idempotency key `session-input:{inputId}`
 *   (tenant-scoped) — the launcher never needs in-process state.
 * - `created` keeps the legacy admission contract: true only when THIS call
 *   freshly accepted the input; a replay returns the stored receipt with
 *   created=false (the status notice is not re-sent on provider redelivery).
 *
 * Validation bounds, title derivation and the single-scope tenant gate are
 * ported verbatim from the collaboration bridge (legacy collaboration.go /
 * collaboration_title.go). Bounded failures only — never a fake admission.
 */

const COMMAND_ID_MAX = 256;
const REQUEST_KEY_MAX = 256;
const CHANNEL_SESSION_ID_MAX = 64;
const TRIGGER_ID_MAX = 256;
const MESSAGE_MAX_RUNES = 65536;
const TITLE_MAX_RUNES = 60;
const DEFAULT_TITLE = 'New conversation';

export interface ChannelConversationScope {
  tenantId: string;
  workspaceId: string;
}

export interface SessionChannelConversationStarterOptions {
  sessions: SessionService;
  store: SessionStore;
  scope: ChannelConversationScope;
  now?: () => Date;
}

/** Legacy collaborationTitleFromMessage (collaboration_title.go), default retitled. */
export function collaborationTitleFromMessage(message: string): string {
  const title = message
    .split(/[\s\p{Cc}\p{Cf}]/u)
    .filter((field) => field !== '')
    .join(' ')
    .trim();
  if (title === '') return DEFAULT_TITLE;
  const runes = [...title];
  if (runes.length > TITLE_MAX_RUNES) return `${runes.slice(0, TITLE_MAX_RUNES - 1).join('')}…`;
  return title;
}

export class SessionChannelConversationStarter implements ConversationStarter {
  private readonly now: () => Date;

  constructor(private readonly options: SessionChannelConversationStarterOptions) {
    if (!options.sessions || !options.store) {
      throw new ChannelError('channel_unavailable', 'messaging: channel is unavailable');
    }
    this.now = options.now ?? (() => new Date());
  }

  async startConversation(request: StartConversationRequest): Promise<ConversationAdmission> {
    const actor = {
      tenantId: request.actor.tenantId.trim(),
      userId: request.actor.userId.trim()
    };
    const commandId = request.commandId.trim();
    const requestKey = request.requestKey.trim() === '' ? commandId : request.requestKey.trim();
    const channelSessionId = request.sessionId.trim();
    const triggerId = request.triggerId.trim();
    const message = request.message.trim();
    // Parse from the original text, never trust separately supplied command metadata.
    const input = parseChannelInput(message);
    const command = input.type === 'command' && !input.target ? input : null;
    const isRunCommand = command?.name === 'run' || command?.name === 'queue';
    const submittedText = isRunCommand ? command.arguments : message;
    if (
      actor.tenantId === '' ||
      actor.userId === '' ||
      commandId === '' ||
      commandId.length > COMMAND_ID_MAX ||
      requestKey.length > REQUEST_KEY_MAX ||
      channelSessionId === '' ||
      channelSessionId.length > CHANNEL_SESSION_ID_MAX ||
      triggerId.length > TRIGGER_ID_MAX ||
      submittedText === '' ||
      [...message].length > MESSAGE_MAX_RUNES
    ) {
      throw new ChannelError('channel_invalid', 'messaging: conversation request is invalid');
    }
    if (actor.tenantId !== this.options.scope.tenantId) {
      // Single-scope session surface: cross-tenant channel admission needs a
      // per-tenant factory; refuse bounded instead of laundering.
      throw new ChannelError(
        'channel_unavailable',
        'messaging: conversation runtime is unavailable for the actor tenant'
      );
    }
    // Find-or-create the unified session by the channel conversation key.
    // The channel-mapped human owns it; concurrent webhooks for one channel
    // conversation converge on ONE session (alias-key serialization).
    const { session } = await this.options.store.ensureSessionByAlias({
      tenantId: actor.tenantId,
      workspaceId: this.options.scope.workspaceId,
      sourceKind: 'channel',
      sourceId: channelSessionId,
      ownerType: 'human',
      ownerId: actor.userId,
      title: collaborationTitleFromMessage(message),
      now: this.now()
    });
    // The channel lane is the submitting actor: a service principal whose id
    // names the channel conversation (honest provenance in the event log).
    // Execution runs as the channel-bound HUMAN with 'channel' provenance
    // (binding.ts: a messaging-channel wake is a user channel, not a machine
    // one). The lane expresses no plugin selection at all — `plugins` stays
    // omitted, not an explicit empty list — so the ordinary host defaults and
    // connection tools still apply to `/run` and `/queue` alike.
    const channelActor = {
      type: 'service' as const,
      id: `channel:${channelSessionId}`,
      authorityCeiling: {
        tenantId: actor.tenantId,
        workspaceId: this.options.scope.workspaceId,
        onBehalfOf: { userId: actor.userId, source: 'channel' as const }
      }
    };
    const submitted = await this.options.sessions.submit(
      { tenantId: actor.tenantId, workspaceId: this.options.scope.workspaceId },
      channelActor,
      {
        submissionToken: `channel:${channelSessionId}:${requestKey}`,
        sessionId: session.id,
        kind: command?.name === 'queue' ? 'queue' : 'advance',
        text: submittedText
      }
    );
    if (!submitted.ok) {
      if (submitted.code === 'submission_conflict') {
        // Same requestKey with a different payload: legacy command conflict.
        throw new ChannelError('channel_invalid', 'messaging: conversation command conflict');
      }
      // model_admission_refused / session_not_writable / ...: bounded
      // unavailability, surfaced to the webhook as retryable.
      throw new ChannelError('channel_unavailable', 'messaging: conversation run was refused');
    }
    return {
      sessionId: channelSessionId,
      conversationId: submitted.inputId,
      created: !submitted.replayed
    };
  }
}

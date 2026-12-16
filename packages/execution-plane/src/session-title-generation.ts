import {
  DEFAULT_SESSION_TITLE,
  inputExcerptOf,
  type SessionServiceOptions,
  type SessionAdmissionStore,
  type SessionStore,
  type SessionTitleResult,
  type SessionTitles
} from '@keeco/plugins/sessions';
import type { SessionPluginSelection } from '@keeco/contracts';

/**
 * Provenance of one piece of prompt content, in the US08 policy shapes: the
 * deriving input's seq (null = unprovenanced, which fails closed under a
 * history floor) and the audience the fact was addressed to. Session inputs
 * and run outputs are members-visible input-derived facts — the original
 * default of the item/context derivations, never a guessed role name.
 */
export interface SessionTitleSourceFact {
  readonly inputSeq: number | null;
  readonly audience: 'members' | 'editors' | 'owner';
}

/**
 * One short completion as the run's own user, on the run's own model, so
 * authorization, quota and metering are the user's — never a service identity.
 * `sourceSessionId`/`sourceEvidence` are supplied by generate from the content
 * the prompt ACTUALLY carries (every fallback input and the settled output):
 * background authorization is proven against THIS source at the final
 * dispatch seam, never fabricated by the caller.
 */
export type SessionTitleModelCall = (input: {
  tenantId: string;
  userId: string;
  modelIdentifier: string;
  instruction: string;
  prompt: string;
  signal: AbortSignal;
  sourceSessionId: string;
  sourceEvidence: {
    readonly inputs: readonly SessionTitleSourceFact[];
    readonly output: SessionTitleSourceFact | null;
  };
}) => Promise<string | null>;

/** The settled-run facts a title needs; a subset of the scheduler's run facts. */
export interface TitleTurnFacts {
  readonly runId: string;
  readonly status: string;
  readonly runRole: string;
  readonly output: string | null;
  readonly sourceInputSeq?: number;
  readonly answeringInputSeq?: number;
  readonly principalUserId?: string;
  readonly modelIdentifier?: string;
  readonly inputText?: string;
  /** Public names of the plugins the person attached to the answered input. */
  readonly plugins?: readonly string[];
  /** The same plugins as selected, for host-side context only; never shown or recorded. */
  readonly pluginSelections?: readonly SessionPluginSelection[];
}

/** What a plugin delivered into the conversation, from the host that published it. */
export interface DeliveryTitleFacts {
  readonly runId: string;
  readonly callId: string;
  /** The input the delivering run answers. */
  readonly inputSeq: number;
  readonly principalUserId: string;
  readonly modelIdentifier: string;
  /** The delivering plugin's public name. */
  readonly pluginName?: string;
  /** What the delivered document calls itself. */
  readonly headline: string;
}

/** Bound the fallback context; eligibility depends on the title, never turn count. */
const TITLE_CONTEXT_INPUTS = 3;

const EXCERPT_RUNES = 1_500;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TRACKED_RUNS = 4_096;

export const SESSION_TITLE_INSTRUCTION = [
  'You name conversations. Reply with one short title for the conversation below and nothing else.',
  "Write it in the language of the user's messages: at most 16 characters for Chinese or Japanese, at most 8 words otherwise.",
  'Name the topic instead of repeating the request. No quotes, no emoji, no trailing punctuation, no "Title:" prefix.'
].join('\n');
/** Added when the person attached plugins: the request asks them for something. */
const SESSION_TITLE_PLUGIN_HINT =
  'The plugins are context for the topic, not words for the title: name what they produce for this request, even when the request itself is casual.';
/** Added when a plugin delivered a document: that document is what the conversation is about. */
const SESSION_TITLE_DELIVERY_HINT =
  'The assistant line is the title of a document a plugin delivered. Name the conversation after that document: its topic and date, never the request wording.';

/** `<conversation>` carries what was said; `<plugins>`, when present, the attached plugins, one per line. */
const titlePrompt = (lines: readonly string[], plugins: readonly string[]) =>
  `<conversation>\n${lines.join('\n\n')}\n</conversation>` +
  (plugins.length ? `\n<plugins>\n${plugins.join('\n')}\n</plugins>` : '');

/** What a delivered document calls itself: its structured title, else the first heading of its copy. */
export function deliveredDocumentHeadline(
  document:
    | {
        readonly title: string;
        readonly deck?: string | undefined;
        readonly date?: string | undefined;
      }
    | undefined,
  text: string
): string {
  if (document)
    return [document.date, document.title + (document.deck ? `：${document.deck}` : '')]
      .filter(Boolean)
      .join(' ');
  return (
    /^#\s+(.+?)\s*$/m
      .exec(text)?.[1]
      ?.replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\\([\\#*_[\]~|])/g, '$1')
      .trim() ?? ''
  );
}

const excerpt = (text: string): string => {
  const runes = [...text.trim()];
  return runes.length > EXCERPT_RUNES
    ? `${runes.slice(0, EXCERPT_RUNES).join('')}…`
    : runes.join('');
};

/** First line of the model's reply without labels, wrapping quotes or closing punctuation. */
export function cleanGeneratedTitle(raw: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part !== '');
  if (!line) return '';
  return line
    .replace(/^(?:#+\s*|\*+)/, '')
    .replace(/^(?:title|标题|題名|タイトル)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’《「『`*\s]+/u, '')
    .replace(/["'“”‘’》」』`*。．.!！?？,，;；:：、\s]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

type TitleSourceEvidence = {
  readonly inputs: readonly SessionTitleSourceFact[];
  readonly output: SessionTitleSourceFact | null;
};

/**
 * Replace only the default title, asynchronously after a send is accepted.
 * Settlement is a recovery path for inputs accepted by other composition roots.
 * A document a plugin delivers names the conversation once its own title is known.
 */
export class SessionTitleGeneration {
  private readonly attempted = new Set<string>();
  private readonly delivered = new Set<string>();
  private readonly controllers = new Set<AbortController>();
  private readonly jobs = new Set<Promise<void>>();
  private closed = false;

  constructor(
    private readonly options: {
      titles: Pick<SessionTitles, 'rename'>;
      store: Pick<SessionStore, 'getSession'>;
      admission: Pick<SessionAdmissionStore, 'listInputs'>;
      complete: SessionTitleModelCall;
      /** What the attached plugins are set to produce, in the person's own terms (a saved plan's name and focus). */
      pluginContext?: (
        scope: { tenantId: string },
        sessionId: string,
        principalUserId: string,
        selections: readonly SessionPluginSelection[]
      ) => Promise<string | null>;
      /** Publication boundary (2026-11-01 root decision): after the model
       * await, the host revalidates the ACTUAL source evidence with current
       * read/source authority and runs the original rename commit inside the
       * same guard intervals. Returning null (or any falsy-free refusal) is
       * an honest no-title round; the callback owns no title engine and no
       * persisted authorization. Absent = the original direct rename. */
      publication?: (input: {
        readonly scope: { readonly tenantId: string };
        readonly sessionId: string;
        readonly principalUserId: string;
        readonly sourceEvidence: TitleSourceEvidence;
        readonly commit: () => Promise<SessionTitleResult | null>;
      }) => Promise<SessionTitleResult | null>;
      timeoutMs?: number;
      onError?: (sessionId: string, error: unknown) => void;
    }
  ) {}

  afterInput(
    ...[scope, sessionId, input]: Parameters<NonNullable<SessionServiceOptions['onInputAccepted']>>
  ): void {
    const authority = input.actor.authorityCeiling as
      | {
          executionBinding?: { model?: { identifier?: string } };
          parentRunId?: string;
        }
      | undefined;
    const modelIdentifier = authority?.executionBinding?.model?.identifier;
    if (input.actor.type !== 'human' || authority?.parentRunId || !modelIdentifier) return;
    this.afterTurn(scope, sessionId, {
      runId: `input:${input.inputId}`,
      status: 'succeeded',
      runRole: 'root',
      output: null,
      sourceInputSeq: input.inputSeq,
      principalUserId: input.actor.id,
      modelIdentifier,
      inputText: input.text,
      plugins: input.plugins ?? [],
      pluginSelections: input.selections ?? []
    });
  }

  /** Send and settlement recovery share one attempt per input; neither blocks execution. */
  afterTurn(scope: { tenantId: string }, sessionId: string, run: TitleTurnFacts): void {
    const key = `${scope.tenantId}:${sessionId}:${run.answeringInputSeq ?? run.sourceInputSeq}`;
    if (this.closed || !this.eligible(run) || this.attempted.has(key)) return;
    if (this.attempted.size >= MAX_TRACKED_RUNS) this.attempted.clear();
    this.attempted.add(key);
    const job: Promise<void> = this.generate(scope, sessionId, run)
      .then(
        () => undefined,
        (error: unknown) => this.options.onError?.(sessionId, error)
      )
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
  }

  /**
   * A delivered document names the conversation by its own title, once that is known.
   * Only the first input's document does, and only while the title is still automatic.
   */
  afterDelivery(
    scope: { tenantId: string },
    sessionId: string,
    delivery: DeliveryTitleFacts
  ): void {
    const key = `${scope.tenantId}:${sessionId}:${delivery.callId}`;
    if (this.closed || delivery.inputSeq !== 1 || this.delivered.has(key)) return;
    if (this.delivered.size >= MAX_TRACKED_RUNS) this.delivered.clear();
    this.delivered.add(key);
    const job: Promise<void> = this.nameFromDelivery(scope, sessionId, delivery)
      .then(
        () => undefined,
        (error: unknown) => this.options.onError?.(sessionId, error)
      )
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
  }

  async generate(
    scope: { tenantId: string },
    sessionId: string,
    run: TitleTurnFacts
  ): Promise<SessionTitleResult | null> {
    if (this.closed || !this.eligible(run)) return null;
    const session = await this.options.store.getSession(scope, sessionId);
    if (!session || session.lifecycle !== 'open' || session.title !== DEFAULT_SESSION_TITLE)
      return null;
    // Source evidence for the dispatch guard: the turn the model input is
    // actually built from, exactly as consumed below.
    const sourceInputSeq = run.answeringInputSeq ?? run.sourceInputSeq;
    const inputs = run.inputText
      ? []
      : await this.options.admission.listInputs(scope, sessionId, {
          afterSeq: 0,
          limit: TITLE_CONTEXT_INPUTS,
          withAuthorityCeiling: false
        });
    const questions = run.inputText
      ? [run.inputText]
      : inputs
          .map((input) => inputExcerptOf(input.content).excerpt?.trim())
          .filter((text): text is string => !!text);
    // Provenance for EVERY content line the prompt below actually carries.
    const sourceEvidence: TitleSourceEvidence = {
      inputs: run.inputText
        ? [{ inputSeq: sourceInputSeq ?? null, audience: 'members' }]
        : inputs.map((input) => ({
            inputSeq: input.inputSeq as number | null,
            audience: 'members' as const
          })),
      output: run.output?.trim()
        ? {
            inputSeq: run.answeringInputSeq ?? run.sourceInputSeq ?? null,
            audience: 'members' as const
          }
        : null
    };
    // close() can run during any of the reads above, before a controller exists.
    if (this.closed || !questions.length) return null;
    const plugins = await this.pluginContext(scope, sessionId, run);
    if (this.closed) return null;
    const lines = questions.map((text) => `User: ${excerpt(text)}`);
    if (run.output?.trim()) lines.push(`Assistant: ${excerpt(run.output)}`);
    return this.propose(scope, sessionId, {
      principalUserId: run.principalUserId!,
      modelIdentifier: run.modelIdentifier!,
      instruction:
        SESSION_TITLE_INSTRUCTION + (plugins.length ? `\n${SESSION_TITLE_PLUGIN_HINT}` : ''),
      prompt: titlePrompt(lines, plugins),
      sourceEvidence,
      commit: (title) =>
        this.options.titles.rename(scope, { type: 'human', id: run.principalUserId! }, sessionId, {
          title,
          source: 'auto',
          eventId: `generated:${run.runId}`,
          // Run admission/settlement may advance the revision while the model
          // answers. The title writer retries against the current revision and
          // checks the expected title on every attempt, protecting human edits.
          expectedTitle: DEFAULT_SESSION_TITLE
        })
    });
  }

  private async nameFromDelivery(
    scope: { tenantId: string },
    sessionId: string,
    delivery: DeliveryTitleFacts
  ): Promise<SessionTitleResult | null> {
    if (this.closed) return null;
    const session = await this.options.store.getSession(scope, sessionId);
    // A title a person or a delegated agent chose is final. Whether an untitled
    // older record counts as automatic is the writer's own check, repeated at commit.
    const chosen = session?.titleSource;
    if (!session || session.lifecycle !== 'open' || (chosen && chosen !== 'auto')) return null;
    // The conversation up to the input this document answers, and nothing typed after it.
    const inputs = await this.options.admission.listInputs(scope, sessionId, {
      afterSeq: 0,
      limit: delivery.inputSeq,
      withAuthorityCeiling: false
    });
    const lines = inputs
      .map((input) => inputExcerptOf(input.content).excerpt?.trim())
      .filter((text): text is string => !!text)
      .map((text) => `User: ${excerpt(text)}`);
    if (!lines.length) return null;
    lines.push(`Assistant: ${excerpt(delivery.headline)}`);
    return this.propose(scope, sessionId, {
      principalUserId: delivery.principalUserId,
      modelIdentifier: delivery.modelIdentifier,
      instruction: SESSION_TITLE_INSTRUCTION + '\n' + SESSION_TITLE_DELIVERY_HINT,
      prompt: titlePrompt(lines, delivery.pluginName ? [`- ${delivery.pluginName}`] : []),
      sourceEvidence: {
        inputs: inputs.map((input) => ({
          inputSeq: input.inputSeq as number | null,
          audience: 'members' as const
        })),
        output: { inputSeq: delivery.inputSeq, audience: 'members' }
      },
      // No expected title: the writer replaces an automatic one and keeps every other.
      commit: (title) =>
        this.options.titles.rename(
          scope,
          { type: 'human', id: delivery.principalUserId },
          sessionId,
          { title, source: 'auto', eventId: `delivered:${delivery.callId}` }
        )
    });
  }

  /** The attached plugins by public name, then what the host knows they are set to produce. */
  private async pluginContext(
    scope: { tenantId: string },
    sessionId: string,
    run: TitleTurnFacts
  ): Promise<string[]> {
    const plugins = [
      ...new Set((run.plugins ?? []).map((name) => name.trim()).filter(Boolean))
    ].map((name) => `- ${name}`);
    if (!plugins.length) return [];
    const detail = await this.options.pluginContext?.(
      scope,
      sessionId,
      run.principalUserId!,
      run.pluginSelections ?? []
    );
    return [...plugins, ...(detail?.trim() ? [detail.trim()] : [])];
  }

  /** One completion and one guarded rename; null when no usable title came back. */
  private async propose(
    scope: { tenantId: string },
    sessionId: string,
    ask: {
      readonly principalUserId: string;
      readonly modelIdentifier: string;
      readonly instruction: string;
      readonly prompt: string;
      readonly sourceEvidence: TitleSourceEvidence;
      readonly commit: (title: string) => Promise<SessionTitleResult | null>;
    }
  ): Promise<SessionTitleResult | null> {
    const controller = new AbortController();
    this.controllers.add(controller);
    let raw: string | null;
    try {
      raw = await this.options.complete({
        tenantId: scope.tenantId,
        userId: ask.principalUserId,
        modelIdentifier: ask.modelIdentifier,
        instruction: ask.instruction,
        prompt: ask.prompt,
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        ]),
        sourceSessionId: sessionId,
        sourceEvidence: ask.sourceEvidence
      });
    } finally {
      this.controllers.delete(controller);
    }
    const title = cleanGeneratedTitle(raw ?? '');
    if (!title || title === DEFAULT_SESSION_TITLE || this.closed) return null;
    const publication = this.options.publication;
    const commit = () => ask.commit(title);
    return publication
      ? publication({
          scope,
          sessionId,
          principalUserId: ask.principalUserId,
          sourceEvidence: ask.sourceEvidence,
          commit
        })
      : commit();
  }

  async waitForPending(): Promise<void> {
    await Promise.allSettled([...this.jobs]);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    await this.waitForPending();
  }

  private eligible(run: TitleTurnFacts): boolean {
    const turn = run.answeringInputSeq ?? run.sourceInputSeq;
    return (
      (run.status === 'succeeded' || run.status === 'failed') &&
      run.runRole !== 'child' &&
      turn !== undefined &&
      turn > 0 &&
      !!run.principalUserId &&
      !!run.modelIdentifier
    );
  }
}

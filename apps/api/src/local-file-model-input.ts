import { validatePeerMaterialProvenance } from './local-peer-material-provenance.js';
import { isDeepStrictEqual } from 'node:util';
import { retainedNativeMedia } from './local-file-native-media.js';
import { retainedLegacyMedia } from './local-file-legacy-media.js';
import type { DocumentConsumerGuard } from '@keeco/document';
import type { ModelContentPart } from '@keeco/agent-runtime';
import {
  sealModelDispatchInput,
  type ModelDispatchInput,
  type RunLedgerPort
} from '@keeco/harness';
import { isDriverState, runDeadlineAt } from '@keeco/agent-runtime';
import {
  GRAPH_DRIVER_VERSION,
  graphModelInputCurrent,
  type GraphDriverState
} from '@keeco/agent-runtime/graph';
import type {
  ModelGenerateRequest,
  RunInputSnapshot,
  RunRecord,
  RunStore
} from '@keeco/agent-runtime';
import type { localFilesAuthority } from './local-files-authority.js';
import type {
  LocalFileMetadataBatch,
  LocalAttachmentMetadata
} from './local-file-metadata-batch.js';

type Actor = { tenantId: string; userId: string };
type Input = { id: string; inputSeq: number; attachmentVersionIds: readonly string[] };
type MediaSource = Parameters<NonNullable<ModelGenerateRequest['resolveMedia']>>[0];
/** Revalidates only immutable inputs actually carried by the admitted Run context. */
export function createLocalFileModelInputValidator(options: {
  nativeLedger?: () => Pick<
    RunLedgerPort,
    'resolveRunForSession' | 'readModelDispatch' | 'loadRunInputs'
  >;

  store():
    | Pick<
        RunStore,
        'getRun' | 'getRunInput' | 'isDispatchCurrent' | 'revalidateSessionRun' | 'listCalls'
      >
    | undefined;
  owner(actor: Actor): Promise<void>;
  getInput(run: RunInputSnapshot, inputId: string): Promise<Input | null>;
  input: ReturnType<typeof localFilesAuthority>['input'];
  /** Trusted local compositions provide both; explicit legacy test/Web ports retain their original gates. */
  document?: DocumentConsumerGuard;
  /** Independent meeting dependency validation after original dispatch proof. */
  meeting?(run: Pick<RunRecord, 'tenantId' | 'input'>): Promise<void>;
  /** Short validation interval, including awaited source-policy finalizers. */
  session?<T>(run: RunInputSnapshot, task: () => Promise<T>): Promise<T>;
  /** Original native ledger request only; caller-supplied messages confer no provenance. */
  nativeToolSources?(
    run: { id: string; read(): Promise<RunRecord> },
    messages: readonly unknown[],
    signal?: AbortSignal
  ): Promise<void>;
  /** Original non-native model Call.input only, under its current dispatch/graph fence. */
  legacyToolSources?(
    run: RunRecord,
    transcript: readonly unknown[],
    signal?: AbortSignal
  ): Promise<void>;
  /** Trusted owner guard for all proven attachments, independent of notice or MIME. */
  attachments?<T>(actor: Actor, ids: readonly string[], action: () => Promise<T>): Promise<T>;
  materialOrder?(
    run: Pick<RunRecord, 'id' | 'tenantId' | 'idempotencyKey' | 'input'>
  ): Promise<string | null>;
  /** Complete fresh owner facts under one guarded interval; never unguarded raw metadata. */
  metadataMany?: LocalFileMetadataBatch;
  metadata?(actor: Actor, attachmentId: string): Promise<LocalAttachmentMetadata>;
}) {
  const validate = async (
    actor: Actor,
    invocation: ModelGenerateRequest['invocation'],
    request?: ModelGenerateRequest,
    signal?: AbortSignal,
    mediaSource?: MediaSource
  ) => {
    signal?.throwIfAborted();
    if (!invocation) {
      if (mediaSource) throw new Error('file_model_invocation_required');
      // Dispatched clients independently require invocation before resolving any model.
      if (request?.contextPack) throw new Error('file_model_invocation_required');
      await options.owner(actor);
      return;
    }
    if (mediaSource && (!options.document || (!options.metadata && !options.metadataMany)))
      throw new Error('file_model_attachment_provenance_unavailable');
    const store = options.store();
    if (!store || !invocation.bindingDigest) throw new Error('file_model_run_required');
    // Request content is immutable under the invocation's digest. Keep a private
    // snapshot for this validation only; every current() still proves live access.
    let sealedInput: Pick<ModelDispatchInput, 'request' | 'requestDigest'> | undefined;
    let reviewEvidence: { seq: number; messages: readonly unknown[] } | undefined;
    let legacyInput: Record<string, unknown> | undefined;
    const legacyProof = async (run: RunRecord) => {
      const matches = (await store.listCalls(run.id)).filter(
        (call) => call.id === invocation.callId
      );
      const call = matches[0];
      if (
        run.executionKind !== 'legacy' ||
        matches.length !== 1 ||
        !call ||
        call.runId !== run.id ||
        call.kind !== 'model' ||
        call.capabilityId !== 'model.generate' ||
        call.status !== 'dispatched' ||
        call.generation !== invocation.generation ||
        !Array.isArray(call.input.transcript)
      )
        throw new Error('file_model_dispatch_invalid');
      if (
        (call.input.graphRequest !== undefined ||
          (run.driverState as { version?: unknown } | null)?.version === GRAPH_DRIVER_VERSION) &&
        !graphModelInputCurrent(run, call)
      )
        throw new Error('file_model_graph_input_changed');
      if (legacyInput && !isDeepStrictEqual(legacyInput, call.input))
        throw new Error('file_model_input_changed');
      legacyInput ??= structuredClone(call.input);
      return true;
    };
    const nativeProof = async () => {
      const ref = invocation.nativeModelDispatch,
        ledger = options.nativeLedger?.();
      if (!ledger || ref?.kind !== 'native-model-dispatch')
        throw new Error('file_model_native_dispatch_required');
      const ownership = await ledger.resolveRunForSession(ref.runtimeSessionId);
      if (
        !ownership ||
        ownership.runId !== invocation.runId ||
        ownership.writerFence !== ref.writerFence
      )
        throw new Error('file_model_dispatch_invalid');
      const proof = await ledger.readModelDispatch?.(
        ownership,
        invocation.callId,
        sealedInput?.request
      );
      if (!proof) {
        const live = await store.getRun(invocation.runId);
        const deadline = live && runDeadlineAt(live);
        if (deadline && Date.now() >= deadline)
          throw new Error(
            `已达到这项任务的运行时限（${Math.max(1, Math.round((deadline - live.createdAt.getTime()) / 60_000))} 分钟），模型还没有完成回答。`
          );
      }
      if (
        !proof ||
        proof.generation !== invocation.generation ||
        proof.bindingDigest !== invocation.bindingDigest ||
        proof.correlation.attemptId !== invocation.attemptId ||
        proof.correlation.modelInput?.requestDigest !== ref.requestDigest
      )
        throw new Error('file_model_dispatch_invalid');
      const currentInput = sealModelDispatchInput(
        proof.correlation.modelInput.request,
        sealedInput?.request
      );
      if (currentInput.requestDigest !== ref.requestDigest)
        throw new Error('file_model_dispatch_invalid');
      if (currentInput.request.purpose === 'tool-review') {
        if (!proof.reviewEvidence || mediaSource) throw new Error('file_model_dispatch_invalid');
        reviewEvidence ??= structuredClone(proof.reviewEvidence);
      }
      sealedInput ??= currentInput;
      return proof.correlation.modelInput;
    };
    const checked = async <T extends RunInputSnapshot>(
      read: (id: string) => Promise<T | null>,
      prove: (run: T) => Promise<unknown>
    ) => {
      signal?.throwIfAborted();
      const run = await read(invocation.runId);
      if (
        !run?.binding ||
        run.id !== invocation.runId ||
        run.status !== 'running' ||
        run.barrier.active ||
        run.binding.closureDigest !== invocation.bindingDigest ||
        run.leaseGeneration !== invocation.generation ||
        run.input.principal?.subject.id !== actor.userId ||
        run.tenantId !== actor.tenantId ||
        invocation.principal.subjectId !== actor.userId ||
        invocation.principal.tenantId !== actor.tenantId ||
        !(await prove(run)) ||
        (run.input.sessionContext && !(await store.revalidateSessionRun?.(run.id))?.ok)
      )
        throw new Error('file_model_dispatch_invalid');
      await options.owner(actor);
      return run;
    };
    const current = () =>
      checked(
        (id) => store.getRun(id),
        async (run) =>
          options.nativeLedger
            ? await nativeProof()
            : !invocation.nativeModelDispatch &&
              (await store.isDispatchCurrent({
                runId: run.id,
                callId: invocation.callId,
                attemptId: invocation.attemptId,
                generation: invocation.generation,
                bindingDigest: invocation.bindingDigest!
              })) &&
              (!options.legacyToolSources || (await legacyProof(run)))
      );
    // Legacy graph validation needs driver state. Native admission needs the
    // current digest, fence, parent linkage and admitted input.
    const currentInput = () =>
      options.nativeLedger && store.getRunInput
        ? checked((id) => store.getRunInput!(id), nativeProof)
        : current();
    const run = await currentInput();
    let retainedMediaRead = false;
    const verifyToolSources = async () => {
      // User media consumes only its admitted attachment; retained history media
      // also requires its source proof. Full dispatch validates every tool source.
      if (mediaSource && !retainedMediaRead) return;
      if (!options.nativeLedger && options.legacyToolSources) {
        const live = await current();
        if (!legacyInput || !Array.isArray(legacyInput.transcript))
          throw new Error('file_model_dispatch_invalid');
        await options.legacyToolSources(live, structuredClone(legacyInput.transcript), signal);
        await current();
        return;
      }
      if (!options.nativeToolSources || !options.nativeLedger) return;
      if (!sealedInput || !Array.isArray(sealedInput.request.messages))
        throw new Error('file_model_native_input_invalid');
      const live = await currentInput();
      // Only the receipt owner can tell whether this pass needs the full binding.
      let snapshot: Promise<RunRecord> | undefined;
      await options.nativeToolSources(
        { id: live.id, read: () => (snapshot ??= current()) },
        structuredClone(reviewEvidence?.messages ?? sealedInput.request.messages),
        signal
      );
      // Source authorization may await owners. Preserve the original dispatch
      // fence after those awaits, including stop and writer-generation changes.
      await currentInput();
    };
    const validateSources = async () => {
      const context = run.input.sessionContext;
      const materialOrder = (await options.materialOrder?.(run)) ?? null;
      if (
        (run.input.materialParts?.length || run.input.materialProvenance) &&
        options.document &&
        !materialOrder
      )
        throw new Error('file_model_material_admission_required');
      const admitted = async (live: RunRecord | RunInputSnapshot) => {
        const sections =
          live.input.sessionContext?.sections
            .map((section) => section.inputId)
            .filter((id): id is string => !!id) ?? [];
        if (options.nativeLedger) {
          const proof = sealedInput;
          if (!proof) throw new Error('file_model_native_input_invalid');
          const messages = reviewEvidence?.messages ?? proof.request.messages;
          if (!Array.isArray(messages)) throw new Error('file_model_native_input_invalid');
          const adopted = messages.flatMap((message: unknown) => {
            if (!message || typeof message !== 'object' || !('source' in message)) return [];
            const source = message.source;
            return source &&
              typeof source === 'object' &&
              'kind' in source &&
              source.kind === 'user' &&
              'inputId' in source &&
              typeof source.inputId === 'string'
              ? [source.inputId]
              : [];
          });
          // The bridge's durable first Run input is named `initial`; it is not a
          // Session admission entity. Preserve its original recovery identity and
          // prove it against the same Run's accepted ledger fact and sealed prompt.
          let initial: { content: string; acceptedAt: string; sessionEventSeq: number } | undefined;
          if (adopted.includes('initial')) {
            const records = await options.nativeLedger().loadRunInputs(live.id);
            const record = records.find((entry) => entry.inputId === 'initial');
            const initialMessages = messages.filter((message: unknown) => {
              const candidate = message as { source?: { kind?: string; inputId?: string } } | null;
              return candidate?.source?.kind === 'user' && candidate.source.inputId === 'initial';
            });
            const content = (initialMessages[0] as { content?: unknown } | undefined)?.content;
            const boundary = (reviewEvidence ?? proof.request.boundary) as
              { seq?: number } | undefined;
            if (
              !record ||
              record.role !== 'user' ||
              record.inputSeq !== 1 ||
              !record.acceptedAt ||
              record.recoveryRequired ||
              record.sessionEventSeq === undefined ||
              !Number.isSafeInteger(record.sessionEventSeq) ||
              record.sessionEventSeq < 0 ||
              !Number.isSafeInteger(boundary?.seq) ||
              record.sessionEventSeq > boundary!.seq! ||
              record.content !== live.input.prompt ||
              initialMessages.length !== 1 ||
              (initialMessages[0] as { role?: unknown } | undefined)?.role !== 'user' ||
              !Array.isArray(content) ||
              content.length !== 1 ||
              content[0]?.type !== 'text' ||
              content[0]?.text !== record.content
            )
              throw new Error('file_model_initial_input_invalid');
            initial = {
              content: record.content,
              acceptedAt: record.acceptedAt,
              sessionEventSeq: record.sessionEventSeq
            };
          }
          return {
            ids: [...new Set([...sections, ...adopted.filter((id) => id !== 'initial')])],
            nativeDigest: proof.requestDigest,
            retainedMedia: retainedNativeMedia(messages),
            cache: {
              sections: live.input.sessionContext?.sections ?? [],
              materials: live.input.materialParts ?? [],
              provenance: live.input.materialProvenance ?? null
            },
            ...(initial ? { initial } : {})
          };
        }
        const state = 'driverState' in live ? live.driverState : undefined;
        let steers: readonly { inputId: string; text: string; parts?: unknown }[] = [];
        if (isDriverState(state)) steers = state.adoptedSteers ?? [];
        else if (
          state &&
          typeof state === 'object' &&
          'version' in state &&
          state.version === GRAPH_DRIVER_VERSION
        ) {
          // The ledger call chooses the branch; request payload cannot select another node's inputs.
          const call = (await store.listCalls(live.id)).find(
            (call) => call.id === invocation.callId
          );
          if (
            !call ||
            call.runId !== live.id ||
            call.kind !== 'model' ||
            !('driverState' in live) ||
            !graphModelInputCurrent(live, call)
          )
            throw new Error('file_model_graph_input_changed');
          const key = (call.input.graphRequest as { key: string }).key;
          steers =
            (state as GraphDriverState).steers?.filter(
              (entry) => entry.requestKey === key && entry.ready !== false
            ) ?? [];
        }
        return {
          ids: [...new Set([...sections, ...steers.map((entry) => entry.inputId)])],
          steers,
          retainedMedia:
            legacyInput && Array.isArray(legacyInput.transcript)
              ? retainedLegacyMedia(legacyInput.transcript)
              : [],
          cache: {
            sections: live.input.sessionContext?.sections ?? [],
            materials: live.input.materialParts ?? [],
            provenance: live.input.materialProvenance ?? null
          }
        };
      };
      const admittedInputs = await admitted(run),
        admittedDigest = JSON.stringify(admittedInputs);
      const retained = 'retainedMedia' in admittedInputs ? admittedInputs.retainedMedia : [];
      retainedMediaRead =
        !!mediaSource &&
        retained.some(
          (part) =>
            'source' in part &&
            part.source?.kind === 'attachment' &&
            part.source.attachmentId === mediaSource.attachmentId
        );
      if (!context && !run.input.materialParts?.length && !materialOrder && !retained.length) {
        if (mediaSource) throw new Error('file_model_attachment_provenance_invalid');
        await verifyToolSources();
        return;
      }
      const inputIds = admittedInputs.ids;
      const evidence = async () => {
        const inputs = [];
        for (const id of inputIds) {
          const input = await options.getInput(run, id);
          if (!input || input.id !== id) throw new Error('file_model_input_unavailable');
          inputs.push({
            id: input.id,
            inputSeq: input.inputSeq,
            attachmentVersionIds: input.attachmentVersionIds
          });
        }
        return inputs;
      };
      const inputs = await evidence();
      const original = JSON.stringify(inputs);
      // With no media-bearing source there is no metadata authority to enter.
      // The post-finalizer fence still compares the admitted parts and original input IDs.
      const textOnly =
        options.nativeLedger &&
        !mediaSource &&
        !materialOrder &&
        !run.input.materialParts?.length &&
        !run.input.materialProvenance &&
        !retained.length &&
        inputs.every((input) => !input.attachmentVersionIds.length) &&
        !run.input.sessionContext?.sections.some((section) => section.contentParts?.length);
      const provenance = async () => {
        if (!options.document)
          return { documents: false, facts: [], attachmentIds: [] as string[] };
        if (!options.metadata && !options.metadataMany)
          throw new Error('file_model_attachment_provenance_unavailable');
        if (textOnly) return { documents: false, facts: [], attachmentIds: [] as string[] };
        const live = await currentInput();
        const state = await admitted(live);
        const grouped = new Map<string, readonly ModelContentPart[]>();
        for (const section of live.input.sessionContext?.sections ?? []) {
          if (section.inputId)
            grouped.set(section.inputId, [
              ...(grouped.get(section.inputId) ?? []),
              ...(section.contentParts ?? [])
            ]);
        }
        if ('steers' in state)
          for (const steer of state.steers) {
            if (steer.parts !== undefined && !Array.isArray(steer.parts))
              throw new Error('file_model_attachment_provenance_invalid');
            grouped.set(steer.inputId, [
              ...(grouped.get(steer.inputId) ?? []),
              ...((steer.parts ?? []) as readonly ModelContentPart[])
            ]);
          }
        let documents = false;
        const facts: unknown[] = [];
        const attachmentIds = new Set<string>();
        const batch = async (ids: readonly string[]) => {
          const requested = [...new Set(ids)];
          // An empty batch consumes no attachment authority. The surrounding
          // dispatch and post-finalizer checks still run for text-only inputs.
          if (!requested.length) return new Map<string, LocalAttachmentMetadata>();
          const rows = await options.metadataMany!(actor, requested, async () => {
            await currentInput();
          });
          if (!Array.isArray(rows) || rows.length !== requested.length)
            throw new Error('file_model_attachment_provenance_invalid');
          const result = new Map<string, LocalAttachmentMetadata>();
          for (const row of rows) {
            if (!requested.includes(row.id) || result.has(row.id))
              throw new Error('file_model_attachment_provenance_invalid');
            result.set(row.id, structuredClone(row));
          }
          return result;
        };
        // Facts are shared only within this provenance pass. Every later pass
        // re-enters the original authority, including after async finalizers.
        const inputMetadata = options.metadataMany
          ? await batch(
              [
                ...inputs.flatMap((input) => input.attachmentVersionIds),
                ...retained.flatMap((part) =>
                  'source' in part && part.source?.kind === 'attachment'
                    ? [part.source.attachmentId]
                    : []
                )
              ].filter((id) => !mediaSource || id === mediaSource.attachmentId)
            )
          : undefined;
        let mediaDigestVerified = mediaSource?.digest === undefined;
        const metadataFor = async (id: string) => {
          const metadata =
            inputMetadata?.get(id) ??
            (options.metadataMany
              ? (await batch([id])).get(id)!
              : await options.metadata!(actor, id));
          if (mediaSource?.attachmentId === id) {
            if (mediaSource.mediaType !== metadata.mediaType)
              throw new Error('file_model_attachment_provenance_invalid');
            if (mediaSource.digest === metadata.digest) mediaDigestVerified = true;
          }
          return metadata;
        };
        const verify = async (
          ids: readonly string[],
          parts: readonly ModelContentPart[],
          retained = false
        ) => {
          const sources = parts.flatMap((part) =>
            'source' in part && part.source?.kind === 'attachment'
              ? [{ part, source: part.source }]
              : []
          );
          for (const { source } of sources)
            if (!ids.includes(source.attachmentId))
              throw new Error('file_model_attachment_provenance_invalid');
          for (const id of ids) {
            const metadata = await metadataFor(id);
            if (metadata.id !== id || !/^sha256:[a-f0-9]{64}$/.test(metadata.digest))
              throw new Error('file_model_attachment_provenance_invalid');
            const mime = metadata.mediaType.split(';')[0]!.trim().toLowerCase();
            const plain = mime.startsWith('text/') || mime === 'application/json';
            const nativeMedia = /^(image|audio|video)\//.test(mime);
            const matching = sources.filter((entry) => entry.source.attachmentId === id);
            // Older plain text/media inputs may have no parts. Unknown structured caches must not be guessed.
            if (!matching.length && !plain && !nativeMedia)
              throw new Error('file_model_attachment_provenance_unavailable');
            for (const { part, source } of matching) {
              // The ledger may name an earlier version of live media. Extracted text
              // and peer deliveries stay pinned to the digest that produced them.
              const liveMedia =
                metadata.originalFile === true &&
                !materialOrder &&
                part.type !== 'text' &&
                !source.processing &&
                typeof source.digest === 'string' &&
                /^sha256:[a-f0-9]{64}$/.test(source.digest);
              if (
                ((!retained || source.digest !== undefined) &&
                  !liveMedia &&
                  source.digest !== metadata.digest) ||
                source.mediaType !== metadata.mediaType
              )
                throw new Error('file_model_attachment_provenance_invalid');
              if (
                liveMedia &&
                mediaSource?.attachmentId === id &&
                mediaSource.digest === source.digest
              )
                mediaDigestVerified = true;
              if (
                source.processing &&
                !['plain-text-v1', 'document-parse-v1'].includes(source.processing)
              )
                throw new Error('file_model_attachment_provenance_invalid');
              if (part.type === 'text') {
                if (source.processing === 'plain-text-v1' && !plain)
                  throw new Error('file_model_attachment_provenance_invalid');
                if (
                  source.processing === 'document-parse-v1' ||
                  (!source.processing && !plain && !nativeMedia)
                )
                  documents = true;
                if (nativeMedia) throw new Error('file_model_attachment_provenance_invalid');
              } else if (source.processing)
                throw new Error('file_model_attachment_provenance_invalid');
            }
            attachmentIds.add(id);
            facts.push({ id, metadata, parts: matching.map((entry) => entry.part) });
          }
        };
        // Admission prepares each immutable attachment once even when multiple
        // visible inputs reference it. Only parts tied to a proven input that
        // actually owns that reference may supply the shared evidence.
        const sharedParts = new Map<string, ModelContentPart[]>();
        for (const input of inputs)
          for (const part of grouped.get(input.id) ?? [])
            if (
              'source' in part &&
              part.source?.kind === 'attachment' &&
              input.attachmentVersionIds.includes(part.source.attachmentId)
            ) {
              const id = part.source.attachmentId;
              sharedParts.set(id, [...(sharedParts.get(id) ?? []), part]);
            }
        for (const input of inputs) {
          const ids = input.attachmentVersionIds.filter(
            (id) => !mediaSource || id === mediaSource.attachmentId
          );
          const ownParts = grouped.get(input.id) ?? [];
          const parts = [
            ...ownParts,
            ...ids.flatMap((id) =>
              ownParts.some(
                (part) =>
                  'source' in part &&
                  part.source?.kind === 'attachment' &&
                  part.source.attachmentId === id
              )
                ? []
                : (sharedParts.get(id) ?? [])
            )
          ];
          await verify(
            ids,
            mediaSource
              ? parts.filter(
                  (part) =>
                    'source' in part &&
                    part.source?.kind === 'attachment' &&
                    part.source.attachmentId === mediaSource.attachmentId
                )
              : parts
          );
        }
        const retainedParts = retained.filter(
          (part) =>
            !mediaSource ||
            ('source' in part &&
              part.source?.kind === 'attachment' &&
              part.source.attachmentId === mediaSource.attachmentId)
        );
        await verify(
          [
            ...new Set(
              retainedParts.flatMap((part) =>
                'source' in part && part.source?.kind === 'attachment'
                  ? [part.source.attachmentId]
                  : []
              )
            )
          ],
          retainedParts,
          true
        );
        const materials = live.input.materialParts ?? [];
        if (materialOrder) {
          if ((await options.materialOrder?.(live)) !== materialOrder)
            throw new Error('file_model_material_admission_required');
          const result = await validatePeerMaterialProvenance({
            prompt: live.input.prompt,
            orderKey: materialOrder,
            ...(live.input.materialProvenance ? { provenance: live.input.materialProvenance } : {}),
            parts: materials,
            metadata: async (id) => {
              const metadata = await metadataFor(id);
              attachmentIds.add(id);
              return metadata;
            }
          });
          documents ||= result.documents;
          facts.push(...result.facts);
        }
        if (mediaSource && (!attachmentIds.has(mediaSource.attachmentId) || !mediaDigestVerified))
          throw new Error('file_model_attachment_provenance_invalid');
        return { documents, facts, attachmentIds: [...attachmentIds] };
      };
      const prepared = await provenance(),
        preparedDigest = JSON.stringify(prepared);
      const attachmentIds = [
        ...new Set([
          ...inputs
            .flatMap((input) => input.attachmentVersionIds)
            .filter((id) => !mediaSource || id === mediaSource.attachmentId),
          ...prepared.attachmentIds
        ])
      ];
      const verify = async () => {
        const live = await currentInput();
        if (
          JSON.stringify(await admitted(live)) !== admittedDigest ||
          JSON.stringify(await evidence()) !== original ||
          JSON.stringify(await provenance()) !== preparedDigest
        )
          throw new Error('file_model_input_changed');
        // Awaited material checks may change current access. Re-prove the original dispatch
        // and the meeting dependency at the last validation boundary before consumption.
        if (options.meeting) await options.meeting(await currentInput());
        else if (textOnly) await currentInput();
      };
      // These callbacks only validate; they do not disclose bytes or send a model
      // request. Retain all dispatch/owner fences, then compare the source snapshot
      // once after every awaited authority finalizer has returned.
      const verifyDispatch = async () => {
        await currentInput();
      };
      const consume = async () => {
        if (prepared.documents)
          await options.document!(actor, 'read', verifyDispatch, verifyDispatch);
        else await verifyDispatch();
      };
      const validate = async () => {
        if (
          inputs.some((input) => input.attachmentVersionIds.length) ||
          run.input.materialParts?.length ||
          prepared.facts.length > 0
        ) {
          await options.input(actor, verifyDispatch, consume);
        } else await consume();
      };
      // One trusted interval includes the original authorities' own async finalizers.
      if (options.attachments) await options.attachments(actor, attachmentIds, validate);
      else await validate();
      await verify();
      await verifyToolSources();
    };
    if (options.session) await options.session(run, validateSources);
    else await validateSources();
  };
  return Object.assign(
    (
      actor: Actor,
      invocation: ModelGenerateRequest['invocation'],
      request?: ModelGenerateRequest,
      signal?: AbortSignal
    ) => validate(actor, invocation, request, signal),
    {
      /** Only the current media read; the full validator remains required at dispatch.
       * Peer material sets retain their original all-material provenance proof. */
      media: (
        actor: Actor,
        invocation: ModelGenerateRequest['invocation'],
        source: MediaSource,
        signal?: AbortSignal
      ) => validate(actor, invocation, undefined, signal, structuredClone(source))
    }
  );
}

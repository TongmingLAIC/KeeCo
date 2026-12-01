# Context composition

Context owns the input view for a model call. It consumes neutral contracts from
`@keeco/agent-protocol`; domain readers and their current authorization checks are
registered by the composition root. It does not own source data or execution state.

## Selection policies

- `auto` is the [configuration default](../config/src/context-schema.ts). When the
  host registers `automatic-history-v1`, input pressure or a tool result over
  `maxInlineToolResultBytes` can trigger a smaller, recoverable view. A recent
  result can exceed that limit even when the model has room for the full input.
- `full` preserves the complete input.
- `original-first-v1` explicitly preserves every original message and tool
  exchange for exact-reading tasks. It still uses normal reference and input
  authorization checks and the Gateway capacity checks.
- `working-set-v1` selects authorized older tool views supplied by domain
  strategies. It preserves every user message and assistant observation, unknown
  sources, and the most recent complete tool exchanges (two by default). Pending,
  ambiguous or interleaved exchanges keep the entire transcript. This is a
  selection window, not a character cutoff; required material is not truncated.

`workingSetStrategy(sources, { recentExchanges })` accepts independently verified
domain projection strategies. Each selected view must be smaller than the exact
input it replaces and have its required readback tools available. Projection
semantics and source authority remain with the domain. Competing owners fail
explicitly; absent optional views leave originals in place, while source read
failures are not disguised as empty results.

Every adopted entry records its `sourcePolicy` ID/version alongside the original
evidence digest and readback locator. Dispatch/replay groups entries by that
owner and revalidates them. Changed or missing adapters, authority revocation,
source changes and readback schema changes prevent reuse. The generic policy
does not parse Office, Memory or other tool payloads to invent provenance.

API and worker currently register the Office history/current-run adapter as a
production source. The registry supports other domains, but unknown domains
remain complete until they implement and verify their source contract. Native
history containers and live input are projected separately, so each retains its
own recent exchanges; ordinary combined input may select more old history.

These policies preserve exact input and recoverable evidence; they do not yet
provide semantic constraint extraction, arbitrary assistant-text summarization,
capacity-driven multi-stage planning or dynamic tool discovery. Those require
separate coverage and quality evidence. A smaller view in bytes is not a measured
reduction in billed tokens or total task cost. Existing registered policies are
retained for saved-call validation; rollout/rollback selects a policy for new
calls and never rewrites completed effects.

## Evaluation: DSH request-context plugins

We read the context group in [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
at commit `841f76d3c51966375ebed9b25512ebce4ac02079` (2026-11-28) as an outside
reference for this engine. That group is not a selection engine: each plugin adds
durable, model-visible material to a request as user-role messages, and the
host still decides what the model sees. The distinction matters, because this
package owns the selection window and must not grow a second one.

| DSH plugin                            | What it contributes                                                                                                                               | KeeCo counterpart                                                                                                                                                                                                                                | Gap                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `agent-instructions`                  | Loads `AGENTS.md` / `CLAUDE.md` **contents** and refreshes them after edits                                                                       | `keeco.project-context` and `keeco.project-workspace` contributors in `packages/execution-plane/src/project-context.ts` inject project instructions and the bounded AGENTS.md **index**; file contents stay behind project tools, read on demand | difference, not a defect: contents are read on demand |
| `session-reference`                   | A bounded snapshot of another session selected by the host, at most 3 references, 64 KiB floor per reference, budget relative to the model window | none                                                                                                                                                                                                                                             | the one real gap                                      |
| `file-reference`                      | `@file` mention grammar and path completion                                                                                                       | host/UI concern, not this engine                                                                                                                                                                                                                 | separate layer                                        |
| `time-context`                        | Current time, zone and elapsed time per step                                                                                                      | `packages/agent-runtime/src/service.ts` injects the current UTC time per call                                                                                                                                                                    | none material                                         |
| `tmux-context`, `harness-dev-context` | The agent's tmux pane and checkout location                                                                                                       | not applicable                                                                                                                                                                                                                                   | not applicable                                        |

### What is worth borrowing

1. **A bounded cross-session reference contributor.** The shape matches what
   already exists here: an `AgentContextContributor` that resolves a session id
   to a JSON snapshot under a byte ceiling, returns `null` for a principal that
   cannot read the source session, and lets `validate()` invalidate reuse when
   the snapshot's identity changes. Discovery should return metadata only; no
   transcript text is read until the snapshot is assembled.
2. **A model-relative default budget.** DSH sizes each reference as a fraction
   of the model context window (four bytes per token) with a 64 KiB floor
   (about 16 K tokens by its own estimate). `DEFAULT_INLINE_RESULT_BYTES` here
   is a fixed 32 KiB (about 8 K tokens at the same ratio) and
   `maxInlineToolResultBytes` is only configurable. Deriving the default from
   the selected model window is a small, testable change once the window is
   known before assembly.
3. **Untrusted framing.** DSH marks referenced material as untrusted model
   input and states its retention. Any reference we add should carry the same
   caveat rather than reusing instruction wording.

### What is not worth taking

- A second policy or selection engine. DSH plugins contribute material; they
  must not choose this engine's view.
- Host-location context (`tmux-context`, `harness-dev-context`), which has no
  meaning for a hosted session.
- Vendoring the plugin packages. The licensed precedent in this repository is
  `packages/dsh-conversation-core` (pinned `PROVENANCE.md`, exact upstream
  sources, a rebuild script) and should be reused only if we need DSH's exact
  algorithms. The mechanics above are small enough to implement natively.

### Reproducing the reading

```sh
git clone https://github.com/deepseek-ai/deepseek-harness
cd deepseek-harness && git checkout 841f76d3c51966375ebed9b25512ebce4ac02079
ls packages/context                       # the plugin group
sed -n 1,80p docs/subsystems/session-reference.md
sed -n 1,40p packages/context/session-reference/src/config.ts   # MAX_REFERENCES, DEFAULT_MAX_REFERENCE_BYTES
```

No code was changed for this evaluation; the three borrowable items above are
each a separate change with its own tests and authority review.

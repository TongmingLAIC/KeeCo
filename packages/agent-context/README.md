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

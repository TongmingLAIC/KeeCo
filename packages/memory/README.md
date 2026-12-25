# Embedded LinkeeMem and KeeCoMem

KeeCo runs the long-term LinkeeMem service in-process. Its MemoryStore adapter uses
KeeCoMem (`CoreMemory` on PostgreSQL and `SqliteCoreMemoryOwner` on SQLite) for
transactional records and commands across global, personal, team, project and agent scopes. Each concrete scope
has one Markdown document. Preferences, experience and background information are
document content, not separate subsystems.

LinkeeMem saves whole Markdown documents as summaries. The global document maps
to its global scope. Each other document maps to a profile keyed by the pair of
KeeCo scope kind and resource ID. The host authorizes each request and builds a
snapshot of enabled, visible sources for LinkeeMem's lexical recall. The context
budget is applied to the top eight ranked sources. Direct document reads and the full
`memory.read` tool provide the current authorized text for review and editing.
The existing Loader entry ID, resource IDs, command digests and history stay
valid. Both engines use the same storage, so reverting the binding needs no
data conversion.

The engine implements scoped reading, save/correct, enable/disable and forgetting.
Current identity/resource authority is injected through `MemoryScopeAuthority`.
All changes use the same transaction and command ID, with revision snapshots for
audit. Current-document callers do not need to supply a revision. Forgetting
clears current and historical record bodies and keeps a tombstone against stale
retries. `CoreMemoryHost` gives the engine Cordis admission/drain lifecycle.

`PgCoreMemoryProvider` in execution-plane uses this engine for API and worker
context contribution and `memory.read` / `memory.write`. `materials.ts` defines
the neutral source reference boundary. Context owns model-input assembly; runtime
checks current permissions before adopting history. Every model request reads the
latest authorized document; a changed revision never prevents continuing a session.
Personal reuse requires a private personal task backed by an independent account.

Ordinary conversations and the companion use the same five Markdown documents.
The model judges whether to save or update information using conversation context,
current memory and the user's wishes; no per-conversation switch or mandatory
write rule decides this for it. The host only supplies authorized destinations.
Project writes target the session's attached project, and agent writes the bound agent. `writePolicy` exposes current
destinations even when all documents are empty, and rechecks them at tool dispatch.
Tool descriptions supply update guidance; the reference contributor carries only
host facts. Writes retain normal approval, command receipts and update history.

There are no identity-table memory documents, legacy document adapters, memory
store registry, memory workbench, source catalog, dedicated preference/experience
services or automatic consolidation workers. Schema change `0216_core_memory.sql`
discards old memory data and removes the old tables/columns. It does not import
or map that data. Applied historical SQL files remain schema history only.

Session task notes stay with Session and its membership/event model. Original
files and knowledge remain owned by their applications.

Task-specific semantic ranking, authorized personal reuse in shared work,
cross-Session derivation tracking and backup erasure are not implemented by this
five-scope baseline. Existing execution receipts retain their audit policy;
changing or forgetting a document does not invalidate authorized conversation
history, and historical text is never substituted for the current memory.

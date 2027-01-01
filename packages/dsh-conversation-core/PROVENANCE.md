# DSH Conversation core

Source: https://github.com/deepseek-ai/deepseek-harness
Commit: e8f7b93a344964de3dca1ace9e72b6e4d6de87cb (MIT, copyright 2026 DeepSeek).

Runtime package: `packages/dsh-conversation-core` (explicit browser entry, checked by the browser dependency closure).

`upstream/` preserves the source files listed in `sources.json`; only the diagnostic string literals in `conversation/assembler`, `conversation/group-store`, `conversation/location-index` and `chat/process-groups` are translated in place, so `rebuild.mjs` reproduces the localized runtime. The runtime uses DSH's ConversationNodeAssembler, ConversationLocationIndex, ConversationGroupStore and Chat ProcessState without algorithm changes. `rebuild.mjs` erases TypeScript and remaps internal runtime imports. Only assertNever is selected from util-values, and the three presentation constants are selected from chat-settings. Presentation policy and process title functions are preserved. The published snapshot store resolves its build-time NODE_ENV to production, with no runtime environment lookup. Snapshot store and brand helpers are DSH source, using existing Zustand/Immer packages.

`index.d.ts` is a narrow host-facing structural boundary, not an alternative implementation. KeeCo adapters live outside this directory. They supply already-authorized Session records and keep execution, permissions, credentials, identities and persistence under KeeCo ownership. No DSH provider, agent runtime, host or authorization service is loaded.

Regenerate from this checked-in source: `node vendor/dsh-conversation-core/rebuild.mjs`.

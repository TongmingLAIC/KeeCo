# Agent context: configuration

The default `runtime.context.strategy` is `auto`. When the host has registered the automatic history strategy, input pressure or an oversized tool result can trigger a shorter view that the model can read back in full. Select `full` to preserve the complete input.

`maxCharacters` defaults to 65536 (256–2000000). `summaryCharacters` defaults to 4096 (64–32768) and must be below `maxCharacters`. An optional `maxInputTokens` (256–2000000) must exceed `reservedOutputTokens`, which defaults to 0. `contributorTimeoutMs` defaults to 10000 (1–60000 ms). Platform administrators save these settings and restart the affected service.

## Scope and effective configuration

Conversation configuration affects subsequent tasks in that conversation. Shared installation configuration affects subsequent executions using the installation. Platform startup configuration follows the deployment workflow. Per-call input is not permanent configuration. Running tasks retain their execution bindings; disablement, revocation and operation permissions are still checked. Check the actual effective, pending or restart-required result after saving.

## Validation

Public conversation fields appear only when the plugin declares them. The backend validates and assembles the saved configuration. Keep invalid input as a draft and correct the reported problem; undeclared fields cannot bypass validation. Use dedicated secret forms, never descriptions, messages or combination JSON.

[Back to overview](README.md)

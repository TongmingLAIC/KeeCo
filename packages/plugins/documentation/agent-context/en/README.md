# Agent context

Assembles current input, history, attachments and authorized references before a model call. Contributors and policies determine the actual working set. Context material grants no additional permissions; historical character settings do not imply unconditional truncation.

## Configuration

Platform administrators configure `runtime.context` in the plugin settings and restart the affected service to apply changes.

[Configuration scope and validation](configuration.md)

## Availability and troubleshooting

Loading reflects the actual Cordis runtime. Catalog visibility alone does not grant execution permission; check conversation availability, dependencies, configuration and resource grants. Inspect actual receipts when a task fails. Refreshing a catalog cannot turn a failed task into a successful one.

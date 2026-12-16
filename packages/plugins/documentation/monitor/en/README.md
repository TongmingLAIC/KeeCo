# Runtime monitoring

Keeps bounded diagnostic events with timestamps, components, levels and cursors. Old events are evicted at capacity and subscriptions end with the scope. Events are in memory and do not replace audit, billing or recovery ledgers.

## Review your task performance

On desktop or Web, open **Capabilities → Plugins → KeeCo built-ins → KeeCo Monitor** and enable the plugin. Select the last 1, 7 or 30 days. The foreground panel refreshes every 15 seconds. Loading older tasks pauses automatic refresh and adds up to 50 tasks per page to the sample.

On an assistant reply linked to a task, choose **More actions → View execution steps**. Monitor opens the task timeline at that reply. Follow the link back to the original message, or choose **Open conversation** in the task overview to jump to the final reply.

- Expand a task to see model and tool time. They can overlap. The overview uses up to 128 call records per top-level task and marks incomplete results.
- Select **Manage System One** in the overview to open its plugin controls. Your existing permissions apply. When a task has decision records, **System One decisions** shows counts of decisions, adopted suggestions and fallbacks. Select **Fallbacks only**, then open a task to see the matching steps. The timeline’s decision filter includes visible child tasks and shows the purpose, provider and outcome. The overview counts up to 128 session decisions per top-level task, plus workflow intent decisions. When a workflow falls back, the decision step shows why and the original model call retains its timing and request details. Fallbacks include calls paused by Monitor.
- Open the timeline to inspect the task and its visible descendants, 100 steps per page. Search and filters cover loaded steps. Expand a model call to inspect requests, first text and retries. Trees exceeding 512 runs are marked incomplete.
- Filter diagnostics for repeat reads, failures and waits. Three consecutive failures or repeats trigger a flag. When the first successful read or time outside calls reaches 30 seconds, check the timeline for queueing, approvals and user waits.
- Compare by period, model, tool, execution strategy or the first recorded context strategy version. Percentiles and success rates include only finished tasks, including cancellations. Success does not establish answer accuracy.

New timings begin after the upgrade. Missing milestones remain unknown. Time from submission to first visible reply stays in the sending window until reload. Server timing records are deleted with the run. Details exclude prompts, reasoning text and tool arguments.

You need workspace access and permission to read sessions. The panel only shows tasks you started in the current workspace and can still view. Token counts and recorded costs also require permission to view your own usage.

Disabling the plugin closes the panel and its query endpoint for your account. Host diagnostics continue to run. Task records and the event retention limit stay unchanged.

## Configuration

Conversation capacity is an integer from 1 to 10000, default 300. New tasks use the saved combination. Platform monitor.capacity accepts 10–10000 and requires the administrator deployment workflow; these scopes are different.

[Configuration scope and validation](configuration.md)

## Availability and troubleshooting

Loading reflects the actual Cordis runtime. Catalog visibility alone does not grant execution permission; check conversation availability, dependencies, configuration and resource grants. Inspect actual receipts when a task fails. Refreshing a catalog cannot turn a failed task into a successful one.

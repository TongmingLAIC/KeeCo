package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import ac.cn.tlaic.keeco.trusted.TrustedWire

/**
 * Native handler for the named KeeCo channel (mobile native-bridge 1.0).
 *
 * This is a structural mirror of the SHARED validator
 * (src/native-bridge.ts validateMobileNativeRequestEnvelope) with the SAME
 * closed failure vocabulary:
 *  - `mobile_bridge_envelope_too_large` past the 256 KiB byte bound;
 *  - `mobile_bridge_malformed_envelope` for shape/key/protocol-object/payload
 *    violations (the shared validator does NOT enforce an exact key count,
 *    so neither does this one);
 *  - `mobile_bridge_protocol_incompatible` on major mismatch;
 *  - `mobile_bridge_unknown_operation` for an operation outside the frozen
 *    catalog — a well-formed envelope we simply do not implement;
 *  - `mobile_bridge_operation_unavailable` for catalogued ops with no real
 *    source in this build (host.events);
 *  - `mobile_bridge_cursor_invalid` for a malformed afterCursor.
 *
 * Catalog:
 *  - `host.describe`: truthful capabilities of THIS build, derived from the
 *    REAL trusted-host readiness — nothing is true before the application
 *    bootstrap has actually completed, and `local_execution` stays false
 *    (the QuickJS engine hosts IDENTITY only, never model execution);
 *  - `host.events`: honestly unavailable until a real event source is wired
 *    — never a fake stream. Payload null or {topic: 1..128}; afterCursor,
 *    when present, must match the shared cursor grammar;
 *  - `owner.bootstrap` / `owner.current` (v1.1, phase 5a): forwarded to
 *    the LIVE trusted engine entries of the same names through the process
 *    host holder. The bridge owns NO account logic: it validates the payload
 *    exactly (bootstrap: null or {userAgent ≤ 256}; current: null), refuses
 *    typed when no live host is held or the host is not READY, and maps the
 *    engine's settlement to the shared envelope vocabulary with FIXED
 *    details — engine failure text and any identity data beyond the
 *    sanitized view never cross.
 *  - `session.list` / `session.create` / `session.edit` / `session.history`,
 *    `model.provider.save` / `model.model.save`, `agent.catalog`
 *    (v1.2, phase 5b): the SAME forwarding ladder against the trusted
 *    engine's durable conversation stores (the SQLite Run/session/model
 *    owners on the one driver identity claimed — provider/model writes go
 *    through the REAL catalog application service inside the engine).
 *    Payload schemas are frozen per operation below;
 *    `model.provider.save` carries an OPTIONAL WRITE-ONLY `apiKey` (sealed
 *    in the AndroidKeyStore by the trusted engine, never read back; the
 *    response carries only `hasCredential`); `model.settings.save` accepts
 *    NO `apiKey` — it belongs to `model.provider.save` only.
 *  - `navigation.back.consume` (v1.3, phase 5c): the page's answer to one
 *    hardware back intent pushed by KeecoBackNavigation over the channel.
 *    Not a trusted entry — it settles the back adapter's pending intent
 *    only; the strict `{ requestId, consumed }` mirror lives here.
 *    v1.4 (same phase, this round) adds host→page PUSHES beside requests:
 *    `navigation.back` intents now carry `issuedAt` (epoch ms) so the page
 *    can refuse intents older than the shared decision window, and a typed
 *    `ime.visibility` push reports the host's insets-derived keyboard state
 *    (snapshot on channel earn, one event per transition).
 *  - v1.5 (phase 5d) adds the conversation-slice operations the SHARED
 *    session UI drives, all forwarded to the LIVE trusted engine entries:
 *    `session.draft.create` / `runtime.modes` (no payload),
 *    `session.submission.status` ({ token }), `session.control` (frozen
 *    stop/continue/cancel_queued/edit_queued/steer_queued/send_queued/
 *    reorder_queued vocabulary),
 *    `session.detail` / `session.items` / `session.events` (bounded read
 *    requests; `session.events` maps to the engine's `session.events.poll`
 *    entry), and `session.input.submit` — the canonical submission body.
 *    Native admission for it is the FINITE transport guard only (frozen
 *    top-level key allowlist + required `submissionToken` + the explicitly
 *    sent `kind`); the business body is validated inside the trusted engine
 *    by the ONE shared `sessionSubmissionRequestSchema` (the same contract
 *    the desktop route parses), so nothing is silently stripped between the
 *    page and the Session boundary and no native mirror can drift from it.
 *    Structural budget parity: TrustedWire.parse already refuses any
 *    envelope past 4096 nodes or depth 16, matching the shared payload
 *    node/depth budget.
 *  - v1.6 (phase 5d enterprise) adds the account-connection operations the
 *    SHARED profile/device-authorization UI drives, all forwarded to the
 *    live trusted engine's account.connection.* entries (the SAME
 *    AccountConnections/SqliteDeviceTrustStore owners and the SAME
 *    shared device-authorization flow core the desktop registrar composes,
 *    serialized through the driver's account-connection coordination key):
 *    `account.connection.list`, `account.connection.authorization.start`
 *    ({ origin ≤ 2048 }), `account.connection.authorization.status` /
 *    `.cancel` (null), `account.connection.preview` / `.connect`
 *    ({ authorizationCode ≤ 4096, confirmAccountId? ≤ 256 }), and
 *    `account.connection.revoke` ({ connectionId ≤ 128 }). Native admission
 *    for these is the FINITE transport guard only (bounded string fields);
 *    origin admission, authorization-code parsing and the preview/consume/
 *    revoke ladder are business decisions the trusted entry and the shared
 *    flow core make — no native mirror of them can drift.
 *  - v1.7 (phase 5d enterprise) adds the authorized-model operations the
 *    SHARED model selector and default-model preference drive, all forwarded
 *    to the live trusted engine's model entries (the SAME catalog service and
 *    connected-models registrar the chat lane dispatches through):
 *    `model.catalog` (null or { view?, operation? } with the desktop
 *    GET /api/self/v1/models query vocabulary), `model.default.get` (null),
 *    and `model.default.save` ({ defaultModelId: 1..256 chars — the shared
 *    preferenceUpdateSchema bound }). Native admission is the FINITE
 *    transport guard only; authorized rows, the effective default and its
 *    live availability are the trusted entry's verdicts — no native mirror
 *    of catalog policy or availability inference can drift.
 */
object KeecoNativeBridge {

    private const val PROTOCOL_MAJOR = 1L
    private const val PROTOCOL_MINOR = 34L
    private const val MAX_ENVELOPE_BYTES = 256 * 1024
    private const val MAX_USER_AGENT = 256
    private const val MAX_TITLE = 200
    private const val MAX_SESSION_ID = 128
    /**
     * Shared sequence-cursor ceiling (2^53 - 1), mirroring the JS contracts
     * SESSION_SEQ_MAX and the trusted wire's own safe-integer bound: the UI's
     * initial-timeline sentinel `before: Number.MAX_SAFE_INTEGER` must pass this
     * transport guard, and the wire parser delivers it as exactly this Long.
     */
    private const val SESSION_SEQ_MAX = 9_007_199_254_740_991L
    private val KEY_PATTERN = Regex("^nb-[0-9a-f]{8,64}$")
    private val BACK_REQUEST_ID_PATTERN = Regex("^nbk-[0-9a-f]{8,64}$")
    private val CURSOR_PATTERN = Regex("^[A-Za-z0-9._:-]{1,128}$")
    private val PROVIDER_KEY_PATTERN = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")
    private val HTTPS_URL_PATTERN = Regex("^https?://[^\\s]{1,500}$")
    private val PROVIDER_SAVE_FIELDS = listOf(
        "providerId", "providerKey", "name", "alias", "baseUrl", "apiKey", "status"
    )
    private val MODEL_SETUP_PROTOCOLS = setOf("openai.chat", "openai.responses", "anthropic.messages", "gemini.generate_content")
    private val MODEL_SAVE_FIELDS = listOf(
        "id", "providerId", "modelId", "upstreamModelId", "protocol", "displayName", "contextLength", "maxOutputTokens", "status"
    )
    private val OPERATIONS = setOf(
"agenda.due",
"agenda.dismiss",

 "account.todos",
"todo.capabilities",
"todo.reminders.request", "todo.reminders.open",
"todo.links",

        "todo.list",
        "todo.get",
        "todo.create",
        "todo.update",
        "todo.delete",
        "contact.list",
        "contact.create",
        "contact.update",
        "contact.delete",
        "agenda.snapshot",
        "agenda.capabilities",
        "agenda.create",
        "agenda.mutate",
        "notification.list",
        "notification.read",

        "peer.command",
        "host.describe",
        "host.events",
        "app.update",
        "owner.bootstrap",
        "owner.current",
        "project.list", "project.get", "project.create", "project.update", "project.materials", "project.assign", "project.sessions", "project.sessionPages", "session.search",
        "session.list",
        "session.create",
        "session.edit",
        "session.history",
        "memory.recall.preview",
        "memory.scopes",
        "memory.document.get",
        "memory.document.save",
        "memory.document.history",
        "memory.document.forget",
        "memory.call",
        "permission.activity.list",
        "capability.authorizations.list",
        "capability.mode.set",
        "capability.settings.batch",
        "run.approvals", "run.approval.decide", "run.approval.mode.get", "run.approval.mode.set",
        "device.execution.status", "device.execution.permission.request", "device.execution.disconnect", "device.execution.query",
        "device.execution.describe", "device.execution.open", "device.execution.observe", "device.execution.act", "device.execution.close",
        "office.read", "files.list", "files.get", "files.version", "device.describe", "device.start", "device.poll", "device.cancel",
        "attachment.begin", "attachment.append", "attachment.commit", "attachment.cancel", "attachment.metadata", "attachment.read.open", "attachment.read", "attachment.read.close",
        "speech.models", "speech.open", "speech.send", "speech.poll", "speech.finish", "speech.close", "speech.preference.get", "speech.preference.save",
        "meeting.list", "meeting.get", "meeting.command",
        "session.draft.create",
        "session.input.submit",
        "session.submission.status",
        "session.control",
        "session.detail",
        "session.planReview",
        "session.contextStatistics",
        "session.feedback.get",
        "session.feedback.save",
        "session.recover",
        "session.commands",
        "session.goals.list",
        "session.goals.create",
        "session.goals.control",
        "session.items",
        "session.events",
        "result.read",
        "result.release",
        "runtime.ui.snapshot",
        "feishu.personal",
        "plugin.packages.list",
        "plugin.packages.code-approval",
        "plugin.installations.list",
        "plugin.installations.inspect",
        "plugin.installations.control",
        "runtime.modes",
        "model.settings.get",
        "model.settings.save",
        "model.provider.save",
        "model.provider.importGateway",
        "model.model.save",
        "model.catalog",
        "model.check",
        "model.provider.discover",
        "model.default.get",
        "model.default.save",
        "agent.catalog",
        "starmap.groups",
        "account.connection.list",
        "account.connection.authorization.start",
        "account.connection.authorization.status",
        "account.connection.authorization.cancel",
        "account.connection.preview",
        "account.connection.connect",
        "account.connection.revoke",
        "account.resources",
        "navigation.back.consume"
    )
    private val TRUSTED_ENTRIES = mapOf(
"agenda.due" to "agenda.due",
"agenda.dismiss" to "agenda.dismiss",

 "account.todos" to "account.todos",
"todo.capabilities" to "todo.capabilities",
"todo.reminders.request" to "todo.reminders.request",
"todo.reminders.open" to "todo.reminders.open",
"todo.links" to "todo.links",

        "todo.list" to "todo.list",
        "todo.get" to "todo.get",
        "todo.create" to "todo.create",
        "todo.update" to "todo.update",
        "todo.delete" to "todo.delete",
        "contact.list" to "contact.list",
        "contact.create" to "contact.create",
        "contact.update" to "contact.update",
        "contact.delete" to "contact.delete",
        "agenda.snapshot" to "agenda.snapshot",
        "agenda.capabilities" to "agenda.capabilities",
        "agenda.create" to "agenda.create",
        "agenda.mutate" to "agenda.mutate",
        "notification.list" to "notification.list",
        "notification.read" to "notification.read",

        "peer.command" to "peer.command",
        "owner.bootstrap" to "owner.bootstrap",
        "owner.current" to "owner.current",
        "project.list" to "project.list",
        "project.get" to "project.get",
        "project.create" to "project.create",
        "project.update" to "project.update",
        "project.materials" to "project.materials",
        "project.assign" to "project.assign",
        "project.sessions" to "project.sessions",
        "project.sessionPages" to "project.sessionPages",
        "session.search" to "session.search",
        "session.list" to "session.list",
        "session.create" to "session.create",
        "session.edit" to "session.edit",
        "session.history" to "session.history",
        "memory.recall.preview" to "memory.recall.preview",
        "memory.scopes" to "memory.scopes",
        "memory.document.get" to "memory.document.get",
        "memory.document.save" to "memory.document.save",
        "memory.document.history" to "memory.document.history",
        "memory.document.forget" to "memory.document.forget",
        "memory.call" to "memory.call",
        "permission.activity.list" to "permission.activity.list",
        "capability.authorizations.list" to "capability.authorizations.list",
        "capability.mode.set" to "capability.mode.set",
        "capability.settings.batch" to "capability.settings.batch",
        "run.approvals" to "run.approvals",
        "run.approval.decide" to "run.approval.decide",
        "run.approval.mode.get" to "run.approval.mode.get",
        "run.approval.mode.set" to "run.approval.mode.set",
        "office.read" to "office.read",
        "files.list" to "files.list",
        "files.get" to "files.get",
        "files.version" to "files.version",
        "device.execution.status" to "device.execution.status",
        "device.execution.permission.request" to "device.execution.permission.request",
        "device.execution.disconnect" to "device.execution.disconnect",
        "device.execution.query" to "device.execution.query",
        // Display inspection is confined to the native acceptance host.
        "device.describe" to "device.describe",
        "device.start" to "device.start",
        "device.poll" to "device.poll",
        "device.cancel" to "device.cancel",
        "attachment.begin" to "attachment.begin",
        "attachment.append" to "attachment.append",
        "attachment.commit" to "attachment.commit",
        "attachment.cancel" to "attachment.cancel",
        "attachment.metadata" to "attachment.metadata",
        "attachment.read.open" to "attachment.read.open",
        "attachment.read" to "attachment.read",
        "attachment.read.close" to "attachment.read.close",
        "speech.models" to "speech.models",
        "speech.open" to "speech.open",
        "speech.send" to "speech.send",
        "speech.poll" to "speech.poll",
        "speech.finish" to "speech.finish",
        "speech.close" to "speech.close",
        "speech.preference.get" to "speech.preference.get",
        "speech.preference.save" to "speech.preference.save",
        "meeting.list" to "meeting.list",
        "meeting.get" to "meeting.get",
        "meeting.command" to "meeting.command",
        "session.draft.create" to "session.draft.create",
        "session.input.submit" to "session.input.submit",
        "session.submission.status" to "session.submission.status",
        "session.control" to "session.control",
        "session.detail" to "session.detail",
        "session.planReview" to "session.planReview",
        "session.contextStatistics" to "session.contextStatistics",
        "session.feedback.get" to "session.feedback.get",
        "session.feedback.save" to "session.feedback.save",
        "session.recover" to "session.recover",
        "session.commands" to "session.commands",
        "session.goals.list" to "session.goals.list",
        "session.goals.create" to "session.goals.create",
        "session.goals.control" to "session.goals.control",
        "session.items" to "session.items",
        "session.events" to "session.events.poll",
        "result.read" to "result.read",
        "result.release" to "result.release",
        "runtime.ui.snapshot" to "runtime.ui.snapshot",
        "feishu.personal" to "feishu.personal",
        "plugin.packages.list" to "plugin.packages.list",
        "plugin.packages.code-approval" to "plugin.packages.code-approval",
        "plugin.installations.list" to "plugin.installations.list",
        "plugin.installations.inspect" to "plugin.installations.inspect",
        "plugin.installations.control" to "plugin.installations.control",
        "runtime.modes" to "runtime.modes",
        "model.settings.get" to "model.settings.get",
        "model.settings.save" to "model.settings.save",
        "model.provider.save" to "model.provider.save",
        "model.provider.importGateway" to "model.provider.importGateway",
        "model.model.save" to "model.model.save",
        "model.catalog" to "model.catalog",
        "model.check" to "model.check",
        "model.provider.discover" to "model.provider.discover",
        "model.default.get" to "model.default.get",
        "model.default.save" to "model.default.save",
        "agent.catalog" to "agent.catalog",
        "starmap.groups" to "starmap.groups",
        "account.connection.list" to "account.connection.list",
        "account.connection.authorization.start" to "account.connection.authorization.start",
        "account.connection.authorization.status" to "account.connection.authorization.status",
        "account.connection.authorization.cancel" to "account.connection.authorization.cancel",
        "account.connection.preview" to "account.connection.preview",
        "account.connection.connect" to "account.connection.connect",
        "account.connection.revoke" to "account.connection.revoke",
        "account.resources" to "account.resources"
    )

    /**
     * Truthful capability report for this build. Only what is really wired
     * AND currently live is true; everything else is false — the page can
     * never learn a capability that does not exist. `local_execution` is
     * false by design: the QuickJS realm is the identity engine, not a
     * model-execution runtime.
     */
    private fun capabilities(): Map<String, Boolean> {
        val ready = TrustedHostHolder.currentReadiness() ==
            TrustedHostHolder.Readiness.READY
        return mapOf(
            "verified_mobile_runtime" to ready,
            "local_sqlite" to ready,          // exclusive app-private binding
            "os_secure_storage" to ready,     // AndroidKeyStore-backed slots
            "local_execution" to false,       // identity-only QuickJS realm
            "private_files" to false,         // not wired in this slice
            "offline_pending_queue" to false  // not wired in this slice
        )
    }

    /**
     * Handles one raw JSON request string; ALWAYS answers EXACTLY ONE
     * envelope through [reply]. Synchronous operations (host.describe,
     * host.events) answer on the caller's thread; the trusted-account
     * operations answer when the engine settlement arrives — never later
     * than the caller's own bridge deadline, which the shim/page owns.
     */
    fun handleMessage(
        raw: String,
        invokeTrusted: ((String, String?) -> java.util.concurrent.CompletableFuture<ac.cn.tlaic.keeco.trusted.TrustedSettlements.Settlement>?)? = TrustedHostHolder.captureInvoker(),
        update: ((String, (Map<String, Any>) -> Unit) -> Unit)? = null,
        reply: (String) -> Unit
    ) {
        if (TrustedWire.utf8Bytes(raw) > MAX_ENVELOPE_BYTES) {
            reply(failureResponse(null, "mobile_bridge_envelope_too_large"))
            return
        }
        val parsed = try {
            TrustedWire.parse(raw)
        } catch (_: TrustedWire.WireException) {
            reply(failureResponse(null, "mobile_bridge_malformed_envelope"))
            return
        }
        if (parsed !is Map<*, *>) {
            reply(failureResponse(null, "mobile_bridge_malformed_envelope"))
            return
        }
        val key = parsed["key"]
        val keyString = if (key is String && KEY_PATTERN.matches(key)) key else null
        // The shared validator checks: kind, protocol object shape, key
        // grammar, operation string. It does NOT enforce an exact member
        // count, and neither does this mirror.
        if (parsed["kind"] != "request" || keyString == null) {
            reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
            return
        }
        val protocol = parsed["protocol"]
        if (protocol !is Map<*, *> ||
            protocol["major"] !is Long || (protocol["major"] as Long) < 1 ||
            protocol["minor"] !is Long || (protocol["minor"] as Long) < 0
        ) {
            reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
            return
        }
        if ((protocol["major"] as Long) != PROTOCOL_MAJOR) {
            reply(failureResponse(keyString, "mobile_bridge_protocol_incompatible"))
            return
        }
        val operation = parsed["operation"]
        if (operation !is String) {
            reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
            return
        }
        if (operation !in OPERATIONS) {
            reply(failureResponse(keyString, "mobile_bridge_unknown_operation"))
            return
        }
        val payload = parsed["payload"]
        if (payload != null && payload !is Map<*, *>) {
            reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
            return
        }
        // afterCursor is legal for host.events (stream op); validated when
        // present and non-null against the shared cursor grammar.
        if (parsed.containsKey("afterCursor")) {
            val afterCursor = parsed["afterCursor"]
            if (afterCursor != null &&
                !(afterCursor is String && CURSOR_PATTERN.matches(afterCursor))
            ) {
                reply(failureResponse(keyString, "mobile_bridge_cursor_invalid"))
                return
            }
        }
        if (operation in TRUSTED_ENTRIES) {
            dispatchTrustedEntry(operation, payload as Map<*, *>?, keyString, invokeTrusted, reply)
            return
        }
        when (operation) {
            "app.update" -> {
                val action = payload?.get("action")
                if (payload?.size != 1 || action !is String || action !in setOf("status", "check", "download", "install")) {
                    reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
                } else if (update == null) {
                    reply(failureResponse(keyString, "mobile_bridge_operation_unavailable"))
                } else {
                    update(action) { snapshot ->
                        reply(TrustedWire.write(mapOf(
                            "kind" to "result", "protocol" to protocolOf(), "key" to keyString,
                            "result" to mapOf("data" to snapshot)
                        )))
                    }
                }
            }
            "host.describe" -> {
                if (payload != null) {
                    reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
                } else {
                    reply(
                        TrustedWire.write(
                            linkedMapOf(
                                "kind" to "result",
                                "protocol" to protocolOf(),
                                "key" to keyString,
                                "result" to linkedMapOf(
                                    "protocol" to protocolOf(),
                                    "capabilities" to capabilities(),
                                    "platformLabel" to "android"
                                )
                            )
                        )
                    )
                }
            }
            "host.events" -> {
                // Payload: null or { topic: 1..128 chars } only.
                if (payload != null && !validEventsPayload(payload)) {
                    reply(failureResponse(keyString, "mobile_bridge_malformed_envelope"))
                } else {
                    // Honest: no event source is wired in this slice.
                    reply(
                        failureResponse(
                            keyString,
                            "mobile_bridge_operation_unavailable",
                            "host.events has no event source in this build"
                        )
                    )
                }
            }
            "navigation.back.consume" -> consumeBackIntent(payload, keyString, reply)
            else -> reply(failureResponse(keyString, "mobile_bridge_unknown_operation"))
        }
    }

    /**
     * `navigation.back.consume` (v1.3): the page's typed answer to ONE
     * hardware back intent. Payload is EXACTLY `{ requestId, consumed }` with
     * a host-minted `nbk-` token (the page only ever echoes it) and a
     * boolean; anything else is malformed. A token that matches the pending
     * intent settles the decision; a stale or foreign token is an honest
     * operation failure — the adapter's deadline already decided that press.
     */
    private fun consumeBackIntent(
        payload: Map<*, *>?,
        key: String,
        reply: (String) -> Unit
    ) {
        val keys = payload?.keys?.filterIsInstance<String>() ?: emptyList()
        val requestId = payload?.get("requestId")
        val consumed = payload?.get("consumed")
        val wellFormed = payload != null &&
            keys.size == payload.size &&
            keys.size == 2 &&
            keys.all { it == "requestId" || it == "consumed" } &&
            requestId is String &&
            BACK_REQUEST_ID_PATTERN.matches(requestId) &&
            consumed is Boolean
        if (!wellFormed) {
            reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
            return
        }
        if (!KeecoBackNavigation.consumeBackIntent(requestId as String, consumed as Boolean)) {
            reply(
                failureResponse(
                    key,
                    "mobile_bridge_operation_failed",
                    "the back intent is no longer pending"
                )
            )
            return
        }
        reply(
            TrustedWire.write(
                linkedMapOf(
                    "kind" to "result",
                    "protocol" to protocolOf(),
                    "key" to key,
                    "result" to linkedMapOf("acknowledged" to true)
                )
            )
        )
    }

    /**
     * Forwards one trusted-entry operation (account.* v1.1; session.* /
     * model.settings.* / agent.catalog v1.2) to the LIVE trusted engine entry
     * of the same name.
     *
     * Honest refusal ladder, each rung typed with a FIXED detail:
     *  1. malformed payload (schema below) — malformed envelope;
     *  2. no live held host / host not READY — operation unavailable (the
     *     page retries; this is the honest state while the async lifecycle
     *     coordinator is still converging or after a failed bootstrap);
     *  3. engine refusal (suspended / overflow / entry failure) — operation
     *     failed, with the engine's failure CODE mapped to a fixed
     *     explanation; the engine's detail text never crosses.
     */
    internal fun validTransferBinding(result: Any?, callId: String, entry: String): Boolean {
        if (result !is Map<*, *> || result["kind"] != "keeco.result-transfer") return true
        return result["sourceCallId"] == callId && result["sourceEntry"] == entry
    }

    private fun dispatchTrustedEntry(
        operation: String,
        payload: Map<*, *>?,
        key: String,
        invokeTrusted: ((String, String?) -> java.util.concurrent.CompletableFuture<ac.cn.tlaic.keeco.trusted.TrustedSettlements.Settlement>?)?,
        reply: (String) -> Unit
    ) {
        val entry = TRUSTED_ENTRIES.getValue(operation)
        val payloadJson = when (operation) {
"agenda.due", "agenda.dismiss", "account.todos", "todo.capabilities", "todo.reminders.request", "todo.reminders.open", "todo.links", "todo.list", "todo.get", "todo.create", "todo.update", "todo.delete", "contact.list", "contact.create", "contact.update", "contact.delete", "agenda.snapshot", "agenda.capabilities", "agenda.create", "agenda.mutate", "notification.list", "notification.read" -> {
 if(payload == null || !validPersonalPayload(operation,payload)){reply(failureResponse(key,"mobile_bridge_malformed_envelope"));return}
 TrustedWire.write(payload)
 }
            "peer.command" -> {
                val actions = setOf("interfaces", "sync-resources", "status", "prepare", "check-connection", "discovery-scan", "nearby-verify", "renew-certificate", "configure", "invite", "cancel-invite", "preview", "join", "remote-services", "remote-join", "remote-configure", "sync", "decide", "revoke", "grant", "revoke-grant", "inspect", "sessions-list", "sessions-create", "sessions-request", "resource-grants", "agent-groups")
                if (payload == null || payload.keys != setOf("action", "input") || payload["action"] !in actions || payload["input"] !is Map<*, *>) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return
                }
                TrustedWire.write(payload)
            }
            "plugin.packages.list" -> {
                if (payload != null && (payload.keys != setOf("inventory") ||
                    payload["inventory"] !in setOf("cordis", "runtime-capabilities"))) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                if (payload == null) "null" else TrustedWire.write(payload)
            }
            "model.settings.get" -> {
                if (payload != null && payload != mapOf("view" to "services")) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                if (payload == null) "null" else TrustedWire.write(payload)
            }
            "project.list", "owner.current", "model.default.get", "agent.catalog",
            "session.draft.create", "session.commands", "runtime.modes", "runtime.ui.snapshot", "plugin.installations.list",
            "account.connection.list", "account.connection.authorization.status",
            "account.connection.authorization.cancel" -> {
                if (payload != null) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                "null"
            }
            "starmap.groups" -> {
                if (payload == null || !validStarmapCommand(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return
                }
                TrustedWire.write(payload)
            }
            "feishu.personal", "plugin.installations.inspect", "plugin.installations.control", "plugin.packages.code-approval" -> {
                if (payload == null || !validPluginPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return
                }
                TrustedWire.write(payload)
            }
            "project.get", "project.create", "project.update", "project.materials", "project.assign", "project.sessions", "project.sessionPages", "session.search" -> {
                if (payload == null || !validNavigationPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.list" -> {
                if (!validSessionListPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                if (payload == null) "null" else TrustedWire.write(payload)
            }
            "session.submission.status" -> {
                if (payload == null || !validSubmissionStatusPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.control" -> {
                if (payload == null || !validSessionControlPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "result.read", "result.release", "memory.recall.preview", "memory.scopes", "memory.document.get", "memory.document.save", "memory.document.history", "memory.document.forget", "memory.call",
            "permission.activity.list", "capability.authorizations.list", "capability.mode.set", "capability.settings.batch" -> {
                if (payload == null) { reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return }
                TrustedWire.write(payload)
            }
            "run.approvals", "run.approval.decide", "run.approval.mode.get", "run.approval.mode.set" -> {
                if (payload == null) { reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return }
                TrustedWire.write(payload)
            }
            "device.execution.status", "device.execution.permission.request", "device.execution.disconnect", "device.execution.query",
            "office.read", "device.describe", "device.start", "device.poll", "device.cancel",
            "attachment.begin", "attachment.append", "attachment.commit", "attachment.cancel", "attachment.metadata", "attachment.read.open", "attachment.read", "attachment.read.close" -> {
                if (payload == null) { reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return }
                TrustedWire.write(payload)
            }
            "speech.models", "speech.open", "speech.send", "speech.poll", "speech.finish", "speech.close", "speech.preference.get", "speech.preference.save" -> {
                if (payload == null || !validSpeechPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return
                }
                TrustedWire.write(payload)
            }
            "files.list", "files.get", "files.version" -> {
                if (payload == null || !validFilesPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope")); return
                }
                TrustedWire.write(payload)
            }
            "meeting.list", "meeting.get", "meeting.command" -> {
                if (payload == null || !validMeetingPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.feedback.get", "session.feedback.save",
            "session.recover", "session.goals.list", "session.goals.create", "session.goals.control" -> {
                if (payload == null || !validSessionActionPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.detail", "session.planReview", "session.contextStatistics", "session.items", "session.events" -> {
                if (payload == null || !validSessionReadPayload(operation, payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.input.submit" -> {
                if (payload == null || !validSessionSubmitPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "owner.bootstrap" -> {
                if (!validBootstrapPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                if (payload == null || !payload.containsKey("userAgent")) {
                    // null and {} are the same call: no audit metadata.
                    "null"
                } else {
                    TrustedWire.write(mapOf("userAgent" to payload["userAgent"]!!))
                }
            }
            "account.connection.authorization.start" -> {
                // FINITE transport guard only: a bounded non-empty origin
                // string. HTTPS/origin admission is the trusted flow core's
                // business decision (authorizationOrigin), never mirrored here.
                if (payload == null || !validConnectionStartPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(mapOf("origin" to payload["origin"]!!))
            }
            "account.connection.preview", "account.connection.connect" -> {
                if (payload == null || !validConnectionCodePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                val body = linkedMapOf<String, Any?>(
                    "authorizationCode" to payload["authorizationCode"]!!
                )
                val confirmAccountId = payload["confirmAccountId"]
                if (confirmAccountId != null) body["confirmAccountId"] = confirmAccountId
                TrustedWire.write(body)
            }
            "account.connection.revoke" -> {
                if (payload == null || !validConnectionRevokePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(mapOf("connectionId" to payload["connectionId"]!!))
            }
            "account.resources" -> {
                val actions = setOf("catalog", "summary", "model", "agent", "result", "cancel", "approval")
                val connectionId = payload?.get("connectionId")
                if (payload == null || payload.keys.any { it !in setOf("action", "connectionId", "input") } ||
                    payload["action"] !in actions || connectionId !is String || connectionId.length !in 1..200 ||
                    (payload.containsKey("input") && payload["input"] !is Map<*, *>)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.create" -> {
                if (!validSessionCreatePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                if (payload == null) "null" else TrustedWire.write(payload)
            }
            "session.edit" -> {
                if (payload == null || !validSessionEditPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "session.history" -> {
                if (!validSessionHistoryPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                val body = linkedMapOf<String, Any?>(
                    "sessionId" to payload!!["sessionId"]
                )
                val limit = payload["limit"]
                if (limit != null) body["limit"] = limit
                TrustedWire.write(body)
            }
            "model.settings.save" -> {
                if (!validModelSettingsSavePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                val body = linkedMapOf<String, Any?>(
                    "defaultModelId" to payload!!["defaultModelId"]
                )
                val name = payload["defaultModelName"]
                if (name != null) body["defaultModelName"] = name
                TrustedWire.write(body)
            }
            "model.provider.importGateway" -> {
                val origin = payload?.get("origin") as? String
                val ticket = payload?.get("ticket") as? String
                val providerKey = payload?.get("providerKey") as? String
                val name = payload?.get("name") as? String
                if (payload == null || payload.size != 4 ||
                    origin == null || origin.length > 320 || !origin.matches(Regex("https://[^/@?#\\s]+")) ||
                    ticket == null || !ticket.matches(Regex("[A-Za-z0-9_-]{43}")) ||
                    providerKey == null || !PROVIDER_KEY_PATTERN.matches(providerKey) ||
                    name.isNullOrBlank() || name.length > 256) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "model.provider.save" -> {
                if (!validModelProviderSavePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                val body = linkedMapOf<String, Any?>()
                for (field in PROVIDER_SAVE_FIELDS) {
                    val value = payload!![field]
                    if (value != null) body[field] = value
                }
                TrustedWire.write(body)
            }
            "model.model.save" -> {
                if (!validModelModelSavePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                val body = linkedMapOf<String, Any?>()
                for (field in MODEL_SAVE_FIELDS) {
                    val value = payload!![field]
                    if (value != null) body[field] = value
                }
                TrustedWire.write(body)
            }
            "model.provider.discover" -> {
                val providerId = payload?.get("providerId")
                val protocol = payload?.get("protocol")
                if (payload == null || payload.keys.any { it != "providerId" && it != "protocol" } ||
                    providerId !is String || providerId.isEmpty() || providerId.length > 256 ||
                    (protocol != null && protocol !in MODEL_SETUP_PROTOCOLS)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload)
            }
            "model.check" -> {
                val modelId = payload?.get("modelId")
                if (payload != null && (payload.keys.any { it != "modelId" } ||
                    (payload.containsKey("modelId") && (modelId !is String || modelId.isBlank() || modelId.length > 256)))) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(payload ?: emptyMap<String, Any>())
            }
            "model.catalog" -> {
                // FINITE transport guard only: null, or the desktop query
                // vocabulary { view?, operation? } (null equals absent). The
                // route's own defaulting lives in the trusted entry.
                if (!validModelCatalogPayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                if (payload == null) "null" else {
                    val body = linkedMapOf<String, Any?>()
                    val view = payload["view"]
                    if (view != null) body["view"] = view
                    val catalogOperation = payload["operation"]
                    if (catalogOperation != null) body["operation"] = catalogOperation
                    TrustedWire.write(body)
                }
            }
            "model.default.save" -> {
                if (payload == null || !validModelDefaultSavePayload(payload)) {
                    reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                    return
                }
                TrustedWire.write(mapOf("defaultModelId" to payload["defaultModelId"]!!))
            }
            else -> {
                reply(failureResponse(key, "mobile_bridge_malformed_envelope"))
                return
            }
        }
        if (TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY) {
            reply(
                failureResponse(
                    key,
                    "mobile_bridge_operation_unavailable",
                    "the trusted host is not ready; the account state is not yet verified"
                )
            )
            return
        }
        val future = invokeTrusted?.invoke(entry, payloadJson)
        if (future == null) {
            reply(
                failureResponse(
                    key,
                    "mobile_bridge_operation_unavailable",
                    "no live trusted host is held in this process"
                )
            )
            return
        }
        future.whenComplete { settlement, failure ->
            val envelope = if (failure != null) {
                failureResponse(
                    key,
                    "mobile_bridge_operation_failed",
                    "the trusted entry call did not settle"
                )
            } else if (settlement.ok && !validTransferBinding(settlement.result, settlement.callId, entry)) {
                failureResponse(key, "mobile_bridge_response_invalid", "the transferred result does not belong to this call")
            } else if (settlement.ok) {
                TrustedWire.write(
                    linkedMapOf(
                        "kind" to "result",
                        "protocol" to protocolOf(),
                        "key" to key,
                        "result" to settlement.result
                    )
                )
            } else {
                failureResponse(
                    key,
                    "mobile_bridge_operation_failed",
                    fixedTrustedDetail(settlement.failureCode)
                )
            }
            reply(envelope)
        }
    }

    private fun validSessionCreatePayload(payload: Map<*, *>?): Boolean {
        if (payload == null || payload.isEmpty()) return true
        val keys = stringKeys(payload) ?: return false
        if (keys.any { it != "title" && it != "commandKey" && it != "projectId" }) return false
        val title = payload["title"] as? String ?: return false
        if (title.length > MAX_TITLE) return false
        if ("commandKey" !in keys) return "projectId" !in keys
        if (title.isBlank() || !bounded(payload["commandKey"], 8, 200)) return false
        if ("projectId" !in keys) return true
        val projectId = payload["projectId"] as? String ?: return false
        return projectId.matches(Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"))
    }

    /**
     * session.history requires { sessionId: 1..128 chars } with an optional
     * integer limit in 1..200; every other key is refused.
     */
    private fun validSessionHistoryPayload(payload: Map<*, *>?): Boolean {
        if (payload == null || payload.isEmpty()) return false
        val sessionId = payload["sessionId"]
        if (sessionId !is String || sessionId.isEmpty() || sessionId.length > MAX_SESSION_ID) {
            return false
        }
        val keys = payload.keys.filterIsInstance<String>()
        if (keys.size != payload.size) return false
        if (keys.any { it != "sessionId" && it != "limit" }) return false
        val limit = payload["limit"]
        if (limit == null) return true
        if (limit !is Long || limit < 1 || limit > 200) return false
        return true
    }

    /**
     * model.settings.save requires { defaultModelId: non-empty string } with
     * an optional string defaultModelName. An `apiKey` key is REFUSED here at
     * the protocol layer — provider keys land only in the AndroidKeyStore
     * secure-store facility (ABI 1.1), never in a bridge payload.
     */
    private fun validModelSettingsSavePayload(payload: Map<*, *>?): Boolean {
        if (payload == null) return false
        val modelId = payload["defaultModelId"]
        if (modelId !is String || modelId.length !in 1..256) return false
        val keys = payload.keys.filterIsInstance<String>()
        if (keys.size != payload.size) return false
        if (keys.any { it != "defaultModelId" && it != "defaultModelName" }) return false
        val name = payload["defaultModelName"]
        if (name != null && (name !is String || name.length > 256)) return false
        return true
    }

    /**
     * model.provider.save (mirror of the shared v1.2 validator): accepts only
     * providerId/providerKey/name/alias/baseUrl/apiKey/status; NULL EQUALS ABSENT
     * for every optional field. Create (no providerId) requires providerKey
     * (lowercase slug), name and an http(s) baseUrl; update refuses providerKey
     * (immutable — providerId addresses the row). apiKey is WRITE-ONLY: a
     * string of 8..4096 chars that the trusted engine seals in the OS
     * keystore before storage; it is never read back across this bridge.
     */
    /** Transport shape only; the same domain Zod schema validates the complete payload in the trusted realm. */
    private fun validPersonalPayload(operation:String,payload:Map<*,*>):Boolean {
      val fields=when(operation){
        "account.todos"->setOf("connectionId","input")
        "todo.list"->setOf("cursor")
        "todo.capabilities","todo.reminders.request","todo.reminders.open"->emptySet()
        "todo.links"->setOf("kind","target")
        "todo.get","notification.read"->setOf("id")
        "todo.create"->setOf("title","commandKey","details")
        "todo.update"->setOf("id","title","completed","expectedRevision","details","comment","repeatScope")
        "todo.delete","contact.delete"->setOf("id","expectedRevision")
        "contact.list"->setOf("query","cursor")
        "contact.create"->setOf("name","email","phone","notes","commandKey")
        "contact.update"->setOf("id","name","email","phone","notes","expectedRevision")
        "agenda.snapshot" -> return payload.all { (key, value) ->
            key in setOf("from", "until") && value is String && isoDay.matches(value)
        }
        "agenda.capabilities","agenda.due"->emptySet()
        "agenda.dismiss"->setOf("eventId","until")
        "agenda.create"->setOf("commandKey","event")
        "agenda.mutate"->setOf("sourceId","eventId","mutation")
        "notification.list"->setOf("limit")
        else->return false
      }
      return payload.keys.all{it in fields}
    }
    private val isoDay = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}")
    private val utcTime = Regex("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]+)?)?Z")

    private fun validMeetingPayload(operation: String, payload: Map<*, *>): Boolean {
        if (operation == "meeting.list") return payload.all { (key, value) ->
            value is String && when (key) {
                "after" -> entityId.matches(value)
                "projectId" -> value == "none" || entityId.matches(value)
                "from", "until" -> value.length <= 64 && utcTime.matches(value)
                else -> false
            }
        }
        val read = operation == "meeting.get"
        val allowed = setOf("sessionId", "afterSource", "meetingId", if (read) "history" else "command")
        if (payload.keys.any { it !in allowed }) return false
        val session = payload["sessionId"] as? String ?: return false
        if (!session.matches(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"))) return false
        if (payload.containsKey("meetingId") && !entityId.matches(payload["meetingId"] as? String ?: return false)) return false
        val cursor = payload["afterSource"]
        if (payload.containsKey("afterSource") && (cursor !is Long || cursor !in 0L..SESSION_SEQ_MAX)) return false
        return if (read) !payload.containsKey("history") || payload["history"] is Boolean
               else payload["command"] is Map<*, *>
    }

    private fun validSpeechPayload(operation: String, payload: Map<*, *>): Boolean {
        val allowed = when(operation) {
            "speech.models", "speech.preference.get" -> emptySet()
            "speech.open" -> setOf("modelId")
            "speech.send" -> setOf("streamId", "pcmBase64")
            "speech.preference.save" -> setOf("mode", "provider", "providerConfig")
            else -> setOf("streamId")
        }
        if (payload.keys.any { it !in allowed }) return false
        if ("streamId" in allowed && (payload["streamId"] as? String)?.matches(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")) != true) return false
        if (operation == "speech.send" && ((payload["pcmBase64"] as? String)?.length ?: 100000) > 87384) return false
        if (operation == "speech.open" && payload.containsKey("modelId") && (payload["modelId"] !is String || (payload["modelId"] as String).length !in 1..512)) return false
        if (operation == "speech.preference.save" && payload["mode"] !in setOf("browser", "stream")) return false
        return true // Shared trusted-owner schema performs the final strict field validation.
    }

    private fun validFilesPayload(operation: String, payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (operation == "files.version") return keys.isEmpty()
        fun validId(value: Any?) = value is String && value.trim().length in 1..128
        if (operation == "files.get") {
            return keys.toSet() == setOf("kind", "id") &&
                payload["kind"] in setOf("attachment", "document") && validId(payload["id"])
        }
        return keys.all { it in setOf("parentId", "view", "query", "type", "offset") } &&
            ("parentId" !in keys || validId(payload["parentId"])) &&
            ("view" !in keys || payload["view"] == "library") &&
            ("query" !in keys || bounded(payload["query"], 0, 200)) &&
            ("type" !in keys || payload["type"] in setOf("all", "attachment", "document")) &&
            ("offset" !in keys || (payload["offset"] as? Long)?.let { it in 0L..100000L } == true)
    }

    private val entityId = Regex("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

    private fun validProjectAppearance(raw: Any?): Boolean {
        val appearance = raw as? Map<*, *> ?: return false
        return appearance.keys.all { it in setOf("kind", "value", "color", "filled") } &&
            appearance["kind"] in setOf("icon", "emoji") && bounded(appearance["value"], 1, 32) &&
            bounded(appearance["color"], 1, 16) &&
            ("filled" !in appearance || appearance["kind"] == "icon" && appearance["filled"] == true)
    }

    private fun validNavigationPayload(operation: String, payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (operation == "project.sessionPages") {
            if (keys.toSet() != setOf("queries")) return false
            val queries = payload["queries"] as? List<*> ?: return false
            if (queries.size !in 1..32) return false
            var projectCount = 0
            for (value in queries) {
                val query = value as? Map<*, *> ?: return false
                if (query.keys.any { it !in setOf("projectIds", "before") }) return false
                val ids = query["projectIds"] as? List<*> ?: return false
                if (ids.size !in 1..200 || ids.toSet().size != ids.size ||
                    ids.any { it !is String || !entityId.matches(it) }) return false
                projectCount += ids.size
                if (projectCount > 200) return false
                if (query.containsKey("before")) {
                    val cursor = query["before"] as? Map<*, *> ?: return false
                    if (cursor.keys != setOf("id", "updatedAt") ||
                        (cursor["id"] as? String)?.let { entityId.matches(it) } != true ||
                        !bounded(cursor["updatedAt"], 1, 64)) return false
                }
            }
            // The shared schema additionally validates the ISO timestamp before execution.
            return true
        }
        val projectId = payload["projectId"]
        val validProject = projectId is String && entityId.matches(projectId)
        if (operation in setOf("project.get", "project.sessions", "project.materials"))
            return keys.size == 1 && validProject
        val revision = payload["expectedRevision"]
        if (operation == "project.assign")
            return keys.toSet() == setOf("sessionId", "projectId", "expectedRevision") &&
                bounded(payload["sessionId"], 1, MAX_SESSION_ID) && (projectId == null || validProject) &&
                revision is Long && revision in 0L..SESSION_SEQ_MAX
        if (operation == "project.create" || operation == "project.update") {
            if (payload["name"] !is String || (payload["name"] as String).trim().length !in 1..120 ||
                ("appearance" in keys && !validProjectAppearance(payload["appearance"]))) return false
            if (operation == "project.create")
                return keys.all { it in setOf("name", "description", "commandKey", "appearance") } &&
                    ("description" !in keys || bounded(payload["description"], 0, 12000)) &&
                    bounded(payload["commandKey"], 1, 200)
            return keys.all { it in setOf("projectId", "name", "description", "expectedRevision", "lifecycle", "appearance") } &&
                validProject && bounded(payload["description"], 0, 12000) &&
                payload["lifecycle"] in setOf("active", "archived") && revision is Long && revision in 1L..SESSION_SEQ_MAX
        }
        return operation == "session.search" && keys.all { it in setOf("query", "offset", "limit", "category") } &&
            (!payload.containsKey("category") || payload["category"] in setOf("all", "sessions", "projects", "files")) &&
            payload["query"] is String && (payload["query"] as String).trim().length <= 200 &&
            (!payload.containsKey("offset") || payload["offset"] is Long && payload["offset"] as Long in 0L..10000L) &&
            (!payload.containsKey("limit") || payload["limit"] is Long && payload["limit"] as Long in 1L..50L)
    }

    private fun validAssetText(value: Any?, limit: Int): Boolean {
        if (value is String) return value.length <= limit
        if (value !is Map<*, *>) return false
        return value.all { (key, text) -> (key == "zh" || key == "en") && text is String && text.length <= limit }
    }

    private fun validModelProviderSavePayload(payload: Map<*, *>?): Boolean {
        if (payload == null) return false
        val keys = payload.keys.filterIsInstance<String>()
        if (keys.size != payload.size) return false
        if (keys.any { it !in PROVIDER_SAVE_FIELDS }) return false
        fun has(field: String): Boolean {
            val value = payload[field]
            return value != null
        }
        for (field in keys) {
            val value = payload[field] ?: continue // null equals absent
            if (field == "apiKey") {
                if (value !is String || value.length < 8 || value.length > 4096) return false
            } else if (value !is String || value.isEmpty()) {
                return false
            }
        }
        val alias = payload["alias"] as? String
        if (alias != null && alias.trim().length !in 1..256) return false
        val creating = !has("providerId")
        if (creating) {
            if (!has("providerKey") || !has("name") || !has("baseUrl")) return false
            val providerKey = payload["providerKey"] as String
            if (!PROVIDER_KEY_PATTERN.matches(providerKey)) return false
            val baseUrl = payload["baseUrl"] as String
            if (!HTTPS_URL_PATTERN.matches(baseUrl)) return false
        } else if (has("providerKey")) {
            return false
        }
        val status = payload["status"]
        if (status != null && status != "active" && status != "disabled") return false
        return true
    }

    /**
     * model.model.save accepts an isolated status change. Setup requires
     * non-empty providerId and modelId (≤255), optional displayName (≤200)
     * and positive-integer contextLength/maxOutputTokens (≤10,000,000);
     * null equals absent for every optional field.
     */
    private fun validModelModelSavePayload(payload: Map<*, *>?): Boolean {
        if (payload == null) return false
        val keys = payload.keys.filterIsInstance<String>()
        if (keys.size != payload.size) return false
        if (keys.any { it !in MODEL_SAVE_FIELDS }) return false
        if (payload.containsKey("status")) {
            val id = payload["id"]
            return payload.size == 2 && id is String && id.isNotBlank() && id.length <= 255 &&
                (payload["status"] == "enabled" || payload["status"] == "disabled")
        }
        for (field in listOf("providerId", "modelId")) {
            val value = payload[field]
            if (value !is String || value.isEmpty()) return false
        }
        if ((payload["modelId"] as String).length > 255) return false
        for (field in listOf("id", "upstreamModelId")) {
            val value = payload[field] ?: continue
            if (value !is String || value.isBlank() || value.length > 255) return false
        }
        val protocol = payload["protocol"]
        if (protocol != null && protocol !in MODEL_SETUP_PROTOCOLS && protocol != "dashscope.asr.realtime") return false
        val displayName = payload["displayName"]
        if (displayName != null &&
            !validAssetText(displayName, 200)
        ) {
            return false
        }
        for (field in listOf("contextLength", "maxOutputTokens")) {
            val value = payload[field] ?: continue
            if (value !is Long || value < 1 || value > 10_000_000L) return false
        }
        return true
    }

    /**
     * model.catalog (mirror of the shared v1.7 validator): null, or only
     * view/operation keys — each null-equals-absent or one of the desktop
     * route's frozen query values. Defaulting (absent → full/language) is the
     * trusted entry's rule, never mirrored here.
     */
    private fun validModelCatalogPayload(payload: Map<*, *>?): Boolean {
        if (payload == null) return true
        val keys = payload.keys.filterIsInstance<String>()
        if (keys.size != payload.size) return false
        if (keys.any { it != "view" && it != "operation" }) return false
        val view = payload["view"]
        if (view != null &&
            (view !is String || (view != "full" && view != "authoring" && view != "execution"))
        ) {
            return false
        }
        val operation = payload["operation"]
        if (operation != null &&
            (operation !is String ||
                (operation != "language" && operation != "embedding" && operation != "all"))
        ) {
            return false
        }
        return true
    }

    /**
     * model.default.save (mirror of the shared v1.7 validator): EXACTLY one
     * defaultModelId string of 1..256 chars (the shared preferenceUpdateSchema
     * bound). Whether it names an authorized personal or connected model is
     * the trusted entry's verdict, never this guard's.
     */
    private fun validModelDefaultSavePayload(payload: Map<*, *>): Boolean {
        val keys = payload.keys.filterIsInstance<String>()
        if (keys.size != payload.size) return false
        if (keys.size != 1 || keys[0] != "defaultModelId") return false
        val modelId = payload["defaultModelId"]
        return modelId is String && modelId.isNotEmpty() && modelId.length <= 256
    }

    /**
     * owner.bootstrap accepts null, {}, or { userAgent: 0..256 chars } only
     * (the shared validator in @keeco/contracts/mobile-native-bridge treats
     * null and {} identically — no audit metadata — and refuses every other
     * key).
     */
    private fun validBootstrapPayload(payload: Map<*, *>?): Boolean {
        if (payload == null || payload.isEmpty()) return true
        if (payload.size > 1 || !payload.containsKey("userAgent")) return false
        val userAgent = payload["userAgent"] ?: return false
        return userAgent is String && userAgent.length <= MAX_USER_AGENT
    }

    // ---- v1.5 conversation-slice payload mirrors (shared contract parity) ----

    private val SUBMIT_FIELDS = setOf(
        "submissionToken", "sessionId", "projectId", "kind", "budget", "targetRunId",
        "retryRunId", "expectedControlRevision", "discussionPolicyRevision", "discussionReference",
        "plugins", "connectors", "skills", "modelId", "externalAgent", "externalProjectGrantId",
        "agentId", "agentInstallationId", "agentInstallationRevisionId", "agentDebug", "agents",
        "knowledgeBaseIds", "resourceReferences", "documentReferences", "runtimeMode",
        "text", "content", "executionOptions", "reviewedPlan", "attachmentVersionIds"
    )
    private val SUBMIT_KINDS = setOf("advance", "steer", "queue", "context")

    /** String-key view of a parsed map; null when any key is not a string. */
    private fun stringKeys(payload: Map<*, *>): List<String>? {
        val keys = payload.keys.filterIsInstance<String>()
        return if (keys.size == payload.size) keys else null
    }

    private fun bounded(value: Any?, min: Int, max: Int): Boolean =
        value is String && value.length in min..max

    private fun nonNegativeInt(value: Any?): Boolean = value is Long && value >= 0

    private fun inEnum(allowed: Set<String>, value: Any?): Boolean =
        value is String && value in allowed

    /** session.submission.status takes EXACTLY { token: 1..200 chars }. */
    private fun validSubmissionStatusPayload(payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (keys.size != 1 || keys[0] != "token") return false
        return bounded(payload["token"], 1, 200)
    }

    private fun validStarmapCommand(payload: Map<*, *>): Boolean {
        val action = payload["action"]
        if (action == "list") return payload.keys == setOf("action")
        val input = payload["input"] as? Map<*, *> ?: return false
        if (action == "create") {
            if (payload.keys != setOf("action", "input")) return false
        } else {
            if (payload.keys != setOf("action", "id", "input")) return false
            val id = payload["id"] as? String ?: return false
            if (!id.matches(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE))) return false
            if ((input["version"] as? Long ?: 0L) !in 1L..9_007_199_254_740_991L) return false
            if (action == "remove") return input.keys == setOf("version")
            if (action != "update") return false
        }
        val keys = if (action == "create") setOf("name", "memberIds")
            else setOf("name", "memberIds", "version", "previousMemberIds")
        if (input.keys.any { it !in keys } || !bounded((input["name"] as? String)?.trim(), 1, 160)) return false
        fun validMembers(value: Any?) = value is List<*> && value.all { bounded(it, 1, 512) }
        return validMembers(input["memberIds"]) &&
            (!input.containsKey("previousMemberIds") || validMembers(input["previousMemberIds"]))
    }

    private fun validPluginPayload(operation: String, payload: Map<*, *>): Boolean {
        if (operation == "feishu.personal") {
            val keys = payload.keys
            if (payload["action"] == "status") return keys == setOf("action")
            if (payload["action"] == "connect") {
                val basic = payload["access"] in setOf("tasks", "calendar", "both")
                if (keys == setOf("action", "access")) return basic
                val groups = payload["groups"] as? List<*> ?: return false
                val allowed = setOf("docs", "wiki", "drive", "sheets", "base", "meetings", "minutes",
                    "contacts", "im", "mail", "approval", "okr", "attendance")
                return keys == setOf("action", "access", "groups") && (basic || payload["access"] == "extra") &&
                    groups.size in 1..allowed.size && groups.distinct().size == groups.size && groups.all { it in allowed }
            }
            if ((payload["id"] as? String)?.matches(sessionEntityId) != true) return false
            fun text(key: String, max: Int) = ((payload[key] as? String)?.length ?: 0) in 1..max
            return when (payload["action"]) {
                "poll", "disconnect" -> keys == setOf("action", "id")
                "calendars" -> keys == setOf("action", "id") ||
                    (keys == setOf("action", "id", "offset") && (payload["offset"] as? Long ?: -1L) in 0L..999L)
                "tasks" -> keys == setOf("action", "id") ||
                    (keys == setOf("action", "id", "cursor") && text("cursor", 1024))
                "events" -> keys == setOf("action", "id", "calendarId", "from", "to") &&
                    text("calendarId", 1024) && text("from", 64) && text("to", 64)
                else -> false
            }
        }
        if (operation == "plugin.installations.control" && payload["action"] == "install")
            return (payload.keys == setOf("action", "builtin", "digest") ||
                (payload.keys == setOf("action", "builtin", "digest", "reinstallAfter") &&
                    (payload["reinstallAfter"] as? String)?.matches(sessionEntityId) == true)) &&
                (payload["builtin"] as? String)?.matches(Regex("^[a-z][a-z0-9-]{0,63}$")) == true &&
                (payload["digest"] as? String)?.matches(Regex("^sha256:[a-f0-9]{64}$")) == true
        val id = payload["id"] as? String ?: return false
        if (!id.matches(Regex("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"))) return false
        if (operation == "plugin.installations.inspect") return payload.keys == setOf("id")
        if (operation == "plugin.packages.code-approval") return payload.keys == setOf("id", "digest", "approved") &&
            (payload["digest"] as? String)?.matches(Regex("^sha256:[a-f0-9]{64}$")) == true && payload["approved"] is Boolean
        val fields = setOf("id", "action", "expectedControlVersion", "reason")
        when (payload["action"]) {
            "upgrade" -> if (payload.keys.any { it !in fields && it != "targetPackageId" } ||
                (payload["targetPackageId"] as? String)?.matches(sessionEntityId) != true) return false
            "enable" -> if (payload.keys.any { it !in fields && it != "approvedDigest" } ||
                (payload.containsKey("approvedDigest") && (payload["approvedDigest"] as? String)?.matches(Regex("^sha256:[a-f0-9]{64}$")) != true)) return false
            "disable", "revoke" -> if (payload.keys.any { it !in fields }) return false
            else -> return false
        }
        val revision = (payload["expectedControlVersion"] as? Number)?.toDouble() ?: return false
        if (!revision.isFinite() || revision < 1 || revision > 9007199254740991.0 || revision % 1.0 != 0.0) return false
        return !payload.containsKey("reason") || (payload["reason"] is String && (payload["reason"] as String).length <= 500)
    }

    private val sessionEntityId = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

    private fun validSessionActionPayload(operation: String, payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if ((payload["sessionId"] as? String)?.matches(sessionEntityId) != true) return false
        fun sequence(field: String, min: Long = 0L): Boolean {
            val value = payload[field]
            return value is Long && value in min..SESSION_SEQ_MAX
        }
        return when (operation) {
            "session.recover" -> keys.size == 6 && sequence("inputSeq", 1L) &&
                sequence("expectedRevision") && sequence("expectedControlRevision") &&
                sequence("expectedPolicyRevision") && sequence("expectedEventHead")
            "session.feedback.get" -> keys.size == 2 && bounded(payload["itemId"], 1, 2048)
            "session.feedback.save" -> {
                val input = payload["input"] as? Map<*, *> ?: return false
                val reasons = input["reasons"] as? List<*> ?: return false
                keys.size == 3 && bounded(payload["itemId"], 1, 2048) &&
                    input.size == 3 && input["rating"] in setOf("up", "down") &&
                    reasons.size <= 6 && reasons.all { bounded(it, 1, 40) } &&
                    bounded(input["details"], 0, 4000)
            }
            "session.goals.list" -> keys.size == 1
            "session.goals.create" -> keys.all {
                it in setOf("sessionId", "creationToken", "draftId", "objective", "execution", "sourceInput",
                    "nextWake", "quota", "continuationPolicy")
            } && bounded(payload["creationToken"], 16, 200) &&
                bounded((payload["objective"] as? String)?.trim(), 1, 20000)
            "session.goals.control" -> keys.size == 4 && sequence("expectedRevision") &&
                (payload["goalId"] as? String)?.matches(sessionEntityId) == true &&
                payload["status"] in setOf("active", "paused", "complete", "stopped")
            else -> false
        }
    }

    private fun validSessionEditPayload(payload: Map<*, *>): Boolean {
        if (!bounded(payload["sessionId"], 1, MAX_SESSION_ID)) return false
        val revision = payload["expectedRevision"]
        if (revision !is Long || revision !in 0L..SESSION_SEQ_MAX) return false
        return when (payload["action"]) {
            "rename" -> payload.size == 4 && bounded(payload["title"], 1, MAX_TITLE) &&
                (payload["title"] as String).isNotBlank()
            "archive" -> payload.size == 4 && payload["archive"] is Boolean
            "delete" -> payload.size == 3
            else -> false
        }
    }

    private fun validSessionListPayload(payload: Map<*, *>?): Boolean {
        if (payload == null) return true
        val keys = stringKeys(payload) ?: return false
        if (keys.any { it != "cursor" && it != "limit" && it != "runningOnly" && it != "historyOnly" }) return false
        val historyOnly = payload["historyOnly"]
        if (historyOnly != null && historyOnly !is Boolean) return false
        val runningOnly = payload["runningOnly"]
        if (runningOnly != null && runningOnly !is Boolean) return false
        val cursor = payload["cursor"]
        if (cursor != null && !bounded(cursor, 1, 512)) return false
        val limit = payload["limit"]
        if (limit != null && (limit !is Long || limit !in 1..100)) return false
        return true
    }

    // ---- v1.6 account-connection transport guards (finite admission only) ----
    // These mirror ONLY the transport bounds the trusted entries themselves
    // enforce (same numbers); origin admission, code parsing and the
    // connect/revoke ladder stay business decisions of the shared flow core
    // inside the trusted engine — no native second authority.

    /** authorization.start takes EXACTLY { origin: 1..2048 chars }. */
    private fun validConnectionStartPayload(payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (keys.size != 1 || keys[0] != "origin") return false
        return bounded(payload["origin"], 1, 2048)
    }

    /**
     * preview/connect take EXACTLY { authorizationCode: 1..4096,
     * confirmAccountId?: 1..256 } (null equals absent for the optional
     * field).
     */
    private fun validConnectionCodePayload(payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (keys.any { it != "authorizationCode" && it != "confirmAccountId" }) return false
        if (!bounded(payload["authorizationCode"], 1, 4096)) return false
        val confirmAccountId = payload["confirmAccountId"]
        return confirmAccountId == null || bounded(confirmAccountId, 1, 256)
    }

    /** revoke takes EXACTLY { connectionId: 1..128 chars }. */
    private fun validConnectionRevokePayload(payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (keys.size != 1 || keys[0] != "connectionId") return false
        return bounded(payload["connectionId"], 1, 128)
    }

    /**
     * session.control (mirror of the shared v1.5 validator): frozen key set,
     * bounded ids, the control vocabulary, and each control's pairing rules.
     * NULL EQUALS ABSENT for every optional field, except that a move always
     * states its anchor: `beforeInputId` is the queued message it is placed
     * before, or null for the end of the queue.
     */
    private fun validSessionControlPayload(payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        val allowed = setOf(
            "sessionId", "controlToken", "action", "expectedControlRevision",
            "inputId", "targetRunId", "text", "scope", "beforeInputId"
        )
        if (keys.any { it !in allowed }) return false
        if (!bounded(payload["sessionId"], 8, 64)) return false
        if (!bounded(payload["controlToken"], 1, 256)) return false
        val action = payload["action"]
        if (action !is String ||
            action !in setOf(
                "stop", "continue", "cancel_queued", "edit_queued",
                "steer_queued", "send_queued", "reorder_queued"
            )
        ) {
            return false
        }
        val revision = payload["expectedControlRevision"]
        if (revision != null && !nonNegativeInt(revision)) return false
        val inputId = payload["inputId"]
        if (inputId != null && !bounded(inputId, 1, 128)) return false
        val targetRunId = payload["targetRunId"]
        if (targetRunId != null && !bounded(targetRunId, 1, 128)) return false
        val text = payload["text"]
        if (text != null && (text !is String || text.length > 100_000)) return false
        val scope = payload["scope"]
        if (scope != null && !inEnum(setOf("session", "run"), scope)) return false
        if (action == "reorder_queued") {
            val anchor = payload["beforeInputId"]
            if (!payload.containsKey("beforeInputId")) return false
            if (anchor != null && !bounded(anchor, 1, 128)) return false
        }
        if ((action == "cancel_queued" || action == "edit_queued") && inputId == null) return false
        if (action == "edit_queued" && text == null) return false
        if (action == "steer_queued" && (inputId == null || targetRunId == null || revision == null)) return false
        if ((action == "send_queued" || action == "reorder_queued") && (inputId == null || revision == null)) return false
        return true
    }

    /**
     * session.detail / session.items / session.events (mirror of the shared
     * v1.5 validators): a bounded sessionId plus the op's bounded read fields.
     */
    private fun validSessionReadPayload(operation: String, payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (operation == "session.planReview" || operation == "session.contextStatistics") return keys.size == 1 && bounded(payload["sessionId"], 8, 64)
        val allowed = when (operation) {
            "session.detail" -> setOf("sessionId", "afterInputSeq", "limit", "pendingOnly")
            "session.items" -> setOf("sessionId", "after", "before", "limit", "conversation", "roundBoundary", "history")
            else -> setOf("sessionId", "cursor", "previewSeq", "limit", "from")
        }
        if (keys.any { it !in allowed }) return false
        if (!bounded(payload["sessionId"], 8, 64)) return false
        fun optionalInt(field: String, min: Long, max: Long): Boolean {
            val value = payload[field] ?: return true
            return value is Long && value in min..max
        }
        return when (operation) {
            "session.detail" -> optionalInt("afterInputSeq", 0, SESSION_SEQ_MAX) &&
                optionalInt("limit", 1, 1000) &&
                (payload["pendingOnly"] == null || payload["pendingOnly"] is Boolean)
            "session.items" -> optionalInt("after", 0, SESSION_SEQ_MAX) &&
                optionalInt("before", 0, SESSION_SEQ_MAX) &&
                optionalInt("limit", 1, 1000) &&
                listOf("conversation", "roundBoundary", "history").all { payload[it] == null || payload[it] is Boolean }
            else -> optionalInt("previewSeq", 0, SESSION_SEQ_MAX) &&
                optionalInt("limit", 1, 100) &&
                (payload["cursor"] == null || bounded(payload["cursor"], 1, 512)) &&
                (payload["from"] == null || payload["from"] == "head")
        }
    }

    /**
     * session.input.submit — the FINITE TRANSPORT ADMISSION GUARD only. Native
     * is not a second business authority: it freezes the v1.5 wire (the frozen
     * top-level key allowlist, the required transport credential
     * `submissionToken`, and the explicitly-sent `kind` vocabulary), while the
     * payload itself is bounded structurally by the whole-envelope checks
     * (256 KiB UTF-8 + node/depth budgets in TrustedWire) and validated as a
     * business body by the ONE canonical shared zod schema inside the trusted
     * engine — the same contract the desktop route parses. A hand-mirrored
     * nested schema here would drift from that contract; it did once, so it
     * is deliberately absent.
     */
    private fun validSessionSubmitPayload(payload: Map<*, *>): Boolean {
        val keys = stringKeys(payload) ?: return false
        if (keys.any { it !in SUBMIT_FIELDS }) return false
        if (!bounded(payload["submissionToken"], 16, 200)) return false
        val kind = payload["kind"] ?: return false
        return inEnum(SUBMIT_KINDS, kind)
    }

    /** Fixed per-code explanations; engine detail text never crosses. */
    private fun fixedTrustedDetail(code: String?): String = when (code) {
        "trusted_admission_suspended" ->
            "the trusted host is suspended; the account state is not available right now"
        "trusted_call_overflow" ->
            "the trusted host is busy; retry the account request"
        "trusted_cancelled" -> "the trusted account call was cancelled"
        "trusted_entry_failed" -> "the trusted account entry refused the call"
        else -> "the trusted account call failed"
    }

    private fun validEventsPayload(payload: Map<*, *>): Boolean {
        if (payload.size > 1) return false
        val topic = payload["topic"] ?: return false
        return topic is String && topic.length in 1..128
    }

    private fun protocolOf(): Map<String, Long> =
        linkedMapOf("major" to PROTOCOL_MAJOR, "minor" to PROTOCOL_MINOR)

    fun failureResponse(key: String?, code: String, detail: String? = null): String {
        val failure = LinkedHashMap<String, Any?>()
        failure["code"] = code
        if (detail != null && detail.isNotEmpty() && detail.length <= 256) {
            failure["detail"] = detail
        }
        return TrustedWire.write(
            linkedMapOf(
                "kind" to "failure",
                "protocol" to protocolOf(),
                "key" to key,
                "failure" to failure
            )
        )
    }
}

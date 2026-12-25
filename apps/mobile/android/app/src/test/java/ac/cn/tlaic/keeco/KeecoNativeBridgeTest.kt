package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.TrustedHostHolder
import ac.cn.tlaic.keeco.trusted.TrustedWire
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * JVM tests for the named-channel envelope catalog — failure codes mirror
 * the SHARED native-bridge vocabulary (src/native-bridge.ts), and
 * host.describe capabilities are truthful against the real trusted-host
 * readiness (NOT_READY on a bare JVM, so nothing runtime-dependent is
 * claimed true).
 *
 * Since phase 5a (2026-10-23) `handleMessage` answers through an async
 * reply callback (the trusted-account operations settle on the engine's
 * serialized queue); every test here drives the callback synchronously where
 * the operation is synchronous, and the account tests assert the honest
 * refusal ladder a bare JVM produces: catalog + payload validation first,
 * then the not-ready/unheld typed unavailability — never a fabricated
 * account result.
 */
class KeecoNativeBridgeTest {

    private fun envelope(key: String, operation: String, payload: Any? = null): String =
        TrustedWire.write(
            linkedMapOf(
                "kind" to "request",
                "protocol" to linkedMapOf("major" to 1L, "minor" to 1L),
                "key" to key,
                "operation" to operation,
                "payload" to payload
            )
        )

    /** Runs one request and returns its (eventually delivered) envelope. */
    private fun exchange(raw: String): String {
        var answered: String? = null
        KeecoNativeBridge.handleMessage(raw) { response -> answered = response }
        return answered ?: error("the bridge never answered")
    }

    private fun failureCode(raw: String): String {
        val response = TrustedWire.parse(raw) as Map<*, *>
        assertEquals("failure", response["kind"])
        return (response["failure"] as Map<*, *>)["code"] as String
    }

    @Test
    fun updatesAcceptOnlyNativeActionsAndNeverPageProvidedUrls() {
        fun request(payload: Any?) = envelope("nb-0123abcd", "app.update", payload)
        for (input in listOf(null, mapOf("action" to "open"), mapOf("action" to "download", "url" to "https://example.com"))) {
            assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(request(input))))
        }
        for (action in listOf("status", "check", "download", "install")) {
            var answer = ""
            val status = mapOf("platform" to "android", "phase" to "idle")
            KeecoNativeBridge.handleMessage(request(mapOf("action" to action)), update = { received, respond ->
                assertEquals(action, received)
                respond(status)
            }) { answer = it }
            assertEquals(mapOf("data" to status), (TrustedWire.parse(answer) as Map<*, *>)["result"])
        }
    }

    @Test
    fun feishuRefusesRendererProvidedIdentityAndUrls() {
        for (request in listOf(
            mapOf("action" to "status", "ownerId" to "other"),
            mapOf("action" to "connect", "access" to "write"),
            mapOf("action" to "connect", "access" to "calendar", "url" to "https://example.com")
        )) assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(envelope("nb-0123abcd", "feishu.personal", request))))
    }

    @Test
    fun sharedDomainOperationsReachTheTrustedDispatch() {
        for ((operation, payload) in listOf(
            "feishu.personal" to mapOf("action" to "status"),
            "feishu.personal" to mapOf("action" to "connect", "access" to "tasks"),
            "runtime.ui.snapshot" to null,
            "speech.models" to emptyMap<String, Any?>(),
            "memory.scopes" to emptyMap<String, Any?>(),
            "run.approvals" to mapOf("runId" to "019a0245-3b42-7000-8000-000000000001"),
            "attachment.metadata" to mapOf("id" to "019a0245-3b42-7000-8000-000000000001"),
            "result.release" to mapOf("transferId" to "019a0245-3b42-7000-8000-000000000001", "sourceCallId" to "host-1")
        )) {
            assertEquals("mobile_bridge_operation_unavailable", failureCode(exchange(envelope("nb-0123abcd", operation, payload))), operation)
        }
    }

    @Test
    fun sessionCommandsReachTheTrustedOwnerOnlyWithValidParameters() {
        val id = "019a0245-3b42-7000-8000-000000000001"
        val create = mapOf("title" to "会议", "commandKey" to "meeting-retry-command", "projectId" to id)
        val edit = mapOf("sessionId" to id, "expectedRevision" to 4L)
        fun code(operation: String, payload: Map<String, Any>) =
            failureCode(exchange(envelope("nb-0123abcd", operation, payload)))

        val admitted = "mobile_bridge_operation_unavailable"
        assertEquals(admitted, code("session.list", mapOf("historyOnly" to true)))
        assertEquals(admitted, code("session.create", create))
        assertEquals(admitted, code("session.create", create - "projectId"))
        assertEquals(admitted, code("session.edit", edit + mapOf("action" to "rename", "title" to "周报")))
        assertEquals(admitted, code("session.edit", edit + mapOf("action" to "archive", "archive" to false)))
        assertEquals(admitted, code("session.edit", edit + ("action" to "delete")))

        val invalid = "mobile_bridge_malformed_envelope"
        assertEquals(invalid, code("session.create", create - "commandKey"))
        assertEquals(invalid, code("session.create", create + ("ownerId" to id)))
        assertEquals(invalid, code("session.edit", mapOf("sessionId" to id, "action" to "delete")))
        assertEquals(invalid, code("session.edit", edit + mapOf("action" to "delete", "ownerId" to id)))
    }

    @Test
    fun pairingSetupAndReachabilityAreAdmittedToTheTrustedHost() {
        for ((action, input) in listOf(
            "prepare" to emptyMap<String, String>(),
            "discovery-scan" to emptyMap<String, String>(),
            "nearby-verify" to emptyMap<String, String>(),
            "renew-certificate" to emptyMap<String, String>(),
            "remote-services" to emptyMap<String, String>(),
            "remote-join" to emptyMap<String, String>(),
            "remote-configure" to emptyMap<String, String>(),
            "check-connection" to mapOf("pairingId" to "019a0245-3b42-7000-8000-000000000001"),
            "resource-grants" to mapOf("pairingId" to "019a0245-3b42-7000-8000-000000000001")
        )) {
            val request = envelope("nb-0123abcd", "peer.command", mapOf("action" to action, "input" to input))
            assertEquals("mobile_bridge_operation_unavailable", failureCode(exchange(request)), action)
        }
        val invite = envelope("nb-0123abcd", "peer.command", mapOf("action" to "remote-invite", "input" to emptyMap<String, String>()))
        assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(invite)))
    }

    @Test
    fun pluginLifecycleUsesStrictOwnerIssuedReferences() {
        val id = "019a0245-3b42-7000-8000-000000000001"
        val command = mapOf("id" to id, "action" to "disable", "expectedControlVersion" to 3L)
        val reinstall = mapOf("builtin" to "android-share", "digest" to "sha256:${"a".repeat(64)}",
            "action" to "install", "reinstallAfter" to id)
        for ((operation, payload) in listOf(
            "plugin.packages.list" to null,
            "plugin.packages.list" to mapOf("inventory" to "cordis"),
            "plugin.packages.list" to mapOf("inventory" to "runtime-capabilities"),
            "plugin.installations.list" to null,
            "plugin.installations.inspect" to mapOf("id" to id),
            "plugin.installations.control" to command,
            "plugin.installations.control" to (command + mapOf("action" to "upgrade", "targetPackageId" to id)),
            "plugin.installations.control" to (command + mapOf("action" to "enable", "approvedDigest" to reinstall.getValue("digest"))),
            "plugin.installations.control" to reinstall,
            "plugin.packages.code-approval" to mapOf("id" to id, "digest" to "sha256:${"a".repeat(64)}", "approved" to false)
        )) assertEquals("mobile_bridge_operation_unavailable", failureCode(exchange(envelope("nb-0123abcd", operation, payload))))
        for (payload in listOf(
            reinstall + mapOf("reinstallAfter" to "foreign"),
            command + mapOf("ownerId" to id),
            command + mapOf("expectedControlVersion" to 0),
            command + mapOf("expectedControlVersion" to 1.5),
            command + mapOf("action" to "execute"),
            command + mapOf("action" to "upgrade"),
            command + mapOf("action" to "upgrade", "targetPackageId" to "foreign"),
            command + mapOf("action" to "enable", "approvedDigest" to "invalid"),
            command + mapOf("targetPackageId" to id),
            command + mapOf("id" to "foreign"),
            command + mapOf("reason" to null)
        )) assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(envelope("nb-0123abcd", "plugin.installations.control", payload))))
    }

    @Test
    fun fileVersionRequiresAnEmptyPayload() {
        assertEquals("mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "files.version", emptyMap<String, Any>()))))
        assertEquals("mobile_bridge_malformed_envelope",
            failureCode(exchange(envelope("nb-0123abcd", "files.version", mapOf("userId" to "other")))))
    }

    @Test
    fun meetingsAndNotificationsAdmitOnlyScopedQueries() {
        fun code(operation: String, payload: Map<String, Any>) =
            failureCode(exchange(envelope("nb-0123abcd", operation, payload)))
        val admitted = "mobile_bridge_operation_unavailable"
        val invalid = "mobile_bridge_malformed_envelope"
        val id = "019a0245-3b42-7000-8000-000000000001"
        val cursor = mapOf("sessionId" to id, "meetingId" to id, "afterSource" to 0)
        for (operation in listOf("agenda.snapshot", "contact.list", "todo.list", "account.todos"))
            assertEquals("mobile_bridge_unknown_operation", code(operation, emptyMap()))
        assertEquals(admitted, failureCode(exchange(envelope("nb-0123abcd", "notification.list"))))
        assertEquals(admitted, code("notification.list", emptyMap()))
        assertEquals(admitted, code("notification.list", mapOf("limit" to 50)))
        assertEquals(invalid, code("notification.list", mapOf("limit" to 51)))
        assertEquals(invalid, code("notification.list", mapOf("ownerId" to id)))
        assertEquals(admitted, code("notification.read", mapOf("id" to id)))
        assertEquals(invalid, code("notification.read", mapOf("id" to "other")))
        assertEquals(admitted, code("meeting.list", mapOf("after" to id, "projectId" to "none", "from" to "2026-12-14T00:00:00.000Z")))
        assertEquals(invalid, code("meeting.list", mapOf("projectId" to "other")))
        assertEquals(invalid, code("meeting.list", mapOf("ownerId" to id)))
        assertEquals(admitted, code("meeting.get", cursor + ("history" to true)))
        assertEquals(admitted, code("meeting.command", cursor + ("command" to mapOf("type" to "start"))))
        assertEquals(invalid, code("meeting.get", cursor + ("afterSource" to -1)))
        assertEquals(invalid, code("meeting.command", cursor))
    }

    @Test
    fun searchAdmitsOnlyKnownCategoriesAndNoCallerIdentity() {
        fun code(payload: Map<String, String>) =
            failureCode(exchange(envelope("nb-0123abcd", "session.search", payload)))
        val query = mapOf("query" to "周报")
        val admitted = "mobile_bridge_operation_unavailable"
        assertEquals(admitted, code(query))
        for (category in listOf("all", "sessions", "projects", "files"))
            assertEquals(admitted, code(query + ("category" to category)))
        assertEquals("mobile_bridge_malformed_envelope", code(query + ("category" to "unknown")))
        assertEquals("mobile_bridge_malformed_envelope", code(query + ("ownerId" to "other")))
    }

    @Test
    fun projectDetailsUseBoundIdsAndRevisionChecks() {
        val id = "019a0245-3b42-7000-8000-000000000001"
        val ref = mapOf("projectId" to id)
        val update = ref + mapOf("expectedRevision" to 2, "name" to "项目", "description" to "", "lifecycle" to "active",
            "appearance" to mapOf("kind" to "icon", "value" to "book", "color" to "blue"))
        val assign = mapOf("sessionId" to id, "projectId" to null, "expectedRevision" to 1)
        for ((operation, input) in listOf("project.update" to update, "project.assign" to assign, "project.materials" to ref)) {
            assertEquals("mobile_bridge_operation_unavailable", failureCode(exchange(envelope("nb-0123abcd", operation, input))))
            assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(envelope("nb-0123abcd", operation, input + ("ownerId" to id)))))
        }
        assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(envelope("nb-0123abcd", "project.update", update + ("expectedRevision" to 0)))))
    }

    @Test
    fun projectSessionPagesValidateBeforeTrustedDispatch() {
        val id = "019a0245-3b42-7000-8000-000000000001"
        val query = mapOf("projectIds" to listOf(id))
        val valid = mapOf("queries" to listOf(query))
        assertEquals("mobile_bridge_operation_unavailable", failureCode(exchange(envelope("nb-0123abcd", "project.sessionPages", valid))))
        for (invalid in listOf(
            mapOf("queries" to emptyList<Any>()),
            mapOf("queries" to listOf(mapOf("projectIds" to listOf(id, id)))),
            mapOf("queries" to listOf(mapOf("projectIds" to listOf("invalid")))),
            mapOf("queries" to List(33) { query }),
            valid + mapOf("accountId" to id),
            mapOf("queries" to listOf(query + mapOf("before" to mapOf("id" to id))))
        )) {
            assertEquals("mobile_bridge_malformed_envelope", failureCode(exchange(envelope("nb-0123abcd", "project.sessionPages", invalid))))
        }
    }

    @Test
    fun transferredResultsRemainBoundToTheNativeInvocation() {
        val descriptor = mapOf("kind" to "keeco.result-transfer", "sourceCallId" to "host-1", "sourceEntry" to "session.items")
        assertTrue(KeecoNativeBridge.validTransferBinding(descriptor, "host-1", "session.items"))
        assertEquals(false, KeecoNativeBridge.validTransferBinding(descriptor, "host-2", "session.items"))
        assertEquals(false, KeecoNativeBridge.validTransferBinding(descriptor, "host-1", "session.detail"))
    }

    @Test
    fun describeAnswersTruthfulCapabilities() {
        val response = TrustedWire.parse(
            exchange(envelope("nb-0123abcd", "host.describe"))
        ) as Map<*, *>
        assertEquals("result", response["kind"])
        assertEquals("nb-0123abcd", response["key"])
        val result = response["result"] as Map<*, *>
        @Suppress("UNCHECKED_CAST")
        val capabilities = result["capabilities"] as Map<String, Any?>
        // On a bare JVM the trusted host never reached READY: nothing
        // runtime-dependent may be claimed true.
        val ready = TrustedHostHolder.currentReadiness() ==
            TrustedHostHolder.Readiness.READY
        assertEquals(ready, capabilities["verified_mobile_runtime"])
        assertEquals(ready, capabilities["local_sqlite"])
        assertEquals(ready, capabilities["os_secure_storage"])
        // local_execution is FALSE by design: identity-only QuickJS realm.
        assertEquals(false, capabilities["local_execution"])
        assertEquals(false, capabilities["private_files"])
        assertEquals(false, capabilities["offline_pending_queue"])
    }

    @Test
    fun eventsIsHonestlyUnavailable() {
        val response = TrustedWire.parse(
            exchange(envelope("nb-0123abcd", "host.events"))
        ) as Map<*, *>
        assertEquals("failure", response["kind"])
        assertEquals("nb-0123abcd", response["key"])
        val failure = response["failure"] as Map<*, *>
        assertEquals("mobile_bridge_operation_unavailable", failure["code"])
    }

    @Test
    fun eventsPayloadShapeIsEnforced() {
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(exchange(envelope("nb-0123abcd", "host.events", mapOf("topic" to ""))))
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "host.events", mapOf("topic" to "a", "extra" to 1)))
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "host.events", mapOf("topic" to "chat"))))
        )
    }

    @Test
    fun afterCursorGrammarIsShared() {
        val withCursor = TrustedWire.write(
            linkedMapOf(
                "kind" to "request",
                "protocol" to linkedMapOf("major" to 1L, "minor" to 1L),
                "key" to "nb-0123abcd",
                "operation" to "host.events",
                "payload" to null,
                "afterCursor" to "valid-cursor_1"
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(withCursor))
        )
        val badCursor = TrustedWire.write(
            linkedMapOf(
                "kind" to "request",
                "protocol" to linkedMapOf("major" to 1L, "minor" to 1L),
                "key" to "nb-0123abcd",
                "operation" to "host.events",
                "payload" to null,
                "afterCursor" to "bad cursor!"
            )
        )
        assertEquals(
            "mobile_bridge_cursor_invalid",
            failureCode(exchange(badCursor))
        )
    }

    @Test
    fun malformedKeysAreRefusedWithTypedCode() {
        val badKey = TrustedWire.parse(
            exchange(envelope("not-a-key", "host.describe"))
        ) as Map<*, *>
        assertEquals("failure", badKey["kind"])
        assertEquals(null, badKey["key"])
        assertEquals("mobile_bridge_malformed_envelope", (badKey["failure"] as Map<*, *>)["code"])

        val payloadViolation = TrustedWire.parse(
            exchange(envelope("nb-0123abcd", "host.describe", mapOf("x" to 1)))
        ) as Map<*, *>
        assertEquals("mobile_bridge_malformed_envelope", (payloadViolation["failure"] as Map<*, *>)["code"])
    }

    @Test
    fun unknownOperationUsesTheSharedCode() {
        val unknownOp = TrustedWire.parse(
            exchange(envelope("nb-0123abcd", "sql.query"))
        ) as Map<*, *>
        assertEquals("mobile_bridge_unknown_operation", (unknownOp["failure"] as Map<*, *>)["code"])
        assertEquals("nb-0123abcd", unknownOp["key"])
    }

    @Test
    fun protocolMismatchUsesTheSharedCode() {
        val mismatch = TrustedWire.write(
            linkedMapOf(
                "kind" to "request",
                "protocol" to linkedMapOf("major" to 99L, "minor" to 0L),
                "key" to "nb-0123abcd",
                "operation" to "host.describe",
                "payload" to null
            )
        )
        assertEquals(
            "mobile_bridge_protocol_incompatible",
            failureCode(exchange(mismatch))
        )
    }

    @Test
    fun oversizedEnvelopeUsesTheSharedCode() {
        val huge = envelope("nb-0123abcd", "host.describe") + " ".repeat(256 * 1024)
        assertEquals(
            "mobile_bridge_envelope_too_large",
            failureCode(exchange(huge))
        )
    }

    // -- phase 5a: trusted-account operations ------------------------------

    @Test
    fun accountCurrentPayloadMustBeNull() {
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(exchange(envelope("nb-0123abcd", "owner.current", mapOf("x" to 1))))
        )
    }

    @Test
    fun accountBootstrapPayloadAcceptsOnlyBoundedUserAgent() {
        // On a bare JVM the host is NOT_READY: a well-formed payload answers
        // the honest typed unavailability, a malformed one the malformed
        // code — the ladder order is part of the contract.
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(exchange(envelope("nb-0123abcd", "owner.bootstrap", mapOf("other" to 1))))
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "owner.bootstrap", mapOf("userAgent" to "x".repeat(257))))
            )
        )
        val honest = exchange(envelope("nb-0123abcd", "owner.bootstrap", mapOf("userAgent" to "jvm-test")))
        if (TrustedHostHolder.currentReadiness() != TrustedHostHolder.Readiness.READY) {
            assertEquals("mobile_bridge_operation_unavailable", failureCode(honest))
        } else {
            // A READY host (an instrumented run reusing this class) must
            // answer a RESULT envelope carrying the sanitized account view.
            val response = TrustedWire.parse(honest) as Map<*, *>
            assertEquals("result", response["kind"])
            val view = response["result"] as Map<*, *>
            assertTrue((view["accountId"] as? String)?.isNotEmpty() == true)
        }
    }

    @Test
    fun accountOperationsRefuseHonestlyWithoutALiveHost() {
        if (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY) return
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "owner.current")))
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "owner.bootstrap")))
        )
    }

    @Test
    fun modelCatalogPayloadIsTheFiniteV17QueryGuard() {
        // Bridge v1.7 `model.catalog`: null, or only view/operation with the
        // desktop route's frozen query vocabulary. A well-formed query on a
        // bare JVM answers the honest typed unavailability (validation runs
        // BEFORE host dispatch — the ladder order is the contract); anything
        // off-vocabulary or carrying unknown keys is malformed.
        if (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY) return
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "model.catalog")))
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.catalog", mapOf("view" to "execution")))
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.catalog", mapOf("operation" to "all")))
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "model.catalog",
                        mapOf("view" to "full", "operation" to "embedding")
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.catalog", mapOf("view" to "bogus")))
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.catalog", mapOf("operation" to "vision")))
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.catalog", mapOf("tenantId" to "t-1")))
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(exchange(envelope("nb-0123abcd", "model.catalog", listOf("execution"))))
        )
    }

    @Test
    fun modelDefaultOperationsValidateGetNullAndSaveBoundedId() {
        // `model.default.get` takes no payload; `model.default.save` takes
        // EXACTLY one defaultModelId string of 1..256 chars (the shared
        // preferenceUpdateSchema bound) — a personal id, `auto`, and a full
        // connected/ locator are all admissible at the transport; whether the
        // id names an authorized model is the trusted entry's verdict.
        if (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY) return
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "model.default.get")))
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.default.get", mapOf("x" to 1)))
            )
        )
        for (valid in listOf(
            "auto",
            "glm-5.3",
            "connected/0199f0b6-0000-7000-8000-000000000001/dev-1/tenant_alpha1/res-glm-53"
        )) {
            assertEquals(
                "mobile_bridge_operation_unavailable",
                failureCode(
                    exchange(
                        envelope("nb-0123abcd", "model.default.save", mapOf("defaultModelId" to valid))
                    )
                )
            )
        }
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.default.save", mapOf("defaultModelId" to "")))
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "model.default.save",
                        mapOf("defaultModelId" to "x".repeat(257))
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.default.save", mapOf("defaultModelId" to 7)))
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "model.default.save",
                        mapOf("defaultModelId" to "glm-5.3", "extra" to 1)
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(envelope("nb-0123abcd", "model.default.save", emptyMap<String, Any?>()))
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(exchange(envelope("nb-0123abcd", "model.default.save")))
        )
    }

    @Test
    fun submitAdmissionIsTheFiniteTransportGuardOnly() {
        // v1.5 `session.input.submit` native admission is the FINITE guard:
        // frozen top-level key allowlist + required bounded `submissionToken`
        // + the explicitly-sent `kind` vocabulary. A canonically rich body
        // (blocks, executionOptions, nested maps) passes admission — business
        // validation is the ONE shared zod schema inside the trusted engine,
        // never a native mirror that could drift from it.
        if (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY) return
        val canonical = mapOf(
            "submissionToken" to "draft-token-0123456789",
            "kind" to "advance",
            "text" to "hello",
            "content" to listOf(mapOf("type" to "text", "text" to "hello")),
            "executionOptions" to mapOf(
                "taskMode" to "ask",
                "modelParameters" to mapOf("temperature" to 0.2)
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "session.input.submit", canonical)))
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.input.submit",
                        mapOf(
                            "submissionToken" to "draft-token-0123456789",
                            "kind" to "advance",
                            "extra" to 1
                        )
                    )
                )
            )
        )
        // The transport credential is required at admission.
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.input.submit",
                        mapOf("kind" to "advance", "text" to "hi")
                    )
                )
            )
        )
        // The shared composer sends `kind` explicitly; absence is malformed.
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.input.submit",
                        mapOf("submissionToken" to "draft-token-0123456789", "text" to "hi")
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.input.submit",
                        mapOf("submissionToken" to "draft-token-0123456789", "kind" to "defer", "text" to "hi")
                    )
                )
            )
        )
    }

    @Test
    fun replyFeedbackRejectsExtraIdentityAndUnboundedInput() {
        val target = mapOf("sessionId" to "019a0245-3b42-7000-8000-000000000001", "itemId" to "run:reply")
        val input = mapOf("rating" to "up", "reasons" to listOf("解决了我的问题"), "details" to "")
        fun code(operation: String, payload: Map<String, Any>) =
            failureCode(exchange(envelope("nb-0123abcd", operation, payload)))
        assertEquals("mobile_bridge_operation_unavailable", code("session.feedback.get", target))
        assertEquals("mobile_bridge_operation_unavailable", code("session.feedback.save", target + ("input" to input)))
        assertEquals("mobile_bridge_malformed_envelope", code("session.feedback.get", target + ("userId" to "forged")))
        assertEquals("mobile_bridge_malformed_envelope",
            code("session.feedback.save", target + ("input" to input + ("details" to "a".repeat(4001)))))
    }

    @Test
    fun sessionGoalsAndRecoveryRejectForgedAuthorityOrMissingRevision() {
        val sessionId = "019a0245-3b42-7000-8000-000000000001"
        val goalId = "019a0245-3b42-7000-8000-000000000002"
        val path = mapOf("sessionId" to sessionId)
        val create = path + mapOf("objective" to "Review", "creationToken" to "trusted-creation-token")
        val control = path + mapOf("goalId" to goalId, "status" to "paused", "expectedRevision" to 0L)
        val recovery = path + mapOf(
            "inputSeq" to 1L, "expectedRevision" to 0L, "expectedControlRevision" to 0L,
            "expectedPolicyRevision" to 0L, "expectedEventHead" to 1L
        )
        fun code(operation: String, payload: Map<String, Any>?) =
            failureCode(exchange(envelope("nb-0123abcd", operation, payload)))
        val admitted = "mobile_bridge_operation_unavailable"
        assertEquals(admitted, code("session.commands", null))
        assertEquals(admitted, code("session.goals.list", path))
        assertEquals(admitted, code("session.goals.create", create))
        assertEquals(admitted, code("session.goals.control", control))
        assertEquals(admitted, code("session.recover", recovery))
        val invalid = "mobile_bridge_malformed_envelope"
        assertEquals(invalid, code("session.goals.list", path + ("ownerId" to goalId)))
        assertEquals(invalid, code("session.goals.create", create + ("actor" to goalId)))
        assertEquals(invalid, code("session.goals.control", control - "expectedRevision"))
        assertEquals(invalid, code("session.recover", recovery + ("inputSeq" to 0L)))
        assertEquals(invalid, code("session.recover", recovery - "expectedEventHead"))
    }

    @Test
    fun planReviewRequiresOnlyTheSessionId() {
        if (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY) return
        val payload = mapOf("sessionId" to "0199f0b6-0000-7000-8000-0000000000aa")
        fun checkPlan(body: Map<String, String>) =
            failureCode(exchange(envelope("nb-0123abcd", "session.planReview", body)))
        assertEquals("mobile_bridge_operation_unavailable", checkPlan(payload))
        assertEquals("mobile_bridge_malformed_envelope", checkPlan(payload + ("userId" to "foreign")))
    }

    @Test
    fun sessionReadCursorsCarryTheSharedSafeIntegerSentinel() {
        // The shared UI's initial timeline hydration pages items with
        // before: Number.MAX_SAFE_INTEGER (2^53 - 1); the transport guard must
        // admit exactly that safe-integer vocabulary (mirroring the JS
        // contracts SESSION_SEQ_MAX), while a value past it — the wire itself
        // delivers such integrals as Double — is malformed, never admitted.
        if (TrustedHostHolder.currentReadiness() == TrustedHostHolder.Readiness.READY) return
        val sentinel = 9_007_199_254_740_991L
        val timeline = mapOf("sessionId" to "0123456789abcdef", "before" to 40L,
            "conversation" to true, "roundBoundary" to true, "history" to true)
        assertEquals("mobile_bridge_operation_unavailable",
            failureCode(exchange(envelope("nb-0123abcd", "session.items", timeline))))
        for (key in listOf("conversation", "roundBoundary", "history", "userId")) {
            assertEquals("mobile_bridge_malformed_envelope",
                failureCode(exchange(envelope("nb-0123abcd", "session.items", timeline + (key to "1")))))
        }
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.items",
                        mapOf("sessionId" to "0123456789abcdef", "before" to sentinel, "limit" to 40L)
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.detail",
                        mapOf("sessionId" to "0123456789abcdef", "afterInputSeq" to sentinel)
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_operation_unavailable",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.events",
                        mapOf("sessionId" to "0123456789abcdef", "previewSeq" to sentinel)
                    )
                )
            )
        )
        // Past 2^53 - 1 the wire hands the guard a Double: not a Long, refused.
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.items",
                        mapOf("sessionId" to "0123456789abcdef", "before" to 9_007_199_254_740_992.0)
                    )
                )
            )
        )
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.items",
                        mapOf("sessionId" to "0123456789abcdef", "before" to 1.5)
                    )
                )
            )
        )
        // Page sizes keep their real page bounds.
        assertEquals(
            "mobile_bridge_malformed_envelope",
            failureCode(
                exchange(
                    envelope(
                        "nb-0123abcd",
                        "session.items",
                        mapOf("sessionId" to "0123456789abcdef", "limit" to 1001L)
                    )
                )
            )
        )
    }
}

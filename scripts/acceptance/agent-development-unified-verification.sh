#!/usr/bin/env bash
# 2026-10-09 agent development plan §11 — one entry point for the unified
# verification round (run only at the authorized final stage; see
# KEECO-RUNTIME-STATUS.md "Agent 开发环节验证轮" sections).
#
# Usage (repo root):
#   bash scripts/acceptance/agent-development-unified-verification.sh
#   bash scripts/acceptance/agent-development-unified-verification.sh --real-model <configured-shared-model-id>
#
# Mirrors the plan's §11 command list exactly, adds the six T-series test
# files that were written but never executed (they cover the pending scenario
# rows), and tees every step into .local/agent-development-verification/<ts>/
# so evidence survives the terminal.
set -u

real_model=''
if [[ "${1:-}" == '--real-model' ]]; then
  real_model="${2:-}"
  if [[ -z "$real_model" ]]; then
    echo 'usage: --real-model requires an exact configured shared model ID' >&2
    exit 2
  fi
fi

# Node via nvm when the invoking shell lacks it (the run environment does).
if ! command -v node >/dev/null 2>&1; then
  export PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH"
fi
if ! command -v node >/dev/null 2>&1; then
  echo 'preflight: node not found (need Node 24 on PATH or via nvm)' >&2
  exit 2
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
evidence=".local/agent-development-verification/${stamp}"
mkdir -p "$evidence"
summary="$evidence/SUMMARY.md"
step() {
  local name="$1"; shift
  echo "- ${name}: running" >> "$summary"
  if "$@" >"$evidence/${name}.log" 2>&1; then
    echo "- ${name}: PASS" >> "$summary"
    echo "PASS ${name}"
  else
    echo "- ${name}: FAIL (log: ${name}.log)" >> "$summary"
    echo "FAIL ${name}"
    failed=1
  fi
}

echo "# agent-development unified verification ${stamp}" > "$summary"
echo "- node: $(node --version) ($(command -v node))" >> "$summary"
failed=0

# Preflight warning, not a failure: PG-backed tests silently skip without it,
# and a silent skip would read as coverage in the summary. Make it loud.
if [[ ! -f .local/test-database.yaml ]]; then
  {
    echo '- preflight: WARN no .local/test-database.yaml — *.pg.test.ts files will SKIP silently (run npm run infra:up and create it; see CLAUDE.md)'
  } >> "$summary"
  echo 'WARN preflight: .local/test-database.yaml missing — pg tests will skip'
else
  echo '- preflight: .local/test-database.yaml present' >> "$summary"
fi

# 1. Server dist first: root tests import packages from dist (CLAUDE.md).
step 01-tsc-build npx tsc -b apps/api
# 2. §11: client typecheck.
step 02-client-typecheck npm run typecheck -w @keeco/client
# 3. §11 five-file matrix (unchanged from the plan).
step 03-matrix-11 npx vitest run tests/agent-session-debug.test.ts \
  tests/execution-binding \
  tests/execution-binding.test.ts \
  tests/graph-execution-binding.test.ts \
  tests/unified-session-admission.test.ts \
  tests/unified-session-admission.pg.test.ts
# 4. T-series files written this cycle, never yet executed (scenario rows:
# T1 save, T5 sandbox, T6 connectors, T7 a2a, T4 workflow tasks).
step 04-tseries-backend npx vitest run tests/agent-platform.test.ts \
  tests/sandbox-execution.test.ts \
  tests/connector-authorization.test.ts \
  tests/a2a-lifecycle.test.ts \
  tests/workflow-task-target.test.ts \
  tests/workflow-task-subtasks.pg.test.ts
# 5. §11 client files + the agentLifecycle API test edited by the T9 deletion.
step 05-client-tests npm run test -w @keeco/client -- \
  app/session/SessionAgentDebugConversation.test.tsx \
  app/session/useSessionView.test.tsx \
  app/session/SessionTimeline.test.tsx \
  ../../packages/plugins/src/modules/authoring/client/agentWorkflow/components/AgentDebugSession.test.tsx \
  ../../packages/plugins/src/modules/tenant-console/client/pages/tenant/agents/AgentWorkbenchPage.test.tsx \
  shared/api/agentLifecycle.test.ts \
  ../../packages/plugins/src/modules/authoring/client/agentWorkflow/components/ConnectorConfigRow.test.tsx \
  ../../packages/plugins/src/modules/authoring/client/agentWorkflow/components/PluginConfigSection.test.tsx
# 6. §11 API acceptance (fixture model by default; --real-model for the
# real-supplier row: one full success chain + one controlled failure/recovery).
if [[ -n "$real_model" ]]; then
  step 06-agent-session-api node scripts/acceptance/agent-studio-browser.mjs --verify --real-model "$real_model"
else
  step 06-agent-session-api node scripts/acceptance/agent-studio-browser.mjs --verify
fi
# 7. §11 whitespace check.
step 07-git-diff-check git diff --check

echo
echo "evidence: $evidence"
cat "$summary"
exit "$failed"

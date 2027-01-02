#!/usr/bin/env bash
# Mock-only tests for Configs/agents/.agents/skills/provider-cloud/scripts/provider-cloud.sh.
# Never launches any real provider CLI or remote session.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LAUNCHER="$ROOT_DIR/Configs/agents/.agents/skills/provider-cloud/scripts/provider-cloud.sh"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/dotfiles-provider-cloud-test.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

mock_bin="$tmp/bin"
state_dir="$tmp/state"
mkdir -p "$mock_bin" "$state_dir"

fail() {
	echo "FAIL: $1" >&2
	exit 1
}

pass() {
	echo "PASS: $1"
}

expect_rc() {
	local want="$1" label="$2"
	shift 2
	local rc=0
	set +e
	PROVIDER_CLOUD_STATE_DIR="$state_dir" PATH="$mock_bin:$PATH" bash "$LAUNCHER" "$@" >"$tmp/out" 2>"$tmp/err"
	rc=$?
	set -e
	if [ "$rc" -ne "$want" ]; then
		echo "FAIL: $label: expected exit $want, got $rc" >&2
		echo "--- stdout ---" >&2
		cat "$tmp/out" >&2 || true
		echo "--- stderr ---" >&2
		cat "$tmp/err" >&2 || true
		exit 1
	fi
}

# Create mock provider CLIs.
cat >"$mock_bin/agy" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--help" ]; then
	echo "--remote-agent --project --model --effort --prompt-interactive"
	exit 0
fi
if [ "${1:-}" = "usage" ] && [ "${2:-}" = "--help" ]; then
	echo "Usage: agy usage [--json]"
	exit 0
fi
echo "mock-agy invoked: $*" >"${MOCK_TRACE:-/dev/null}"
EOF
chmod +x "$mock_bin/agy"

cat >"$mock_bin/codex" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--help" ]; then
	echo "--cloud --env -m --model --effort"
	exit 0
fi
if [ "${1:-}" = "exec" ] && [ "${2:-}" = "--help" ]; then
	echo "--cloud --env -m --model --effort --json -o --skip-git-repo-check --ignore-user-config"
	exit 0
fi
if [ "${1:-}" = "resume" ] && [ "${2:-}" = "--help" ]; then
	echo "--cloud --env"
	exit 0
fi
{
	echo "pwd=$PWD"
	echo "args=$*"
} >"${MOCK_TRACE:-/dev/null}"
last_msg=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
	if [ "${args[$i]}" = "-o" ] && [ $((i + 1)) -lt ${#args[@]} ]; then
		last_msg="${args[$((i + 1))]}"
	fi
done
if [ "${MOCK_CODEX_FAIL:-0}" = "1" ]; then
	echo "simulated remote timeout" >&2
	exit 124
fi
if [ "${MOCK_CODEX_NO_THREAD:-0}" = "1" ]; then
	echo '{"type":"turn.completed"}'
	exit 0
fi
if [ "${MOCK_CODEX_NO_COMPLETE:-0}" = "1" ]; then
	echo '{"type":"thread.started","thread_id":"thr_abc123"}'
	exit 0
fi
if [ -n "$last_msg" ]; then
	echo "CLOUD_OK: verified test suite passed (12/12)" >"$last_msg"
fi
echo '{"type":"thread.started","thread_id":"thr_abc123"}'
echo '{"type":"item.completed","item":{"text":"CLOUD_OK: verified test suite passed (12/12)"}}'
echo '{"type":"turn.completed","message":"CLOUD_OK"}'
EOF
chmod +x "$mock_bin/codex"

cat >"$mock_bin/claude" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--help" ]; then
	echo "--cloud --model --effort --environment"
	exit 0
fi
echo "mock-claude invoked: $*" >"${MOCK_TRACE:-/dev/null}"
if [ "${MOCK_CLAUDE_NO_SESSION:-0}" = "1" ]; then
	echo "error: failed to create session" >&2
	exit 1
fi
echo "Created cloud session: Mock task"
echo "View: https://claude.ai/code/session_01MOCKTEST123456?from=cli&m=0"
echo "Resume with: claude --teleport session_01MOCKTEST123456"
EOF
chmod +x "$mock_bin/claude"

cat >"$mock_bin/grok" <<'EOF'
#!/usr/bin/env bash
echo "grok agent local only"
EOF
chmod +x "$mock_bin/grok"

cat >"$mock_bin/dot" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "models" ] && [ "${2:-}" = "status" ] && [ "${3:-}" = "--json" ]; then
	cat "${MOCK_DOT_JSON}"
	exit 0
fi
exit 1
EOF
chmod +x "$mock_bin/dot"

# Quota fixtures.
cat >"$tmp/dot-ok.json" <<'EOF'
{
  "providers": {
    "antigravity": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "gemini-5h", "effectiveUsedPercent": 12 },
        { "id": "gemini-weekly", "effectiveUsedPercent": 45 }
      ]
    },
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "primary", "effectiveUsedPercent": 30 }
      ]
    },
    "claudeAgent": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "seven_day", "effectiveUsedPercent": 20 }
      ]
    }
  }
}
EOF

cat >"$tmp/dot-high.json" <<'EOF'
{
  "providers": {
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "primary", "effectiveUsedPercent": 99, "resetsAt": "2027-01-01T14:00:00Z" }
      ]
    }
  }
}
EOF

cat >"$tmp/dot-bad-pct.json" <<'EOF'
{
  "providers": {
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "primary", "effectiveUsedPercent": "high" }
      ]
    }
  }
}
EOF

cat >"$tmp/dot-over-pct.json" <<'EOF'
{
  "providers": {
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "primary", "effectiveUsedPercent": 101 }
      ]
    }
  }
}
EOF

cat >"$tmp/dot-stale.json" <<'EOF'
{
  "providers": {
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": true,
      "windows": [
        { "id": "primary", "effectiveUsedPercent": 10 }
      ]
    }
  }
}
EOF

cat >"$tmp/dot-missing-pct.json" <<'EOF'
{
  "providers": {
    "codex": {
      "enabled": true,
      "status": "ready",
      "stale": false,
      "windows": [
        { "id": "primary" }
      ]
    }
  }
}
EOF

# Build a temporary bare origin + working clone for real git verification tests.
bare_repo="$tmp/origin.git"
work_repo="$tmp/work"
git init --bare -b main "$bare_repo" >/dev/null
git init -b main "$work_repo" >/dev/null
git -C "$work_repo" config user.email "test@example.invalid"
git -C "$work_repo" config user.name "Test"
echo "hello" >"$work_repo/README.md"
git -C "$work_repo" add README.md
git -C "$work_repo" commit -m "init" >/dev/null
git -C "$work_repo" remote add origin "git@github.com:example/repo.git"
git -C "$work_repo" push "$bare_repo" main:refs/heads/main >/dev/null 2>&1
FULL_SHA="$(git -C "$work_repo" rev-parse HEAD)"

cat >"$mock_bin/git" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "ls-remote" ] && [ "\${2:-}" = "--heads" ] && [ "\${3:-}" = "origin" ]; then
	shift 3
	exec "$(command -v git)" ls-remote --heads "$bare_repo" "\$@"
fi
exec "$(command -v git)" "\$@"
EOF
chmod +x "$mock_bin/git"

export MOCK_DOT_JSON="$tmp/dot-ok.json"
export MOCK_TRACE="$tmp/trace"

# 1. doctor reports capabilities cleanly without launching anything.
expect_rc 0 "doctor" doctor
grep -q "timeout: ok" "$tmp/out" || fail "doctor missing timeout status"
grep -q "agy.*mode=interactive.*usage=yes" "$tmp/out" || fail "doctor missing agy interactive + usage=yes"
grep -q "codex.*mode=stream-json.*effort=yes.*resume-cloud=yes" "$tmp/out" || fail "doctor missing codex flags/effort"
grep -q "claude.*mode=pty-detached.*--model,--effort" "$tmp/out" || fail "doctor missing claude pty-detached mode"
grep -q "grok.*hosted=no.*grok-5 only" "$tmp/out" || fail "doctor missing grok policy/fail-closed"
[ ! -e "$tmp/trace" ] || fail "doctor unexpectedly invoked a provider CLI"
pass "doctor probes flags, effort, and timeout safely"

# 2. Per-provider model, effort, and task-class policies.
# Codex: only gpt-6.3-astra with low/medium/high.
expect_rc 1 "codex rejects non-astra model" dry-run \
	--provider codex --repo-free --model gpt-6.1-terra --effort high --prompt "Hi" --hosted-usage-pct 10
expect_rc 1 "codex rejects xhigh effort" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --effort xhigh --prompt "Hi" --hosted-usage-pct 10
expect_rc 0 "codex accepts astra 6.3 low/medium/high" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --effort low --task-class eval --prompt "Hi" --hosted-usage-pct 10
grep -q -- "--effort low" "$tmp/out" || fail "codex dry-run missing --effort low"

# Claude: opus 5.6 and sonnet 5.6; rejects fable.
expect_rc 1 "claude rejects fable" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-fable-5-2 --effort high --allow-interactive --clean-checkout-confirmed \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10
expect_rc 0 "claude accepts sonnet 5.6" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-sonnet-5-6 --effort medium --allow-interactive --clean-checkout-confirmed \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10
expect_rc 0 "claude accepts opus 5.6" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-opus-5-6 --effort xhigh --allow-interactive --clean-checkout-confirmed \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10

# Antigravity: neon xhigh ONLY for performance/security; neon low/medium/high for general; helium low/medium/high for eval/routine.
expect_rc 0 "agy neon xhigh for performance" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-4-neon --effort xhigh --task-class performance --project p1 --allow-interactive \
	--binding-confirmed --prompt "Profile hot loop" --hosted-usage-pct 10
expect_rc 0 "agy neon xhigh for security" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-4-neon --effort xhigh --task-class security --project p1 --allow-interactive \
	--binding-confirmed --prompt "Audit auth boundary" --hosted-usage-pct 10
expect_rc 1 "agy neon xhigh rejected for general" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-4-neon --effort xhigh --task-class general --project p1 --allow-interactive \
	--binding-confirmed --prompt "Routine refactor" --hosted-usage-pct 10
expect_rc 0 "agy neon high allowed for general" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-4-neon --effort high --task-class general --project p1 --allow-interactive \
	--binding-confirmed --prompt "Implement feature" --hosted-usage-pct 10
expect_rc 0 "agy helium low allowed for eval" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-helium --effort low --task-class eval --project p1 --allow-interactive \
	--binding-confirmed --prompt "Run mundane eval" --hosted-usage-pct 10
expect_rc 1 "agy helium xhigh rejected" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-helium --effort xhigh --task-class eval --project p1 --allow-interactive \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10

# Grok: only grok-5 (no fast, no 3p except deepseek for eval and super cheap for setup); still fails closed until CLI launcher lands.
expect_rc 1 "grok rejects grok-4.7" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model grok-4.7 --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "only grok-5" "$tmp/err" || fail "grok-4.7 missing grok-5 policy error"
expect_rc 1 "grok rejects fast model" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model grok-5-fast --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "fast model" "$tmp/err" || fail "grok-5-fast missing fast-model rejection"
expect_rc 1 "grok rejects 3p frontier model" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-opus-5-6 --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "only grok-5" "$tmp/err" || fail "grok 3p model missing rejection"
expect_rc 1 "grok rejects deepseek on general task" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model deepseek-v41-flash-1017 --task-class general --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "mundane eval work" "$tmp/err" || fail "grok deepseek general missing eval-only error"
expect_rc 1 "grok accepts deepseek policy on eval then fails closed on CLI" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model deepseek-v41-flash-1017 --task-class eval --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "grok cloud policy validated" "$tmp/err" || fail "grok deepseek eval should pass policy gate before CLI fail-closed"
expect_rc 1 "grok rejects cheap model on general task" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gpt-5.4-nano --task-class general --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "dumb setups" "$tmp/err" || fail "grok cheap model general missing setup-only error"
expect_rc 1 "grok accepts cheap model policy on setup then fails closed on CLI" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gpt-5.4-nano --task-class setup --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "grok cloud policy validated" "$tmp/err" || fail "grok cheap setup should pass policy gate before CLI fail-closed"
expect_rc 1 "grok accepts grok-5 policy then fails closed on CLI" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model grok-5 --task-class general --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
grep -q "grok cloud policy validated" "$tmp/err" || fail "grok-5 should pass policy gate before CLI fail-closed"

# Leading-dash prompt and banned deepseek-v4-pro rejected.
expect_rc 1 "banned deepseek-v4-pro rejected" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model deepseek-v4-pro --task-class eval --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
expect_rc 1 "dash-prefixed prompt rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "--dangerously-skip" --hosted-usage-pct 10
pass "per-provider model, effort, task-class, and Grok 5 rules enforced"

# 3. Real git verification on repo-bound codex run + --effort + T3 output ingestion.
(
	cd "$work_repo"
	expect_rc 0 "codex repo-bound run verifies git + passes --effort + emits T3 ingestion JSON" run \
		--provider codex --repo example/repo --branch main --base-sha "$FULL_SHA" \
		--model gpt-6.3-astra --effort high --task-class performance --env env-123 --prompt "Run benchmark." \
		--binding-confirmed --hosted-usage-pct 10
)
grep -q "exec --cloud --ignore-user-config --env env-123 -m gpt-6.3-astra --effort high --json -o" "$tmp/trace" || fail "codex repo-bound flags or --effort missing"
grep -q "Required base SHA: $FULL_SHA" "$tmp/trace" || fail "base SHA prefix missing from prompt"
if grep -q "example/repo" "$tmp/trace"; then
	fail "owner/repo slug leaked into outbound prompt"
fi
grep -q "PROVIDER_CLOUD_RESULT_JSON" "$tmp/out" || fail "T3 ingestion envelope missing from stdout"
grep -q "CLOUD_OK: verified test suite passed (12/12)" "$tmp/out" || fail "codex last-message output excerpt missing"
expect_rc 0 "ingest --latest --json returns structured T3 payload" ingest --latest --json
[ "$(jq -r '.status' "$tmp/out")" = "completed" ] || fail "ingested status not completed"
[ "$(jq -r '.session_id' "$tmp/out")" = "thr_abc123" ] || fail "ingested session_id missing"
[ "$(jq -r '.effort' "$tmp/out")" = "high" ] || fail "ingested effort missing"
[ "$(jq -r '.retrieve_cmd' "$tmp/out")" = "codex resume --cloud thr_abc123" ] || fail "ingested retrieve_cmd missing"
rm -f "$tmp/trace"

# Wrong SHA and dirty tree must fail.
(
	cd "$work_repo"
	expect_rc 1 "wrong base sha fails" run \
		--provider codex --repo example/repo --branch main \
		--base-sha "0000000000000000000000000000000000000000" \
		--model gpt-6.3-astra --env env-123 --prompt "Run check." \
		--binding-confirmed --hosted-usage-pct 10
)
echo "dirty" >>"$work_repo/README.md"
(
	cd "$work_repo"
	expect_rc 1 "dirty tree fails" run \
		--provider codex --repo example/repo --branch main --base-sha "$FULL_SHA" \
		--model gpt-6.3-astra --env env-123 --prompt "Run check." \
		--binding-confirmed --hosted-usage-pct 10
)
git -C "$work_repo" checkout -- README.md
pass "repo-bound run verifies git, passes --effort, and ingests T3 output"

# 4. Claude detached PTY capture + per-scope hold concurrency (does NOT block Codex!).
(
	cd "$work_repo"
	expect_rc 0 "claude detached run captures session ID & URL via PTY even without TTY" run \
		--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
		--model claude-sonnet-5-6 --effort high --allow-interactive --clean-checkout-confirmed \
		--binding-confirmed --prompt "Fix tests." --hosted-usage-unknown-trial --included-tier-only
)
expect_rc 0 "ingest latest claude run" ingest --latest --json
[ "$(jq -r '.status' "$tmp/out")" = "detached" ] || fail "claude ingested status not detached"
[ "$(jq -r '.session_id' "$tmp/out")" = "session_01MOCKTEST123456" ] || fail "claude session_id not parsed from PTY log"
[ "$(jq -r '.retrieve_cmd' "$tmp/out")" = "claude --teleport session_01MOCKTEST123456" ] || fail "claude teleport command missing"
grep -q "https://claude.ai/code/session_01MOCKTEST123456" "$tmp/out" || fail "claude view_url missing"

# Same-scope duplicate claude launch MUST be blocked while detached hold is active.
(
	cd "$work_repo"
	expect_rc 1 "same-scope duplicate claude blocked" dry-run \
		--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
		--model claude-sonnet-5-6 --effort high --allow-interactive --clean-checkout-confirmed \
		--binding-confirmed --prompt "Duplicate." --hosted-usage-pct 10
)
# Different provider (codex) MUST NOT be blocked by claude's detached hold!
expect_rc 0 "codex repo-free runs while claude detached hold is active on another scope" run \
	--provider codex --repo-free --model gpt-6.3-astra --effort low --task-class eval \
	--prompt "Reply CLOUD_OK." --hosted-usage-pct 10
grep -q "provider-cloud-empty" "$tmp/trace" || fail "repo-free did not use empty temp dir"
grep -q -- "--effort low" "$tmp/trace" || fail "repo-free missing --effort low"
if grep -q -- "--env" "$tmp/trace"; then
	fail "repo-free should omit --env"
fi
rm -f "$tmp/trace"

# Reconcile claude scope hold and verify claude dry-run succeeds again.
expect_rc 0 "reconcile claude scope hold" reconcile \
	--provider claude --repo example/repo --branch main --status completed --note "teleported and verified"
expect_rc 0 "claude unblocked after scope reconcile" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-sonnet-5-6 --effort high --allow-interactive --clean-checkout-confirmed \
	--binding-confirmed --prompt "Next task." --hosted-usage-pct 10
pass "claude PTY session capture and per-scope concurrency holds work cleanly"

# 5. stream-json missing thread.started or turn.completed sets ambiguous hold.
MOCK_CODEX_NO_THREAD=1 expect_rc 1 "missing thread.started" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Check." --hosted-usage-pct 10
expect_rc 0 "reconcile 1" reconcile --provider codex --repo repo-free --branch none --status failed --note "missing thread id"

MOCK_CODEX_NO_COMPLETE=1 expect_rc 1 "missing turn.completed" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Check." --hosted-usage-pct 10
expect_rc 0 "reconcile 2" reconcile --provider codex --repo repo-free --branch none --status failed --note "missing turn completed"
pass "stream-json requires both thread.started ID and turn.completed"

# 6. Quota gates + 99% live reporting + repeatable unknown-cap trial.
expect_rc 1 "dot-models-json rejected on run" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 10 --dot-models-json "$tmp/dot-ok.json"
expect_rc 1 "missing effectiveUsedPercent rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 10 --dot-models-json "$tmp/dot-missing-pct.json"
grep -q "refusing to assume 0%" "$tmp/err" || fail "missing quota error message missing"
expect_rc 1 "malformed string effectiveUsedPercent rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 10 --dot-models-json "$tmp/dot-bad-pct.json"
expect_rc 1 "out-of-range effectiveUsedPercent (>100) rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 10 --dot-models-json "$tmp/dot-over-pct.json"
expect_rc 1 "malformed hosted-usage-pct rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct abc --dot-models-json "$tmp/dot-ok.json"
expect_rc 1 "out-of-range hosted-usage-pct (>100) rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 101 --dot-models-json "$tmp/dot-ok.json"
expect_rc 1 "dot models stale" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 10 --dot-models-json "$tmp/dot-stale.json"
expect_rc 1 "unknown hosted cap without flags rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--dot-models-json "$tmp/dot-ok.json"
expect_rc 1 "paid overage rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 10 --paid-overage --dot-models-json "$tmp/dot-ok.json"
expect_rc 0 "high 99% on both dot models and hosted allowed" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 99 --dot-models-json "$tmp/dot-high.json"
expect_rc 0 "repeatable unknown-cap included trial allowed" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-unknown-trial --included-tier-only
pass "quota validation, 99% live usage reporting, and repeatable included trial enforced"

# 7. Corrupt legacy hold file blocks launches until reconciled; status & env registry work.
printf '{corrupt json' >"$state_dir/hold.json"
expect_rc 1 "corrupt legacy hold blocks dry-run" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 10
grep -q "corrupt hold file" "$tmp/err" || fail "corrupt hold error missing"
expect_rc 0 "reconcile corrupt legacy hold" reconcile --status cancelled --note "cleared corrupt file"
expect_rc 0 "dry-run succeeds after corrupt hold reconciled" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 10

expect_rc 0 "env set" env set --provider codex --repo example/repo --env env-123 --note "rust+bun"
expect_rc 0 "env get" env get --provider codex --repo example/repo
[ "$(jq -r '.envId' "$tmp/out")" = "env-123" ] || fail "env registry did not store envId"
expect_rc 0 "status --json" status --json
[ "$(jq '.recent_runs | length' "$tmp/out")" -ge 1 ] || fail "status --json missing recent_runs"
pass "corrupt hold, env registry, and status --json verified"

# 8. Privacy gate + claude --environment refusal + per-scope lock contention.
expect_rc 1 "claude --environment rejected" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-opus-5-6 --effort high --environment ccpool_123 \
	--allow-interactive --clean-checkout-confirmed --binding-confirmed --prompt "Hi" --hosted-usage-pct 10
for bad_prompt in \
	"Use token op://vault/item/key" \
	"Read file /home/alice/secret.txt" \
	"Send result to alice@example.com" \
	"Prepared for ifiokjr"; do
	expect_rc 1 "privacy gate: $bad_prompt" dry-run \
		--provider codex --repo-free --model gpt-6.3-astra --prompt "$bad_prompt" --hosted-usage-pct 10
done

# Extract scope key for codex repo-free from dry-run and simulate held lock.
expect_rc 0 "dry-run scope extraction" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 25
rf_scope="$(awk '/^scope: / {print $2}' "$tmp/out")"
mkdir -p "$state_dir/locks/${rf_scope}.lock"
echo '{"provider":"codex","repo":"repo-free","branch":"none","pid":99999,"startedAt":"2027-01-01T00:00:00Z"}' >"$state_dir/locks/${rf_scope}.lock/meta.json"
expect_rc 1 "same-scope lock held blocks run" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 25
rm -f "$state_dir/locks/${rf_scope}.lock/meta.json"
rmdir "$state_dir/locks/${rf_scope}.lock"
pass "privacy gate, claude --environment refusal, and per-scope lock contention enforced"

echo "All provider-cloud tests passed."

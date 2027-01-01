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
	echo "--cloud --env -m --model"
	exit 0
fi
if [ "${1:-}" = "exec" ] && [ "${2:-}" = "--help" ]; then
	echo "--cloud --env -m --model --json --skip-git-repo-check --ignore-user-config"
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
echo '{"type":"thread.started","thread_id":"thr_abc123"}'
echo '{"type":"turn.completed","message":"CLOUD_OK"}'
EOF
chmod +x "$mock_bin/codex"

cat >"$mock_bin/claude" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--help" ]; then
	echo "--cloud --model --effort --environment"
	exit 0
fi
echo "mock-claude invoked" >"${MOCK_TRACE:-/dev/null}"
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

# Wrapper for git ls-remote pointing at the local bare repo while keeping github origin URL.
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
grep -q "codex.*mode=stream-json.*--ignore-user-config.*--skip-git-repo-check.*resume-cloud=yes" "$tmp/out" || fail "doctor missing codex flags"
grep -q "claude.*--model,--effort.*omit --environment" "$tmp/out" || fail "doctor missing claude flags/warning"
grep -q "grok.*hosted=no" "$tmp/out" || fail "doctor missing grok fail-closed"
[ ! -e "$tmp/trace" ] || fail "doctor unexpectedly invoked a provider CLI"
pass "doctor probes flags and timeout safely"

# 2. Model/effort pinning & leading-dash prompt rejection.
expect_rc 1 "banned model rejected" dry-run \
	--provider codex --repo-free --model deepseek-v4-pro --prompt "Hi" --hosted-usage-pct 10
expect_rc 1 "premium model rejected" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-fable-5-2 --effort high --allow-interactive --clean-checkout-confirmed \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10
expect_rc 1 "codex effort xhigh rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --effort xhigh --prompt "Hi" --hosted-usage-pct 10
expect_rc 1 "agy effort high on helium rejected" dry-run \
	--provider agy --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model gemini-helium --effort high --project p1 --allow-interactive \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10
expect_rc 1 "dash-prefixed prompt rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "--dangerously-skip" --hosted-usage-pct 10
pass "model/effort pinning and leading-dash prompt gate enforced"

# 3. Real git verification on repo-bound run (success + dirty/SHA mismatch failures).
(
	cd "$work_repo"
	expect_rc 0 "codex repo-bound run verifies git + streams tee + thread.started/turn.completed" run \
		--provider codex --repo example/repo --branch main --base-sha "$FULL_SHA" \
		--model gpt-6.3-astra --env env-123 --prompt "Run check." \
		--binding-confirmed --hosted-usage-pct 10
)
grep -q "exec --cloud --ignore-user-config --env env-123 -m gpt-6.3-astra --json" "$tmp/trace" || fail "codex repo-bound flags missing"
grep -q "Required base SHA: $FULL_SHA" "$tmp/trace" || fail "base SHA prefix missing from prompt"
if grep -q "example/repo" "$tmp/trace"; then
	fail "owner/repo slug leaked into outbound prompt"
fi
[ "$(jq -r '.status' "$state_dir/hold.json")" = "completed" ] || fail "codex repo-bound hold not completed"
[ "$(jq -r '.threadId' "$state_dir/hold.json")" = "thr_abc123" ] || fail "codex threadId not recorded"
rm -f "$tmp/trace"

# Wrong SHA must fail.
(
	cd "$work_repo"
	expect_rc 1 "wrong base sha fails" run \
		--provider codex --repo example/repo --branch main \
		--base-sha "0000000000000000000000000000000000000000" \
		--model gpt-6.3-astra --env env-123 --prompt "Run check." \
		--binding-confirmed --hosted-usage-pct 10
)

# Dirty working tree must fail.
echo "dirty" >>"$work_repo/README.md"
(
	cd "$work_repo"
	expect_rc 1 "dirty tree fails" run \
		--provider codex --repo example/repo --branch main --base-sha "$FULL_SHA" \
		--model gpt-6.3-astra --env env-123 --prompt "Run check." \
		--binding-confirmed --hosted-usage-pct 10
)
git -C "$work_repo" checkout -- README.md
pass "repo-bound run verifies origin slug, clean tree, HEAD, and ls-remote"

# 4. codex --repo-free uses empty temp dir, --skip-git-repo-check, --ignore-user-config.
expect_rc 0 "codex repo-free mock run" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Reply CLOUD_OK." --hosted-usage-pct 10
grep -q "provider-cloud-empty" "$tmp/trace" || fail "repo-free did not use empty temp dir"
grep -q "exec --cloud --ignore-user-config --skip-git-repo-check -m gpt-6.3-astra --json" "$tmp/trace" || fail "repo-free flags missing"
if grep -q -- "--env" "$tmp/trace"; then
	fail "repo-free should omit --env"
fi
[ "$(jq -r '.status' "$state_dir/hold.json")" = "completed" ] || fail "repo-free hold not completed"
rm -f "$tmp/trace"
pass "codex --repo-free runs cleanly with --skip-git-repo-check and --ignore-user-config"

# 5. stream-json missing thread.started or turn.completed sets ambiguous hold.
MOCK_CODEX_NO_THREAD=1 expect_rc 1 "missing thread.started" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Check." --hosted-usage-pct 10
[ "$(jq -r '.status' "$state_dir/hold.json")" = "ambiguous" ] || fail "missing thread.started did not set ambiguous"
expect_rc 0 "reconcile 1" reconcile --status failed --note "missing thread id"

MOCK_CODEX_NO_COMPLETE=1 expect_rc 1 "missing turn.completed" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Check." --hosted-usage-pct 10
[ "$(jq -r '.status' "$state_dir/hold.json")" = "ambiguous" ] || fail "missing turn.completed did not set ambiguous"
expect_rc 0 "reconcile 2" reconcile --status failed --note "missing turn completed"
pass "stream-json requires both thread.started ID and turn.completed"

# 6. Quota gates: --dot-models-json rejected on run, missing/malformed/out-of-range/stale rejected,
#    99% on both dot models and hosted allowed, repeat included trial allowed, paid overage rejected.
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
expect_rc 1 "malformed hosted-usage-pct (non-numeric) rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct abc --dot-models-json "$tmp/dot-ok.json"
expect_rc 1 "out-of-range hosted-usage-pct (>100) rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct 101 --dot-models-json "$tmp/dot-ok.json"
expect_rc 1 "out-of-range hosted-usage-pct (negative) rejected" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-pct -1 --dot-models-json "$tmp/dot-ok.json"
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
grep -q "hosted compute usage: 99%" "$tmp/out" || fail "99% hosted usage not reported"
grep -q "max_used=99%" "$tmp/out" || fail "99% dot models usage not reported"
grep -q "resets 2027-01-01T14:00:00Z" "$tmp/out" || fail "window reset time not reported"
expect_rc 0 "first unknown-cap included trial succeeds" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-unknown-trial --included-tier-only
expect_rc 0 "repeat unknown-cap included trial same UTC day allowed" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" \
	--hosted-usage-unknown-trial --included-tier-only
if compgen -G "$state_dir/trial-*" >/dev/null; then
	fail "static daily trial marker should not be created"
fi
pass "quota validation, 99% live usage reporting, no --dot-models-json on run, and repeatable included trial enforced"

# 7. Corrupt hold file blocks new launches until reconciled.
printf '{corrupt json' >"$state_dir/hold.json"
expect_rc 1 "corrupt hold blocks dry-run" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 10
grep -q "corrupt hold file" "$tmp/err" || fail "corrupt hold error missing"
expect_rc 0 "reconcile corrupt hold" reconcile --status cancelled --note "cleared corrupt file"
expect_rc 0 "dry-run succeeds after corrupt hold reconciled" dry-run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 10
pass "corrupt hold blocks launches until reconciled"

# 8. claude & agy & grok refusals + privacy gate + lock contention.
expect_rc 1 "grok fails closed" dry-run \
	--provider grok --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model grok-test --prompt "Hi" --binding-confirmed --hosted-usage-pct 10
expect_rc 1 "claude --environment rejected" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-opus-5-6 --effort high --environment ccpool_123 \
	--allow-interactive --clean-checkout-confirmed --binding-confirmed --prompt "Hi" --hosted-usage-pct 10
expect_rc 1 "claude requires clean-checkout-confirmed" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-opus-5-6 --effort high --allow-interactive --binding-confirmed --prompt "Hi" --hosted-usage-pct 10
expect_rc 0 "claude dry-run passes model+effort" dry-run \
	--provider claude --repo example/repo --branch main --base-sha "$FULL_SHA" \
	--model claude-opus-5-6 --effort high --allow-interactive --clean-checkout-confirmed \
	--binding-confirmed --prompt "Hi" --hosted-usage-pct 10
grep -q "claude --cloud --model claude-opus-5-6 --effort high" "$tmp/out" || fail "claude dry-run missing --model/--effort"

for bad_prompt in \
	"Use token op://vault/item/key" \
	"Read file /home/alice/secret.txt" \
	"Send result to alice@example.com" \
	"Prepared for ifiokjr"; do
	expect_rc 1 "privacy gate: $bad_prompt" dry-run \
		--provider codex --repo-free --model gpt-6.3-astra --prompt "$bad_prompt" --hosted-usage-pct 10
done

mkdir "$state_dir/launch.lock"
echo '{"provider":"codex","repo":"repo-free","pid":99999,"startedAt":"2027-01-01T00:00:00Z"}' >"$state_dir/launch.lock/meta.json"
expect_rc 1 "lock held blocks run" run \
	--provider codex --repo-free --model gpt-6.3-astra --prompt "Hi" --hosted-usage-pct 25
rm -f "$state_dir/launch.lock/meta.json"
rmdir "$state_dir/launch.lock"
pass "grok, claude, privacy gate, and lock contention enforced"

echo "All provider-cloud tests passed."

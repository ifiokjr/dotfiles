#!/usr/bin/env bash
# Portable launcher for provider-hosted cloud compute sessions.
# Supports doctor, dry-run, bounded foreground run (codex exec --cloud),
# explicit interactive PTY launches (agy/claude/codex), and hold reconciliation.
set -euo pipefail

readonly STOP_THRESHOLD_PCT=80
readonly RUN_TIMEOUT="30m"
readonly LS_REMOTE_TIMEOUT="30s"
readonly STATE_DIR="${PROVIDER_CLOUD_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/provider-cloud}"
readonly LOCK_DIR="$STATE_DIR/launch.lock"
readonly HOLD_FILE="$STATE_DIR/hold.json"
readonly LOG_DIR="$STATE_DIR/logs"

die() {
	echo "provider-cloud: error: $*" >&2
	exit 1
}

info() {
	echo "provider-cloud: $*"
}

require_cmd() {
	command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

find_timeout_cmd() {
	if command -v timeout >/dev/null 2>&1; then
		echo "timeout"
	elif command -v gtimeout >/dev/null 2>&1; then
		echo "gtimeout"
	else
		die "required timeout command not found (install coreutils)"
	fi
}

help_has() {
	printf '%s\n' "$1" | grep -qF -- "$2"
}

now_utc() {
	date -u +"%Y-%m-%dT%H:%M:%SZ"
}

today_utc() {
	date -u +"%Y-%m-%d"
}

lowercase() {
	printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

sha256_prefix() {
	local input="$1"
	if command -v sha256sum >/dev/null 2>&1; then
		printf '%s' "$input" | sha256sum | cut -c1-12
	elif command -v shasum >/dev/null 2>&1; then
		printf '%s' "$input" | shasum -a 256 | cut -c1-12
	else
		echo "unavailable"
	fi
}

# Atomic mkdir lock works identically on macOS and Linux.
acquire_lock() {
	mkdir -p "$STATE_DIR"
	if ! mkdir "$LOCK_DIR" 2>/dev/null; then
		local holder=""
		if [ -f "$LOCK_DIR/meta.json" ] && command -v jq >/dev/null 2>&1; then
			holder="$(jq -r '(.provider // "?") + " (" + (.repo // "?") + ", started " + (.startedAt // "?") + ")"' "$LOCK_DIR/meta.json" 2>/dev/null || true)"
		fi
		die "another provider-cloud launch holds the lock ($LOCK_DIR)${holder:+: $holder}"
	fi
	printf '{"provider":"%s","repo":"%s","pid":%d,"startedAt":"%s"}\n' \
		"$PROVIDER" "$REPO" "$$" "$(now_utc)" >"$LOCK_DIR/meta.json"
}

# shellcheck disable=SC2329
release_lock() {
	rm -f "$LOCK_DIR/meta.json"
	rmdir "$LOCK_DIR" 2>/dev/null || true
}

write_hold() {
	local status="$1" note="$2" exit_code="${3:-0}" thread_id="${4:-}"
	mkdir -p "$STATE_DIR"
	jq -n \
		--arg status "$status" \
		--arg provider "$PROVIDER" \
		--arg repo "$REPO" \
		--arg branch "$BRANCH" \
		--arg baseSha "$BASE_SHA" \
		--arg model "$MODEL" \
		--arg effort "$EFFORT" \
		--arg mode "$SESSION_MODE" \
		--arg threadId "$thread_id" \
		--arg updatedAt "$(now_utc)" \
		--arg note "$note" \
		--argjson exitCode "$exit_code" \
		'{
			status: $status,
			provider: $provider,
			repo: $repo,
			branch: $branch,
			baseSha: $baseSha,
			model: $model,
			effort: $effort,
			mode: $mode,
			threadId: $threadId,
			updatedAt: $updatedAt,
			exitCode: $exitCode,
			note: $note
		}' >"$HOLD_FILE"
}

# Always fail closed on missing/corrupt/unreconciled hold state.
check_no_ambiguous_hold() {
	if [ ! -f "$HOLD_FILE" ]; then
		return 0
	fi
	if ! jq -e . "$HOLD_FILE" >/dev/null 2>&1; then
		die "corrupt hold file ($HOLD_FILE) blocks new launches — reconcile with 'reconcile --status completed|cancelled|failed --note ...' first"
	fi
	local status detail
	status="$(jq -r '.status // "missing"' "$HOLD_FILE")"
	case "$status" in
		completed | cancelled | failed) return 0 ;;
		*)
			detail="$(jq -r '(.provider // "?") + " on " + (.repo // "?") + " (" + (.updatedAt // "?") + "): " + (.note // "no note")' "$HOLD_FILE" 2>/dev/null || echo "unreadable hold")"
			die "active $status hold blocks new launches ($HOLD_FILE): $detail — reconcile with 'reconcile --status completed|cancelled|failed --note ...' first"
			;;
	esac
}

# Enforce pinned model/effort allowlists matching global rules (no Fast or premium/banned models).
check_model_and_effort() {
	local p="$1" m="$2" e="$3"
	case "$m" in
		*deepseek-v4-pro* | glm-* | gpt-6-astra | gpt-6.2-astra | gpt-5.6-cyber | gpt-5.5-pro | claude-fable-5-1 | claude-fable-5-2)
			die "model '$m' is banned or premium-priced under global rules"
			;;
	esac
	case "$p" in
		agy)
			case "$m" in
				gemini-helium)
					[ "$e" = "medium" ] || die "agy model '$m' requires --effort medium (got '$e')"
					;;
				gemini-4-neon)
					case "$e" in
						medium | xhigh) ;;
						*) die "agy model '$m' allows --effort medium|xhigh (got '$e')" ;;
					esac
					;;
				*) die "model '$m' is not allowed for provider 'agy' (allowed: gemini-helium, gemini-4-neon)" ;;
			esac
			;;
		codex)
			case "$m" in
				gpt-6.3-astra | gpt-6.1-terra | gpt-6.2-sol) ;;
				*) die "model '$m' is not allowed for provider 'codex' (allowed: gpt-6.3-astra, gpt-6.1-terra, gpt-6.2-sol)" ;;
			esac
			case "$e" in
				low | medium | high) ;;
				*) die "codex effort '$e' exceeds ceiling (allowed: low|medium|high)" ;;
			esac
			;;
		claude)
			case "$m" in
				claude-opus-5-6 | claude-sonnet-5-6) ;;
				*) die "model '$m' is not allowed for provider 'claude' (allowed: claude-opus-5-6, claude-sonnet-5-6)" ;;
			esac
			case "$e" in
				low | medium | high | xhigh) ;;
				*) die "claude effort '$e' exceeds ceiling (allowed: low|medium|high|xhigh)" ;;
			esac
			;;
	esac
}

check_prompt_privacy() {
	local prompt="$1"
	local hit=""
	if printf '%s' "$prompt" | grep -Eq '(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|op://[^[:space:]]+|BEGIN [A-Z ]*PRIVATE KEY|Bearer[[:space:]]+[A-Za-z0-9._-]{16,})'; then
		hit="credential/token pattern"
	elif printf '%s' "$prompt" | grep -Eiq '(api[_-]?key|password|secret|access[_-]?token)[[:space:]]*[:=][[:space:]]*[^[:space:]]{6,}'; then
		hit="inline secret assignment"
	elif printf '%s' "$prompt" | grep -Eq '(/Users/[^[:space:]]+|/home/[^[:space:]]+|~/[^[:space:]]+|C:\\Users\\[^[:space:]]+)'; then
		hit="private local filesystem path"
	elif printf '%s' "$prompt" | grep -Eq '([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})'; then
		hit="email address"
	elif printf '%s' "$prompt" | grep -Eq '\bifiokjr\b'; then
		hit="personal handle"
	fi
	if [ -n "$hit" ]; then
		die "prompt rejected by privacy gate: detected $hit"
	fi
}

check_repo_binding_args() {
	if ! printf '%s' "$REPO" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'; then
		die "invalid --repo '$REPO': expected owner/name (no URLs or local paths)"
	fi
	[ "$BINDING_CONFIRMED" -eq 1 ] || die "explicit repo/provider binding required: pass --binding-confirmed after confirming an authorized existing provider integration"
	[ -n "$BRANCH" ] || die "--branch is required"
	printf '%s' "$BRANCH" | grep -Eq '^[A-Za-z0-9._/-]+$' || die "invalid --branch '$BRANCH'"
	[ -n "$BASE_SHA" ] || die "--base-sha is required"
	printf '%s' "$BASE_SHA" | grep -Eq '^[0-9a-fA-F]{40}$' || die "invalid --base-sha '$BASE_SHA': expected full 40-hex commit SHA"
}

parse_github_slug() {
	local url="$1" slug=""
	case "$url" in
		git@github.com:*) slug="${url#git@github.com:}" ;;
		https://github.com/*) slug="${url#https://github.com/}" ;;
		ssh://git@github.com/*) slug="${url#ssh://git@github.com/}" ;;
		*) return 1 ;;
	esac
	slug="${slug%.git}"
	printf '%s' "$slug"
}

# Verify local checkout matches declared repo/branch/base SHA and published origin ref.
verify_git_checkout_for_run() {
	local timeout_cmd="$1"
	require_cmd git
	git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "repo-bound run must be executed inside a git checkout"
	[ -z "$(git status --porcelain)" ] || die "working tree is not clean; refusing to launch cloud run with unpublished changes"

	local origin_url="" origin_slug=""
	origin_url="$(git remote get-url origin 2>/dev/null || true)"
	[ -n "$origin_url" ] || die "git remote 'origin' is missing"
	origin_slug="$(parse_github_slug "$origin_url" || true)"
	[ -n "$origin_slug" ] || die "origin URL '$origin_url' is not a recognized GitHub remote"
	if [ "$(lowercase "$origin_slug")" != "$(lowercase "$REPO")" ]; then
		die "origin slug '$origin_slug' does not match --repo '$REPO'"
	fi

	local head_sha="" want_sha=""
	head_sha="$(lowercase "$(git rev-parse HEAD)")"
	want_sha="$(lowercase "$BASE_SHA")"
	if [ "$head_sha" != "$want_sha" ]; then
		die "local HEAD '$head_sha' does not match --base-sha '$want_sha'"
	fi

	local ls_out="" remote_sha=""
	if ! ls_out="$("$timeout_cmd" "$LS_REMOTE_TIMEOUT" git ls-remote --heads origin "refs/heads/$BRANCH" 2>/dev/null)"; then
		die "git ls-remote failed or timed out for refs/heads/$BRANCH"
	fi
	remote_sha="$(printf '%s\n' "$ls_out" | awk 'NR==1 { print tolower($1) }')"
	[ -n "$remote_sha" ] || die "branch 'refs/heads/$BRANCH' is not published on origin"
	if [ "$remote_sha" != "$want_sha" ]; then
		die "published refs/heads/$BRANCH ($remote_sha) does not match --base-sha ($want_sha)"
	fi
	info "git checkout verified: branch=$BRANCH head=$head_sha matches origin"
}

check_dot_models_quota() {
	local provider_key="$1" model="$2"
	local raw_json=""
	if [ -n "$DOT_MODELS_JSON" ]; then
		[ "$SUBCMD" = "dry-run" ] || die "--dot-models-json is only allowed for dry-run; run must query live dot models"
		[ -f "$DOT_MODELS_JSON" ] || die "--dot-models-json file not found: $DOT_MODELS_JSON"
		raw_json="$(cat "$DOT_MODELS_JSON")"
	else
		require_cmd dot
		if ! raw_json="$(dot models status --json 2>/dev/null)"; then
			die "dot models status --json failed; refusing to launch without fresh quota data"
		fi
	fi

	printf '%s' "$raw_json" | jq -e . >/dev/null 2>&1 || die "dot models output is not valid JSON"

	local enabled status stale
	enabled="$(printf '%s' "$raw_json" | jq -r --arg p "$provider_key" 'if .providers[$p].enabled == true then "true" else "false" end')"
	status="$(printf '%s' "$raw_json" | jq -r --arg p "$provider_key" '.providers[$p].status // "missing"')"
	stale="$(printf '%s' "$raw_json" | jq -r --arg p "$provider_key" 'if .providers[$p].stale == false then "false" else "true" end')"

	[ "$enabled" = "true" ] || die "provider '$provider_key' is not enabled in dot models"
	[ "$status" = "ready" ] || die "provider '$provider_key' status is '$status' (expected 'ready')"
	[ "$stale" = "false" ] || die "provider '$provider_key' quota data is stale; refresh before launching"

	local jq_filter=""
	# shellcheck disable=SC2016
	if [ "$provider_key" = "antigravity" ]; then
		case "$model" in
			gemini-*) jq_filter='[.providers[$p].windows[]? | select((.id // "") | startswith("gemini-"))]' ;;
			*) jq_filter='[.providers[$p].windows[]?]' ;;
		esac
	else
		jq_filter='[.providers[$p].windows[]?]'
	fi

	# Never treat missing/non-numeric effectiveUsedPercent as 0.
	local max_used=""
	max_used="$(printf '%s' "$raw_json" | jq -r --arg p "$provider_key" "
		$jq_filter
		| if length == 0 then \"missing\"
		  elif any(.effectiveUsedPercent | type != \"number\") then \"invalid\"
		  else (map(.effectiveUsedPercent) | max | floor | tostring)
		  end")"

	case "$max_used" in
		missing) die "no quota windows reported for provider '$provider_key'; refusing to launch without quota data" ;;
		invalid) die "non-numeric or missing effectiveUsedPercent for provider '$provider_key'; refusing to assume 0%" ;;
	esac
	if [ "$max_used" -ge "$STOP_THRESHOLD_PCT" ]; then
		die "provider '$provider_key' quota used ${max_used}% >= ${STOP_THRESHOLD_PCT}% stop threshold"
	fi
	info "dot models quota ok: provider=$provider_key max_used=${max_used}% (<${STOP_THRESHOLD_PCT}%)"
}

check_hosted_cap_gate() {
	[ "$PAID_OVERAGE" -eq 0 ] || die "paid overage is forbidden; only included hosted compute is allowed"
	if [ -n "$HOSTED_USAGE_PCT" ]; then
		printf '%s' "$HOSTED_USAGE_PCT" | grep -Eq '^[0-9]+$' || die "invalid --hosted-usage-pct '$HOSTED_USAGE_PCT': expected integer 0-100"
		[ "$HOSTED_USAGE_PCT" -le 100 ] || die "invalid --hosted-usage-pct '$HOSTED_USAGE_PCT': must be 0-100"
		if [ "$HOSTED_USAGE_PCT" -ge "$STOP_THRESHOLD_PCT" ]; then
			die "hosted compute cap used ${HOSTED_USAGE_PCT}% >= ${STOP_THRESHOLD_PCT}% stop threshold"
		fi
		info "hosted compute cap ok: ${HOSTED_USAGE_PCT}% (<${STOP_THRESHOLD_PCT}%)"
	else
		if [ "$HOSTED_USAGE_UNKNOWN_TRIAL" -ne 1 ] || [ "$INCLUDED_TIER_ONLY" -ne 1 ]; then
			die "hosted compute cap is unknown; pass --hosted-usage-pct <0-79> OR both --hosted-usage-unknown-trial and --included-tier-only (max 1 trial/provider/UTC day)"
		fi
		local trial_marker=""
		trial_marker="$STATE_DIR/trial-${PROVIDER}-$(today_utc)"
		if [ -f "$trial_marker" ]; then
			die "unknown hosted-cap trial already used for provider '$PROVIDER' on $(today_utc) (UTC)"
		fi
		info "hosted compute cap unknown: conservative included-tier opt-in trial allowed (1/day for $PROVIDER)"
	fi
}

probe_provider_summary() {
	local p="$1" bin="$1" help_out=""
	if ! command -v "$bin" >/dev/null 2>&1; then
		printf '  %-7s installed=no  hosted=unavailable  mode=none\n' "$p"
		return 0
	fi
	help_out="$("$bin" --help 2>&1 || true)"
	case "$p" in
		agy)
			if help_has "$help_out" "--remote-agent" && help_has "$help_out" "--project" && help_has "$help_out" "--prompt-interactive"; then
				local usage_note="usage=absent"
				if agy usage --help >/dev/null 2>&1; then
					usage_note="usage=yes"
				fi
				printf '  %-7s installed=yes hosted=yes          mode=interactive   flags=--remote-agent,--project,--model,--effort,--prompt-interactive %s (--print unsupported remotely)\n' "$p" "$usage_note"
			else
				printf '  %-7s installed=yes hosted=missing-flags mode=none\n' "$p"
			fi
			;;
		codex)
			local exec_help="" resume_help=""
			exec_help="$(codex exec --help 2>&1 || true)"
			resume_help="$(codex resume --help 2>&1 || true)"
			if help_has "$exec_help" "--cloud" && help_has "$exec_help" "--json" && help_has "$exec_help" "--skip-git-repo-check" && help_has "$exec_help" "--ignore-user-config"; then
				local resume_note="resume-cloud=no"
				if help_has "$resume_help" "--cloud"; then
					resume_note="resume-cloud=yes"
				fi
				printf '  %-7s installed=yes hosted=yes          mode=stream-json   flags=exec --cloud,--ignore-user-config,--skip-git-repo-check,--json %s\n' "$p" "$resume_note"
			else
				printf '  %-7s installed=yes hosted=missing-flags mode=none\n' "$p"
			fi
			;;
		claude)
			if help_has "$help_out" "--cloud" && help_has "$help_out" "--model" && help_has "$help_out" "--effort"; then
				printf '  %-7s installed=yes hosted=yes          mode=interactive   flags=--cloud,--model,--effort (PTY & clean checkout; omit --environment: self-hosted ccpool_...)\n' "$p"
			else
				printf '  %-7s installed=yes hosted=missing-flags mode=none\n' "$p"
			fi
			;;
		grok)
			printf '  %-7s installed=yes hosted=no           mode=none          reason=no hosted cloud support (fail closed)\n' "$p"
			;;
	esac
}

cmd_doctor() {
	echo "provider-cloud doctor"
	echo "state_dir: $STATE_DIR"
	command -v jq >/dev/null 2>&1 && echo "jq: ok" || echo "jq: missing (required)"
	if command -v timeout >/dev/null 2>&1 || command -v gtimeout >/dev/null 2>&1; then
		echo "timeout: ok"
	else
		echo "timeout: missing (required for run)"
	fi
	if command -v dot >/dev/null 2>&1; then
		if dot models status --json >/dev/null 2>&1; then
			echo "dot models: ok"
		else
			echo "dot models: present but status --json failed"
		fi
	else
		echo "dot models: missing"
	fi
	echo "providers:"
	probe_provider_summary agy
	probe_provider_summary codex
	probe_provider_summary claude
	probe_provider_summary grok
	[ -d "$LOCK_DIR" ] && echo "lock: active ($LOCK_DIR)" || echo "lock: free"
	if [ -f "$HOLD_FILE" ]; then
		if command -v jq >/dev/null 2>&1 && jq -e . "$HOLD_FILE" >/dev/null 2>&1; then
			echo "hold: $(jq -r '(.status // "missing") + " (" + (.provider // "?") + " " + (.repo // "?") + " " + (.updatedAt // "?") + ")"' "$HOLD_FILE")"
		else
			echo "hold: corrupt ($HOLD_FILE) — blocks launches until reconciled"
		fi
	else
		echo "hold: none"
	fi
}

cmd_reconcile() {
	require_cmd jq
	local status="" note=""
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--status)
				status="${2:-}"
				shift 2
				;;
			--note)
				note="${2:-}"
				shift 2
				;;
			*) die "unknown reconcile flag: $1" ;;
		esac
	done
	case "$status" in
		completed | cancelled | failed) ;;
		*) die "reconcile --status must be one of: completed, cancelled, failed" ;;
	esac
	[ -n "$note" ] || die "reconcile --note is required"
	mkdir -p "$STATE_DIR"
	local tmp_file="$HOLD_FILE.tmp.$$"
	if [ -f "$HOLD_FILE" ] && jq -e . "$HOLD_FILE" >/dev/null 2>&1; then
		jq --arg s "$status" --arg n "$note" --arg t "$(now_utc)" \
			'.status = $s | .reconciledAt = $t | .reconcileNote = $n' \
			"$HOLD_FILE" >"$tmp_file"
	else
		jq -n --arg s "$status" --arg n "$note" --arg t "$(now_utc)" \
			'{status: $s, reconciledAt: $t, reconcileNote: $n, note: "reconciled from missing or corrupt hold"}' \
			>"$tmp_file"
	fi
	mv "$tmp_file" "$HOLD_FILE"
	info "hold reconciled as '$status'"
}

usage() {
	cat <<'EOF'
Usage:
  provider-cloud.sh doctor
  provider-cloud.sh reconcile --status <completed|cancelled|failed> --note <text>
  provider-cloud.sh <dry-run|run> [options]

Options:
  --provider <agy|codex|claude|grok>  Target provider (required)
  --repo <owner/name>                 Bound GitHub repository slug (required unless --repo-free codex)
  --repo-free                         Codex-only: run from empty temp dir with --skip-git-repo-check
  --branch <name>                     Published git branch name (required unless --repo-free)
  --base-sha <40-hex>                 Full base commit SHA matching HEAD and origin (required unless --repo-free)
  --model <model>                     Allowed model ID per global rules (required)
  --effort <level>                    Reasoning effort within provider ceiling
  --project <id>                      Remote project ID (required for agy)
  --env <id>                          Saved cloud environment ID (required for repo-bound codex)
  --environment <id>                  FORBIDDEN (Claude self-hosted ccpool_...)
  --prompt <text>                     Prompt text, must not start with '-' (or use --prompt-file)
  --prompt-file <path>                File containing prompt text
  --binding-confirmed                 Confirm authorized existing repo/provider binding
  --clean-checkout-confirmed          Confirm clean published checkout (required for claude)
  --hosted-usage-pct <0-100>          Known separate hosted compute usage percent
  --hosted-usage-unknown-trial        Opt in to 1/provider/UTC-day trial if cap unknown
  --included-tier-only                Confirm session uses included tier only (no overage)
  --paid-overage                      FORBIDDEN (always rejected)
  --allow-interactive                 Explicitly allow interactive PTY launch (agy/claude/codex)
  --dot-models-json <path>            dry-run only: JSON snapshot instead of live dot models
  -h, --help                          Show this help
EOF
}

SUBCMD="${1:-}"
[ -n "$SUBCMD" ] || {
	usage >&2
	exit 1
}
shift || true

case "$SUBCMD" in
	-h | --help)
		usage
		exit 0
		;;
	doctor)
		cmd_doctor
		exit 0
		;;
	reconcile)
		cmd_reconcile "$@"
		exit 0
		;;
	dry-run | run) ;;
	*) die "unknown subcommand '$SUBCMD' (expected doctor, dry-run, run, reconcile)" ;;
esac

PROVIDER=""
REPO=""
REPO_FREE=0
BRANCH=""
BASE_SHA=""
MODEL=""
EFFORT=""
PROJECT_ID=""
ENV_ID=""
PROMPT=""
PROMPT_FILE=""
BINDING_CONFIRMED=0
CLEAN_CHECKOUT_CONFIRMED=0
HOSTED_USAGE_PCT=""
HOSTED_USAGE_UNKNOWN_TRIAL=0
INCLUDED_TIER_ONLY=0
PAID_OVERAGE=0
ALLOW_INTERACTIVE=0
DOT_MODELS_JSON=""
SESSION_MODE=""

while [ "$#" -gt 0 ]; do
	case "$1" in
		--provider)
			PROVIDER="${2:-}"
			shift 2
			;;
		--repo)
			REPO="${2:-}"
			shift 2
			;;
		--repo-free)
			REPO_FREE=1
			shift
			;;
		--branch)
			BRANCH="${2:-}"
			shift 2
			;;
		--base-sha)
			BASE_SHA="${2:-}"
			shift 2
			;;
		--model)
			MODEL="${2:-}"
			shift 2
			;;
		--effort)
			EFFORT="${2:-}"
			shift 2
			;;
		--project)
			PROJECT_ID="${2:-}"
			shift 2
			;;
		--env)
			ENV_ID="${2:-}"
			shift 2
			;;
		--environment)
			die "--environment targets Claude self-hosted environments (ccpool_...) and is forbidden for hosted cloud launches"
			;;
		--prompt)
			PROMPT="${2:-}"
			shift 2
			;;
		--prompt-file)
			PROMPT_FILE="${2:-}"
			shift 2
			;;
		--binding-confirmed)
			BINDING_CONFIRMED=1
			shift
			;;
		--clean-checkout-confirmed)
			CLEAN_CHECKOUT_CONFIRMED=1
			shift
			;;
		--hosted-usage-pct)
			HOSTED_USAGE_PCT="${2:-}"
			shift 2
			;;
		--hosted-usage-unknown-trial)
			HOSTED_USAGE_UNKNOWN_TRIAL=1
			shift
			;;
		--included-tier-only)
			INCLUDED_TIER_ONLY=1
			shift
			;;
		--paid-overage)
			PAID_OVERAGE=1
			shift
			;;
		--allow-interactive)
			ALLOW_INTERACTIVE=1
			shift
			;;
		--dot-models-json)
			DOT_MODELS_JSON="${2:-}"
			shift 2
			;;
		-h | --help)
			usage
			exit 0
			;;
		*) die "unknown option: $1" ;;
	esac
done

require_cmd jq

[ -n "$PROVIDER" ] || die "--provider is required"
[ -n "$MODEL" ] || die "--model is required"
if [ -n "$DOT_MODELS_JSON" ] && [ "$SUBCMD" = "run" ]; then
	die "--dot-models-json is only allowed for dry-run; run must query live dot models"
fi

# Default effort per provider when omitted.
if [ -z "$EFFORT" ]; then
	case "$PROVIDER" in
		agy) EFFORT="medium" ;;
		codex) EFFORT="high" ;;
		claude) EFFORT="high" ;;
	esac
fi

if [ -n "$PROMPT_FILE" ] && [ -n "$PROMPT" ]; then
	die "pass either --prompt or --prompt-file, not both"
elif [ -n "$PROMPT_FILE" ]; then
	[ -f "$PROMPT_FILE" ] || die "--prompt-file not found: $PROMPT_FILE"
	PROMPT="$(cat "$PROMPT_FILE")"
fi
[ -n "$PROMPT" ] || die "non-empty --prompt or --prompt-file is required"
case "$PROMPT" in
	-*) die "prompt must not begin with '-' (prevents flag injection)" ;;
esac

DOT_PROVIDER_KEY=""
CMD_ARGS=()
case "$PROVIDER" in
	agy)
		DOT_PROVIDER_KEY="antigravity"
		SESSION_MODE="interactive"
		[ "$REPO_FREE" -eq 0 ] || die "--repo-free is only supported for codex exec --cloud"
		[ -n "$PROJECT_ID" ] || die "agy requires --project <id>"
		[ "$ALLOW_INTERACTIVE" -eq 1 ] || die "agy --remote-agent does not support --print yet; pass --allow-interactive for --prompt-interactive in a PTY"
		CMD_ARGS=(agy --remote-agent --project "$PROJECT_ID" --model "$MODEL" --effort "$EFFORT" --prompt-interactive "<redacted>")
		;;
	codex)
		DOT_PROVIDER_KEY="codex"
		if [ "$REPO_FREE" -eq 1 ]; then
			REPO="repo-free"
			BRANCH="none"
			BASE_SHA="0000000000000000000000000000000000000000"
		else
			[ -n "$ENV_ID" ] || die "codex requires --env <id> (or pass --repo-free for repo-free tasks from an empty temp dir)"
		fi
		if [ "$ALLOW_INTERACTIVE" -eq 1 ]; then
			SESSION_MODE="interactive"
			if [ -n "$ENV_ID" ]; then
				CMD_ARGS=(codex --cloud --env "$ENV_ID" -m "$MODEL" "<redacted>")
			else
				CMD_ARGS=(codex --cloud -m "$MODEL" "<redacted>")
			fi
		else
			SESSION_MODE="stream-json"
			if [ "$REPO_FREE" -eq 1 ]; then
				CMD_ARGS=(codex exec --cloud --ignore-user-config --skip-git-repo-check -m "$MODEL" --json "<redacted>")
			else
				CMD_ARGS=(codex exec --cloud --ignore-user-config --env "$ENV_ID" -m "$MODEL" --json "<redacted>")
			fi
		fi
		;;
	claude)
		DOT_PROVIDER_KEY="claudeAgent"
		SESSION_MODE="interactive"
		[ "$REPO_FREE" -eq 0 ] || die "--repo-free is only supported for codex exec --cloud"
		[ "$ALLOW_INTERACTIVE" -eq 1 ] || die "claude --cloud requires an interactive PTY (no --print/piping); pass --allow-interactive (omit --environment: self-hosted ccpool_...)"
		[ "$CLEAN_CHECKOUT_CONFIRMED" -eq 1 ] || die "claude --cloud may silently upload the entire repo; pass --clean-checkout-confirmed for an approved clean published checkout"
		CMD_ARGS=(claude --cloud --model "$MODEL" --effort "$EFFORT" "<redacted>")
		;;
	grok)
		die "grok has no hosted cloud compute support; fail closed"
		;;
	*) die "unsupported provider '$PROVIDER' (expected agy, codex, claude, or grok)" ;;
esac

check_model_and_effort "$PROVIDER" "$MODEL" "$EFFORT"

if [ "$REPO_FREE" -eq 0 ]; then
	check_repo_binding_args
	OUTBOUND_PROMPT="Repository branch: ${BRANCH}. Required base SHA: ${BASE_SHA}. Before making changes, verify HEAD equals ${BASE_SHA} on branch ${BRANCH} and stop if it does not match.

${PROMPT}"
else
	OUTBOUND_PROMPT="$PROMPT"
fi

check_prompt_privacy "$PROMPT"
check_prompt_privacy "$OUTBOUND_PROMPT"

PROMPT_BYTES="$(printf '%s' "$OUTBOUND_PROMPT" | wc -c | tr -d ' ')"
PROMPT_HASH="$(sha256_prefix "$OUTBOUND_PROMPT")"

if [ "$SUBCMD" = "dry-run" ]; then
	check_no_ambiguous_hold
	check_hosted_cap_gate
	check_dot_models_quota "$DOT_PROVIDER_KEY" "$MODEL"
	echo "DRY-RUN provider-cloud"
	echo "provider: $PROVIDER"
	echo "dot_provider: $DOT_PROVIDER_KEY"
	echo "mode: $SESSION_MODE"
	echo "repo: $REPO"
	echo "repo_free: $REPO_FREE"
	echo "branch: $BRANCH"
	echo "base_sha: $BASE_SHA"
	echo "model: $MODEL"
	echo "effort: $EFFORT"
	echo "prompt_bytes: $PROMPT_BYTES"
	echo "prompt_sha256_12: $PROMPT_HASH"
	printf 'command:'
	for arg in "${CMD_ARGS[@]}"; do
		printf ' %q' "$arg"
	done
	if [ "$PROVIDER" = "codex" ] && [ "$SESSION_MODE" = "stream-json" ]; then
		printf ' </dev/null'
	fi
	printf '\n'
	exit 0
fi

# For run, interactive providers require a real TTY so an agent never hangs.
if [ "$SESSION_MODE" = "interactive" ] && { [ ! -t 0 ] || [ ! -t 1 ]; }; then
	die "interactive mode ($PROVIDER) requires an attached TTY; refusing non-TTY run"
fi

TIMEOUT_CMD="$(find_timeout_cmd)"
require_cmd "$PROVIDER"

# Acquire single-flight lock FIRST; check hold, git checkout, quota, and daily trial under the lock.
acquire_lock
trap 'release_lock' EXIT

check_no_ambiguous_hold
if [ "$REPO_FREE" -eq 0 ]; then
	verify_git_checkout_for_run "$TIMEOUT_CMD"
fi
check_hosted_cap_gate
check_dot_models_quota "$DOT_PROVIDER_KEY" "$MODEL"

# Record daily trial marker under lock before launch when running unknown-cap trial.
if [ -z "$HOSTED_USAGE_PCT" ] && [ "$HOSTED_USAGE_UNKNOWN_TRIAL" -eq 1 ] && [ "$INCLUDED_TIER_ONLY" -eq 1 ]; then
	touch "$STATE_DIR/trial-${PROVIDER}-$(today_utc)"
fi

umask 077
mkdir -p "$LOG_DIR"
RUN_LOG="$LOG_DIR/$(date -u +%Y%m%dT%H%M%SZ)-${PROVIDER}.log"
: >"$RUN_LOG"
write_hold "launching" "starting $SESSION_MODE session (log: $RUN_LOG)" 0
info "launch provider=$PROVIDER mode=$SESSION_MODE repo=$REPO branch=$BRANCH log=$RUN_LOG timeout=$RUN_TIMEOUT"

set +e
case "$PROVIDER" in
	agy)
		"$TIMEOUT_CMD" "$RUN_TIMEOUT" agy --remote-agent --project "$PROJECT_ID" --model "$MODEL" --effort "$EFFORT" --prompt-interactive "$OUTBOUND_PROMPT"
		rc=$?
		;;
	codex)
		if [ "$SESSION_MODE" = "interactive" ]; then
			if [ -n "$ENV_ID" ]; then
				"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex --cloud --env "$ENV_ID" -m "$MODEL" "$OUTBOUND_PROMPT"
			else
				"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex --cloud -m "$MODEL" "$OUTBOUND_PROMPT"
			fi
			rc=$?
		elif [ "$REPO_FREE" -eq 1 ]; then
			empty_dir="$(mktemp -d "${TMPDIR:-/tmp}/provider-cloud-empty.XXXXXX")"
			(
				cd "$empty_dir"
				"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex exec --cloud --ignore-user-config --skip-git-repo-check -m "$MODEL" --json "$OUTBOUND_PROMPT" </dev/null
			) 2>&1 | tee "$RUN_LOG"
			rc="${PIPESTATUS[0]}"
			rmdir "$empty_dir" 2>/dev/null || true
		else
			"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex exec --cloud --ignore-user-config --env "$ENV_ID" -m "$MODEL" --json "$OUTBOUND_PROMPT" </dev/null 2>&1 | tee "$RUN_LOG"
			rc="${PIPESTATUS[0]}"
		fi
		;;
	claude)
		"$TIMEOUT_CMD" "$RUN_TIMEOUT" claude --cloud --model "$MODEL" --effort "$EFFORT" "$OUTBOUND_PROMPT"
		rc=$?
		;;
esac
set -e

if [ "$PROVIDER" = "codex" ] && [ "$SESSION_MODE" = "stream-json" ]; then
	thread_id="$(jq -R -r 'fromjson? | select(.type == "thread.started") | (.thread_id // .id // empty)' "$RUN_LOG" 2>/dev/null | head -n 1 || true)"
	has_completed="$(jq -R -r 'fromjson? | select(.type == "turn.completed") | "yes"' "$RUN_LOG" 2>/dev/null | head -n 1 || true)"
	if [ "$rc" -eq 0 ] && [ -n "$thread_id" ] && [ "$has_completed" = "yes" ]; then
		write_hold "completed" "codex exec --cloud stream-json completed (log: $RUN_LOG)" 0 "$thread_id"
		info "status=completed provider=codex thread_id=$thread_id repo=$REPO log=$RUN_LOG"
		exit 0
	fi
	write_hold "ambiguous" "codex exec --cloud incomplete (rc=$rc thread_id=${thread_id:-none} completed=${has_completed:-no}); reconnect with 'codex resume --cloud ${thread_id:-<SESSION_ID>}' (log: $RUN_LOG)" "$rc" "$thread_id"
	die "codex exec --cloud did not produce thread.started ID + turn.completed (rc=$rc); hold set to ambiguous until reconciled"
fi

if [ "$rc" -eq 0 ]; then
	write_hold "ambiguous" "interactive session exited 0; verify remote completion before reconciling (log: $RUN_LOG)" 0
	info "status=interactive-exited (ambiguous until verified) provider=$PROVIDER repo=$REPO log=$RUN_LOG"
	exit 0
fi

write_hold "ambiguous" "interactive session exited $rc; reconcile before retrying (log: $RUN_LOG)" "$rc"
die "$PROVIDER interactive session exited $rc; hold set to ambiguous until reconciled"

#!/usr/bin/env bash
# Portable launcher for provider-hosted cloud compute sessions.
# Supports doctor, status, env registry, dry-run, run (codex exec --cloud,
# claude --cloud PTY capture, agy --remote-agent interactive, grok policy gate),
# ingest (structured T3 output envelope), and per-scope hold reconciliation.
set -euo pipefail

readonly RUN_TIMEOUT="30m"
readonly LS_REMOTE_TIMEOUT="30s"
readonly STATE_DIR="${PROVIDER_CLOUD_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/provider-cloud}"
readonly LOCKS_DIR="$STATE_DIR/locks"
readonly HOLDS_DIR="$STATE_DIR/holds"
readonly RUNS_DIR="$STATE_DIR/runs"
readonly LOG_DIR="$STATE_DIR/logs"
readonly LEGACY_HOLD_FILE="$STATE_DIR/hold.json"
readonly ENV_REGISTRY_FILE="$STATE_DIR/environments.json"

ACTIVE_LOCK_DIR=""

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

scope_key() {
	local p="$1" r="$2" b="$3"
	local raw="${p}__${r}__${b}"
	local clean
	clean="$(printf '%s' "$raw" | tr '/: ' '___' | tr -cd 'A-Za-z0-9_.-')"
	local hash
	hash="$(sha256_prefix "$raw")"
	printf '%s-%s' "${clean:0:64}" "${hash:0:8}"
}

strip_ansi() {
	# Remove CSI/OSC ANSI escape sequences and carriage returns for reliable parsing.
	sed -E $'s/\x1B\\[[0-9;?]*[ -/]*[@-~]//g; s/\x1B\\][^\x07]*\x07//g; s/\r//g' | tr -cd '[:print:]\n\t'
}

# Atomic mkdir lock per (provider, repo, branch) scope so independent providers/repos run concurrently.
acquire_lock() {
	local scope="$1"
	mkdir -p "$LOCKS_DIR"
	local lock_dir="$LOCKS_DIR/${scope}.lock"
	if ! mkdir "$lock_dir" 2>/dev/null; then
		local holder=""
		if [ -f "$lock_dir/meta.json" ] && command -v jq >/dev/null 2>&1; then
			holder="$(jq -r '(.provider // "?") + " (" + (.repo // "?") + "@" + (.branch // "?") + ", started " + (.startedAt // "?") + ")"' "$lock_dir/meta.json" 2>/dev/null || true)"
		fi
		die "another provider-cloud launch holds the scope lock ($lock_dir)${holder:+: $holder}"
	fi
	ACTIVE_LOCK_DIR="$lock_dir"
	printf '{"scope":"%s","provider":"%s","repo":"%s","branch":"%s","pid":%d,"startedAt":"%s"}\n' \
		"$scope" "$PROVIDER" "$REPO" "$BRANCH" "$$" "$(now_utc)" >"$lock_dir/meta.json"
}

# shellcheck disable=SC2329
release_lock() {
	if [ -n "$ACTIVE_LOCK_DIR" ]; then
		rm -f "$ACTIVE_LOCK_DIR/meta.json"
		rmdir "$ACTIVE_LOCK_DIR" 2>/dev/null || true
		ACTIVE_LOCK_DIR=""
	fi
}

write_hold() {
	local scope="$1" status="$2" note="$3" exit_code="${4:-0}" session_id="${5:-}" view_url="${6:-}" retrieve_cmd="${7:-}" run_id="${8:-}"
	mkdir -p "$HOLDS_DIR"
	local hold_file="$HOLDS_DIR/${scope}.json"
	local tmp_file="$hold_file.tmp.$$"
	jq -n \
		--arg scope "$scope" \
		--arg runId "$run_id" \
		--arg status "$status" \
		--arg provider "$PROVIDER" \
		--arg repo "$REPO" \
		--arg branch "$BRANCH" \
		--arg baseSha "$BASE_SHA" \
		--arg model "$MODEL" \
		--arg effort "$EFFORT" \
		--arg taskClass "$TASK_CLASS" \
		--arg mode "$SESSION_MODE" \
		--arg sessionId "$session_id" \
		--arg threadId "$session_id" \
		--arg viewUrl "$view_url" \
		--arg retrieveCmd "$retrieve_cmd" \
		--arg updatedAt "$(now_utc)" \
		--arg note "$note" \
		--argjson exitCode "$exit_code" \
		'{
			scope: $scope,
			runId: $runId,
			status: $status,
			provider: $provider,
			repo: $repo,
			branch: $branch,
			baseSha: $baseSha,
			model: $model,
			effort: $effort,
			taskClass: $taskClass,
			mode: $mode,
			sessionId: $sessionId,
			threadId: $threadId,
			viewUrl: $viewUrl,
			retrieveCmd: $retrieveCmd,
			updatedAt: $updatedAt,
			exitCode: $exitCode,
			note: $note
		}' >"$tmp_file"
	mv "$tmp_file" "$hold_file"
}

write_run_record() {
	local run_id="$1" scope="$2" status="$3" exit_code="$4" session_id="$5" view_url="$6" retrieve_cmd="$7" log_path="$8" output_excerpt="$9"
	mkdir -p "$RUNS_DIR"
	local result_file="$RUNS_DIR/${run_id}.json"
	local tmp_file="$result_file.tmp.$$"
	jq -n \
		--arg run_id "$run_id" \
		--arg scope "$scope" \
		--arg provider "$PROVIDER" \
		--arg model "$MODEL" \
		--arg effort "$EFFORT" \
		--arg task_class "$TASK_CLASS" \
		--arg mode "$SESSION_MODE" \
		--arg repo "$REPO" \
		--arg branch "$BRANCH" \
		--arg base_sha "$BASE_SHA" \
		--arg status "$status" \
		--arg session_id "$session_id" \
		--arg view_url "$view_url" \
		--arg retrieve_cmd "$retrieve_cmd" \
		--arg log_path "$log_path" \
		--arg result_path "$result_file" \
		--arg output_excerpt "$output_excerpt" \
		--arg updated_at "$(now_utc)" \
		--argjson exit_code "$exit_code" \
		'{
			run_id: $run_id,
			scope: $scope,
			provider: $provider,
			model: $model,
			effort: $effort,
			task_class: $task_class,
			mode: $mode,
			repo: $repo,
			branch: $branch,
			base_sha: $base_sha,
			status: $status,
			exit_code: $exit_code,
			session_id: $session_id,
			view_url: $view_url,
			retrieve_cmd: $retrieve_cmd,
			log_path: $log_path,
			result_path: $result_path,
			output_excerpt: $output_excerpt,
			updated_at: $updated_at
		}' >"$tmp_file"
	mv "$tmp_file" "$result_file"
	printf '%s' "$result_file"
}

emit_result_envelope() {
	local result_file="$1"
	echo "--- PROVIDER_CLOUD_RESULT_JSON ---"
	cat "$result_file"
	echo "--- END_PROVIDER_CLOUD_RESULT_JSON ---"
}

# Fail closed on corrupt legacy hold.json or active hold for the same (provider, repo, branch) scope.
check_no_ambiguous_hold() {
	local scope="$1"
	if [ -f "$LEGACY_HOLD_FILE" ]; then
		if ! jq -e . "$LEGACY_HOLD_FILE" >/dev/null 2>&1; then
			die "corrupt hold file ($LEGACY_HOLD_FILE) blocks new launches — reconcile with 'reconcile --status completed|cancelled|failed --note ...' first"
		fi
		local legacy_status legacy_p legacy_r legacy_b
		legacy_status="$(jq -r '.status // "missing"' "$LEGACY_HOLD_FILE")"
		legacy_p="$(jq -r '.provider // ""' "$LEGACY_HOLD_FILE")"
		legacy_r="$(jq -r '.repo // ""' "$LEGACY_HOLD_FILE")"
		legacy_b="$(jq -r '.branch // ""' "$LEGACY_HOLD_FILE")"
		case "$legacy_status" in
			completed | cancelled | failed) ;;
			*)
				if [ "$legacy_p" = "$PROVIDER" ] && [ "$legacy_r" = "$REPO" ] && [ "$legacy_b" = "$BRANCH" ]; then
					die "active legacy $legacy_status hold blocks same-scope launch ($LEGACY_HOLD_FILE) — reconcile first"
				fi
				;;
		esac
	fi

	local hold_file="$HOLDS_DIR/${scope}.json"
	if [ ! -f "$hold_file" ]; then
		return 0
	fi
	if ! jq -e . "$hold_file" >/dev/null 2>&1; then
		die "corrupt hold file ($hold_file) blocks launches for scope $scope — reconcile with 'reconcile --scope $scope --status completed|cancelled|failed --note ...' first"
	fi
	local status detail
	status="$(jq -r '.status // "missing"' "$hold_file")"
	case "$status" in
		completed | cancelled | failed) return 0 ;;
		*)
			detail="$(jq -r '(.provider // "?") + " on " + (.repo // "?") + "@" + (.branch // "?") + " (" + (.updatedAt // "?") + "): " + (.note // "no note")' "$hold_file" 2>/dev/null || echo "unreadable hold")"
			die "active $status hold blocks launches for scope $scope ($hold_file): $detail — reconcile with 'reconcile --scope $scope --status completed|cancelled|failed --note ...' first"
			;;
	esac
}

# Enforce per-provider cloud model, reasoning effort, and task-class rules.
check_model_and_effort() {
	local p="$1" m="$2" e="$3" tc="$4"
	local m_lower
	m_lower="$(lowercase "$m")"

	case "$tc" in
		general | performance | security | eval | setup) ;;
		*) die "invalid --task-class '$tc' (allowed: general, performance, security, eval, setup)" ;;
	esac

	# Global hard bans and fast-model prohibition.
	case "$m_lower" in
		*deepseek-v4-pro* | glm-* | gpt-6-astra | gpt-6.2-astra | gpt-5.6-cyber | gpt-5.5-pro | claude-fable-5-1 | claude-fable-5-2)
			die "model '$m' is banned or premium-priced under global rules"
			;;
		*-fast | *-fast-* | *fast-mode* | *fastmode*)
			die "fast model '$m' is forbidden under cloud policy"
			;;
	esac

	case "$p" in
		agy)
			case "$m" in
				gemini-4-neon)
					case "$e" in
						low | medium | high) ;;
						xhigh)
							case "$tc" in
								performance | security) ;;
								*) die "agy model 'gemini-4-neon' at --effort xhigh is reserved for performance and security audit work (--task-class performance|security); use low|medium|high for '$tc' tasks" ;;
							esac
							;;
						*) die "agy model '$m' allows --effort low|medium|high|xhigh (got '$e')" ;;
					esac
					;;
				gemini-helium)
					case "$e" in
						low | medium | high) ;;
						*) die "agy model '$m' allows --effort low|medium|high (got '$e'); use gemini-4-neon for xhigh performance/security work" ;;
					esac
					;;
				*) die "model '$m' is not allowed for provider 'agy' (allowed: gemini-4-neon, gemini-helium)" ;;
			esac
			;;
		codex)
			case "$m" in
				gpt-6.3-astra) ;;
				*) die "chatgpt/codex cloud requires model 'gpt-6.3-astra' (got '$m')" ;;
			esac
			case "$e" in
				low | medium | high) ;;
				*) die "codex effort '$e' exceeds ceiling (allowed: low|medium|high)" ;;
			esac
			;;
		claude)
			case "$m" in
				claude-opus-5-6 | claude-sonnet-5-6) ;;
				*) die "claude cloud prefers 'claude-opus-5-6' or 'claude-sonnet-5-6' depending on the task (got '$m')" ;;
			esac
			case "$e" in
				low | medium | high | xhigh) ;;
				*) die "claude effort '$e' exceeds ceiling (allowed: low|medium|high|xhigh)" ;;
			esac
			;;
		grok)
			case "$m_lower" in
				grok-5 | grok-5-* | grok-5.* | grok5 | grok5-*)
					# Only Grok 5 (non-fast) is allowed for general Grok cloud builds.
					;;
				deepseek-v4.1-flash | deepseek-v4.1-flash-* | deepseek-v41-flash | deepseek-v41-flash-*)
					[ "$tc" = "eval" ] || die "3rd-party DeepSeek model '$m' on grok cloud is only allowed for mundane eval work (--task-class eval; got '$tc')"
					;;
				gpt-5.4-nano | gemini-2.5-flash | gemini-3-flash | claude-haiku-5-5)
					[ "$tc" = "setup" ] || die "super cheap 3rd-party model '$m' on grok cloud is only allowed for dumb setups (--task-class setup; got '$tc')"
					;;
				*)
					die "model '$m' is not allowed for grok cloud builds (only grok-5 for real builds; no fast models; no 3rd-party models except DeepSeek V4.1 Flash for --task-class eval and super cheap models for --task-class setup)"
					;;
			esac
			case "$e" in
				low | medium | high | xhigh) ;;
				*) die "grok effort '$e' invalid (allowed: low|medium|high|xhigh)" ;;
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

	local max_used=""
	max_used="$(printf '%s' "$raw_json" | jq -r --arg p "$provider_key" "
		$jq_filter
		| if length == 0 then \"missing\"
		  elif any((.effectiveUsedPercent | type != \"number\") or .effectiveUsedPercent < 0 or .effectiveUsedPercent > 100) then \"invalid\"
		  else (map(.effectiveUsedPercent) | max | floor | tostring)
		  end")"

	case "$max_used" in
		missing) die "no quota windows reported for provider '$provider_key'; refusing to launch without quota data" ;;
		invalid) die "non-numeric, missing, or out-of-range (0-100) effectiveUsedPercent for provider '$provider_key'; refusing to assume 0%" ;;
	esac
	local window_summary=""
	window_summary="$(printf '%s' "$raw_json" | jq -r --arg p "$provider_key" "
		$jq_filter
		| map((.id // \"window\") + \"=\" + ((.effectiveUsedPercent | floor | tostring) + \"%\") + (if (.resetsAt // \"\") != \"\" then \"(resets \" + .resetsAt + \")\" else \"\" end))
		| join(\", \")")"
	info "dot models quota: provider=$provider_key max_used=${max_used}% windows=[${window_summary}] (no fixed cloud cutoff; agent judges per task)"
}

check_hosted_cap_gate() {
	[ "$PAID_OVERAGE" -eq 0 ] || die "paid overage is forbidden; only included hosted compute is allowed"
	if [ -n "$HOSTED_USAGE_PCT" ]; then
		printf '%s' "$HOSTED_USAGE_PCT" | grep -Eq '^[0-9]+$' || die "invalid --hosted-usage-pct '$HOSTED_USAGE_PCT': expected integer 0-100"
		[ "$HOSTED_USAGE_PCT" -le 100 ] || die "invalid --hosted-usage-pct '$HOSTED_USAGE_PCT': must be 0-100"
		info "hosted compute usage: ${HOSTED_USAGE_PCT}% (no fixed cloud cutoff; agent judges per task)"
	else
		if [ "$HOSTED_USAGE_UNKNOWN_TRIAL" -ne 1 ] || [ "$INCLUDED_TIER_ONLY" -ne 1 ]; then
			die "hosted compute cap is unknown; pass --hosted-usage-pct <0-100> OR both --hosted-usage-unknown-trial and --included-tier-only"
		fi
		info "hosted compute usage unknown: explicit included-tier opt-in accepted for $PROVIDER (no paid overage)"
	fi
}

# Run a command inside an allocated PTY capturing output to $log_path without shell-interpolating args.
run_in_pty() {
	local timeout_cmd="$1" log_path="$2"
	shift 2
	local runner_dir runner_script rc=0
	runner_dir="$(mktemp -d "${TMPDIR:-/tmp}/provider-cloud-pty.XXXXXX")"
	runner_script="$runner_dir/run.sh"
	{
		echo "#!/usr/bin/env bash"
		echo "set -euo pipefail"
		printf 'exec'
		local arg
		for arg in "$@"; do
			printf ' %q' "$arg"
		done
		printf '\n'
	} >"$runner_script"
	chmod 700 "$runner_script"

	set +e
	if command -v script >/dev/null 2>&1; then
		if [ "$(uname -s)" = "Linux" ]; then
			"$timeout_cmd" "$RUN_TIMEOUT" script -q -e -c "$runner_script" "$log_path" </dev/null
			rc=$?
		else
			"$timeout_cmd" "$RUN_TIMEOUT" script -q "$log_path" "$runner_script" </dev/null
			rc=$?
		fi
	else
		"$timeout_cmd" "$RUN_TIMEOUT" "$runner_script" </dev/null 2>&1 | tee "$log_path"
		rc="${PIPESTATUS[0]}"
	fi
	set -e
	rm -f "$runner_script"
	rmdir "$runner_dir" 2>/dev/null || true
	return "$rc"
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
				printf '  %-7s installed=yes hosted=yes          mode=interactive   flags=--remote-agent,--project,--model,--effort,--prompt-interactive %s (neon xhigh=perf/sec, neon low/med/high=other, helium=eval/routine)\n' "$p" "$usage_note"
			else
				printf '  %-7s installed=yes hosted=missing-flags mode=none\n' "$p"
			fi
			;;
		codex)
			local exec_help="" resume_help=""
			exec_help="$(codex exec --help 2>&1 || true)"
			resume_help="$(codex resume --help 2>&1 || true)"
			if help_has "$exec_help" "--cloud" && help_has "$exec_help" "--json" && help_has "$exec_help" "--skip-git-repo-check" && help_has "$exec_help" "--ignore-user-config"; then
				local resume_note="resume-cloud=no" effort_note="effort=no"
				if help_has "$resume_help" "--cloud"; then
					resume_note="resume-cloud=yes"
				fi
				if help_has "$exec_help" "--effort"; then
					effort_note="effort=yes"
				fi
				printf '  %-7s installed=yes hosted=yes          mode=stream-json   flags=exec --cloud,--ignore-user-config,--skip-git-repo-check,--json %s %s (gpt-6.3-astra)\n' "$p" "$effort_note" "$resume_note"
			else
				printf '  %-7s installed=yes hosted=missing-flags mode=none\n' "$p"
			fi
			;;
		claude)
			if help_has "$help_out" "--cloud" && help_has "$help_out" "--model" && help_has "$help_out" "--effort"; then
				printf '  %-7s installed=yes hosted=yes          mode=pty-detached  flags=--cloud,--model,--effort (PTY capture + session parse; opus-5-6/sonnet-5-6; omit --environment)\n' "$p"
			else
				printf '  %-7s installed=yes hosted=missing-flags mode=none\n' "$p"
			fi
			;;
		grok)
			if help_has "$help_out" "--cloud"; then
				printf '  %-7s installed=yes hosted=cli-present  mode=unverified    policy=grok-5-only (eval:deepseek-v4.1-flash, setup:cheap; no fast/3p)\n' "$p"
			else
				printf '  %-7s installed=yes hosted=no           mode=none          reason=no CLI cloud launch flag yet (policy enforced: grok-5 only, eval:deepseek, setup:cheap; fail closed)\n' "$p"
			fi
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
	command -v script >/dev/null 2>&1 && echo "pty_script: ok" || echo "pty_script: missing (PTY capture degraded)"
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

	local lock_count=0
	if [ -d "$LOCKS_DIR" ]; then
		lock_count="$(find "$LOCKS_DIR" -maxdepth 1 -name '*.lock' -type d 2>/dev/null | wc -l | tr -d ' ')"
	fi
	echo "active_locks: $lock_count"

	local active_holds=0
	if [ -d "$HOLDS_DIR" ] && command -v jq >/dev/null 2>&1; then
		local hf st
		for hf in "$HOLDS_DIR"/*.json; do
			[ -e "$hf" ] || continue
			if ! jq -e . "$hf" >/dev/null 2>&1; then
				echo "hold: corrupt ($hf)"
				active_holds=$((active_holds + 1))
			else
				st="$(jq -r '.status // "missing"' "$hf")"
				case "$st" in
					completed | cancelled | failed) ;;
					*)
						echo "hold: $(jq -r '(.status // "?") + " scope=" + (.scope // "?") + " (" + (.provider // "?") + " " + (.repo // "?") + "@" + (.branch // "?") + " session=" + (.sessionId // "none") + ")"' "$hf")"
						active_holds=$((active_holds + 1))
						;;
				esac
			fi
		done
	fi
	if [ -f "$LEGACY_HOLD_FILE" ]; then
		if command -v jq >/dev/null 2>&1 && jq -e . "$LEGACY_HOLD_FILE" >/dev/null 2>&1; then
			echo "legacy_hold: $(jq -r '(.status // "missing") + " (" + (.provider // "?") + " " + (.repo // "?") + " " + (.updatedAt // "?") + ")"' "$LEGACY_HOLD_FILE")"
		else
			echo "legacy_hold: corrupt ($LEGACY_HOLD_FILE) — blocks launches until reconciled"
		fi
	fi
	[ "$active_holds" -eq 0 ] && echo "holds: none active"
}

cmd_status() {
	require_cmd jq
	local as_json=0
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--json)
				as_json=1
				shift
				;;
			*) die "unknown status flag: $1" ;;
		esac
	done

	local holds_json="[]" runs_json="[]"
	if [ -d "$HOLDS_DIR" ]; then
		local files=() f
		for f in "$HOLDS_DIR"/*.json; do
			[ -e "$f" ] || continue
			if jq -e . "$f" >/dev/null 2>&1; then
				files+=("$f")
			fi
		done
		if [ "${#files[@]}" -gt 0 ]; then
			holds_json="$(jq -s '.' "${files[@]}")"
		fi
	fi
	if [ -d "$RUNS_DIR" ]; then
		local rfiles=() rf
		for rf in "$RUNS_DIR"/*.json; do
			[ -e "$rf" ] || continue
			if jq -e . "$rf" >/dev/null 2>&1; then
				rfiles+=("$rf")
			fi
		done
		if [ "${#rfiles[@]}" -gt 0 ]; then
			runs_json="$(jq -s 'sort_by(.updated_at) | reverse | .[:10]' "${rfiles[@]}")"
		fi
	fi

	if [ "$as_json" -eq 1 ]; then
		jq -n --argjson holds "$holds_json" --argjson recent_runs "$runs_json" \
			'{holds: $holds, recent_runs: $recent_runs}'
		return 0
	fi
	echo "provider-cloud status"
	echo "holds:"
	printf '%s' "$holds_json" | jq -r 'if length == 0 then "  (none)" else .[] | "  [\(.status)] \(.provider) \(.repo)@\(.branch) scope=\(.scope) session=\(.sessionId // "none") (\(.updatedAt))" end'
	echo "recent_runs:"
	printf '%s' "$runs_json" | jq -r 'if length == 0 then "  (none)" else .[] | "  [\(.status)] \(.run_id) \(.provider)/\(.model) effort=\(.effort) class=\(.task_class) session=\(.session_id // "none")" end'
}

cmd_ingest() {
	require_cmd jq
	local run_id="" latest=0 as_json=0
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--run)
				run_id="${2:-}"
				shift 2
				;;
			--latest)
				latest=1
				shift
				;;
			--json)
				as_json=1
				shift
				;;
			*) die "unknown ingest flag: $1" ;;
		esac
	done

	local target=""
	if [ -n "$run_id" ]; then
		target="$RUNS_DIR/${run_id}.json"
		[ -f "$target" ] || die "run record not found: $target"
	elif [ "$latest" -eq 1 ]; then
		if [ -d "$RUNS_DIR" ]; then
			target="$(find "$RUNS_DIR" -maxdepth 1 -name '*.json' -type f 2>/dev/null | sort | tail -n 1 || true)"
		fi
		[ -n "$target" ] || die "no run records found in $RUNS_DIR"
	else
		die "ingest requires --run <run-id> or --latest"
	fi

	jq -e . "$target" >/dev/null 2>&1 || die "corrupt run record: $target"
	if [ "$as_json" -eq 1 ]; then
		cat "$target"
	else
		emit_result_envelope "$target"
	fi
}

cmd_env() {
	require_cmd jq
	local action="${1:-list}"
	shift || true
	umask 077
	mkdir -p "$STATE_DIR"
	if [ ! -f "$ENV_REGISTRY_FILE" ]; then
		echo '{}' >"$ENV_REGISTRY_FILE"
	fi
	jq -e . "$ENV_REGISTRY_FILE" >/dev/null 2>&1 || die "corrupt environment registry: $ENV_REGISTRY_FILE"

	case "$action" in
		list)
			cat "$ENV_REGISTRY_FILE"
			;;
		get)
			local p="" r=""
			while [ "$#" -gt 0 ]; do
				case "$1" in
					--provider)
						p="${2:-}"
						shift 2
						;;
					--repo)
						r="${2:-}"
						shift 2
						;;
					*) die "unknown env get flag: $1" ;;
				esac
			done
			[ -n "$p" ] && [ -n "$r" ] || die "env get requires --provider and --repo"
			jq -r --arg k "${p}:${r}" '.[$k] // empty' "$ENV_REGISTRY_FILE"
			;;
		set)
			local p="" r="" eid="" pid="" note=""
			while [ "$#" -gt 0 ]; do
				case "$1" in
					--provider)
						p="${2:-}"
						shift 2
						;;
					--repo)
						r="${2:-}"
						shift 2
						;;
					--env)
						eid="${2:-}"
						shift 2
						;;
					--project)
						pid="${2:-}"
						shift 2
						;;
					--note)
						note="${2:-}"
						shift 2
						;;
					*) die "unknown env set flag: $1" ;;
				esac
			done
			[ -n "$p" ] && [ -n "$r" ] || die "env set requires --provider and --repo"
			[ -n "$eid" ] || [ -n "$pid" ] || die "env set requires --env <id> or --project <id>"
			local tmp_file="$ENV_REGISTRY_FILE.tmp.$$"
			jq --arg k "${p}:${r}" \
				--arg provider "$p" \
				--arg repo "$r" \
				--arg envId "$eid" \
				--arg projectId "$pid" \
				--arg note "$note" \
				--arg updatedAt "$(now_utc)" \
				'.[$k] = {provider: $provider, repo: $repo, envId: $envId, projectId: $projectId, note: $note, updatedAt: $updatedAt}' \
				"$ENV_REGISTRY_FILE" >"$tmp_file"
			mv "$tmp_file" "$ENV_REGISTRY_FILE"
			info "saved environment binding ${p}:${r}"
			;;
		*) die "unknown env action '$action' (expected list, get, set)" ;;
	esac
}

reconcile_one_file() {
	local file="$1" status="$2" note="$3"
	local tmp_file="$file.tmp.$$"
	if [ -f "$file" ] && jq -e . "$file" >/dev/null 2>&1; then
		jq --arg s "$status" --arg n "$note" --arg t "$(now_utc)" \
			'.status = $s | .reconciledAt = $t | .reconcileNote = $n' \
			"$file" >"$tmp_file"
	else
		jq -n --arg s "$status" --arg n "$note" --arg t "$(now_utc)" \
			'{status: $s, reconciledAt: $t, reconcileNote: $n, note: "reconciled from missing or corrupt hold"}' \
			>"$tmp_file"
	fi
	mv "$tmp_file" "$file"
}

cmd_reconcile() {
	require_cmd jq
	local status="" note="" scope="" p="" r="" b="" all=0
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
			--scope)
				scope="${2:-}"
				shift 2
				;;
			--provider)
				p="${2:-}"
				shift 2
				;;
			--repo)
				r="${2:-}"
				shift 2
				;;
			--branch)
				b="${2:-}"
				shift 2
				;;
			--all)
				all=1
				shift
				;;
			*) die "unknown reconcile flag: $1" ;;
		esac
	done
	case "$status" in
		completed | cancelled | failed) ;;
		*) die "reconcile --status must be one of: completed, cancelled, failed" ;;
	esac
	[ -n "$note" ] || die "reconcile --note is required"
	mkdir -p "$STATE_DIR" "$HOLDS_DIR"

	if [ "$all" -eq 1 ]; then
		local count=0 hf
		for hf in "$HOLDS_DIR"/*.json; do
			[ -e "$hf" ] || continue
			reconcile_one_file "$hf" "$status" "$note"
			count=$((count + 1))
		done
		if [ -f "$LEGACY_HOLD_FILE" ]; then
			reconcile_one_file "$LEGACY_HOLD_FILE" "$status" "$note"
			count=$((count + 1))
		fi
		info "reconciled $count hold file(s) as '$status'"
		return 0
	fi

	if [ -z "$scope" ] && [ -n "$p" ]; then
		[ -n "$r" ] || r="repo-free"
		[ -n "$b" ] || b="none"
		scope="$(scope_key "$p" "$r" "$b")"
	fi

	if [ -n "$scope" ]; then
		reconcile_one_file "$HOLDS_DIR/${scope}.json" "$status" "$note"
		info "hold reconciled as '$status' (scope=$scope)"
		return 0
	fi

	if [ -f "$LEGACY_HOLD_FILE" ]; then
		reconcile_one_file "$LEGACY_HOLD_FILE" "$status" "$note"
		info "legacy hold reconciled as '$status'"
		return 0
	fi

	# If there is exactly one active (or corrupt) scoped hold, reconcile it cleanly.
	local active_files=() hf st
	for hf in "$HOLDS_DIR"/*.json; do
		[ -e "$hf" ] || continue
		if ! jq -e . "$hf" >/dev/null 2>&1; then
			active_files+=("$hf")
		else
			st="$(jq -r '.status // "missing"' "$hf")"
			case "$st" in
				completed | cancelled | failed) ;;
				*) active_files+=("$hf") ;;
			esac
		fi
	done
	if [ "${#active_files[@]}" -eq 1 ]; then
		reconcile_one_file "${active_files[0]}" "$status" "$note"
		info "hold reconciled as '$status' ($(basename "${active_files[0]}"))"
		return 0
	elif [ "${#active_files[@]}" -gt 1 ]; then
		die "multiple active holds exist; specify --scope <key>, --provider/--repo/--branch, or --all"
	fi

	reconcile_one_file "$LEGACY_HOLD_FILE" "$status" "$note"
	info "hold reconciled as '$status'"
}

usage() {
	cat <<'EOF'
Usage:
  provider-cloud.sh doctor
  provider-cloud.sh status [--json]
  provider-cloud.sh ingest <--run <id> | --latest> [--json]
  provider-cloud.sh env <list | get --provider <p> --repo <r> | set --provider <p> --repo <r> [--env <id>] [--project <id>] [--note <text>]>
  provider-cloud.sh reconcile --status <completed|cancelled|failed> --note <text> [--scope <key> | --provider <p> --repo <r> --branch <b> | --all]
  provider-cloud.sh <dry-run|run> [options]

Options:
  --provider <agy|codex|claude|grok>            Target provider (required)
  --repo <owner/name>                           Bound GitHub repository slug (required unless --repo-free codex)
  --repo-free                                   Codex-only: run from empty temp dir with --skip-git-repo-check
  --branch <name>                               Published git branch name (required unless --repo-free)
  --base-sha <40-hex>                           Full base commit SHA matching HEAD and origin (required unless --repo-free)
  --model <model>                               Allowed model ID per cloud policy (required)
  --effort <level>                              Reasoning effort within provider ceiling (matched to task)
  --task-class <general|performance|security|eval|setup>
                                                Task category for model/effort policy validation (default: general)
  --project <id>                                Remote project ID (required for agy)
  --env <id>                                    Saved cloud environment ID (required for repo-bound codex)
  --environment <id>                            FORBIDDEN (Claude self-hosted ccpool_...)
  --prompt <text>                               Prompt text, must not start with '-' (or use --prompt-file)
  --prompt-file <path>                          File containing prompt text
  --binding-confirmed                           Confirm authorized existing repo/provider binding
  --clean-checkout-confirmed                    Confirm clean published checkout (required for claude)
  --hosted-usage-pct <0-100>                    Known separate hosted compute usage percent
  --hosted-usage-unknown-trial                  Opt in to included-tier run when hosted cap is unknown
  --included-tier-only                          Confirm session uses included tier only (no overage)
  --paid-overage                                FORBIDDEN (always rejected)
  --allow-interactive                           Allow interactive/PTY cloud launch (agy/claude/codex)
  --dot-models-json <path>                      dry-run only: JSON snapshot instead of live dot models
  -h, --help                                    Show this help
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
	status)
		cmd_status "$@"
		exit 0
		;;
	ingest)
		cmd_ingest "$@"
		exit 0
		;;
	env)
		cmd_env "$@"
		exit 0
		;;
	reconcile)
		cmd_reconcile "$@"
		exit 0
		;;
	dry-run | run) ;;
	*) die "unknown subcommand '$SUBCMD' (expected doctor, status, ingest, env, dry-run, run, reconcile)" ;;
esac

PROVIDER=""
REPO=""
REPO_FREE=0
BRANCH=""
BASE_SHA=""
MODEL=""
EFFORT=""
TASK_CLASS="general"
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
		--task-class)
			TASK_CLASS="${2:-}"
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

# Default effort per provider/model/task-class when omitted.
if [ -z "$EFFORT" ]; then
	case "$PROVIDER" in
		agy)
			if [ "$MODEL" = "gemini-4-neon" ]; then
				case "$TASK_CLASS" in
					performance | security) EFFORT="xhigh" ;;
					eval | setup) EFFORT="low" ;;
					*) EFFORT="medium" ;;
				esac
			else
				EFFORT="medium"
			fi
			;;
		codex)
			case "$TASK_CLASS" in
				eval | setup) EFFORT="low" ;;
				performance | security) EFFORT="high" ;;
				*) EFFORT="medium" ;;
			esac
			;;
		claude)
			case "$TASK_CLASS" in
				eval | setup) EFFORT="low" ;;
				performance | security) EFFORT="high" ;;
				*)
					if [ "$MODEL" = "claude-opus-5-6" ]; then
						EFFORT="high"
					else
						EFFORT="medium"
					fi
					;;
			esac
			;;
		grok)
			EFFORT="high"
			;;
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

# Validate model/effort/task-class policy before provider CLI gating so policy errors are always clear.
check_model_and_effort "$PROVIDER" "$MODEL" "$EFFORT" "$TASK_CLASS"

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
				CMD_ARGS=(codex --cloud --env "$ENV_ID" -m "$MODEL" --effort "$EFFORT" "<redacted>")
			else
				CMD_ARGS=(codex --cloud -m "$MODEL" --effort "$EFFORT" "<redacted>")
			fi
		else
			SESSION_MODE="stream-json"
			if [ "$REPO_FREE" -eq 1 ]; then
				CMD_ARGS=(codex exec --cloud --ignore-user-config --skip-git-repo-check -m "$MODEL" --effort "$EFFORT" --json -o "<last-message>" "<redacted>")
			else
				CMD_ARGS=(codex exec --cloud --ignore-user-config --env "$ENV_ID" -m "$MODEL" --effort "$EFFORT" --json -o "<last-message>" "<redacted>")
			fi
		fi
		;;
	claude)
		DOT_PROVIDER_KEY="claudeAgent"
		SESSION_MODE="pty-detached"
		[ "$REPO_FREE" -eq 0 ] || die "--repo-free is only supported for codex exec --cloud"
		[ "$ALLOW_INTERACTIVE" -eq 1 ] || die "claude --cloud launches via PTY (detached); pass --allow-interactive (omit --environment: self-hosted ccpool_...)"
		[ "$CLEAN_CHECKOUT_CONFIRMED" -eq 1 ] || die "claude --cloud may silently upload the entire repo; pass --clean-checkout-confirmed for an approved clean published checkout"
		CMD_ARGS=(claude --cloud --model "$MODEL" --effort "$EFFORT" "<redacted>")
		;;
	grok)
		die "grok cloud policy validated ($MODEL / $TASK_CLASS), but installed grok CLI has no non-interactive hosted cloud launcher yet — fail closed"
		;;
	*) die "unsupported provider '$PROVIDER' (expected agy, codex, claude, or grok)" ;;
esac

if [ "$REPO_FREE" -eq 0 ]; then
	check_repo_binding_args
	OUTBOUND_PROMPT="Repository branch: ${BRANCH}. Required base SHA: ${BASE_SHA}. Before making changes, verify HEAD equals ${BASE_SHA} on branch ${BRANCH} and stop if it does not match.

${PROMPT}"
else
	OUTBOUND_PROMPT="$PROMPT"
fi

check_prompt_privacy "$PROMPT"
check_prompt_privacy "$OUTBOUND_PROMPT"

SCOPE="$(scope_key "$PROVIDER" "$REPO" "$BRANCH")"
PROMPT_BYTES="$(printf '%s' "$OUTBOUND_PROMPT" | wc -c | tr -d ' ')"
PROMPT_HASH="$(sha256_prefix "$OUTBOUND_PROMPT")"

if [ "$SUBCMD" = "dry-run" ]; then
	check_no_ambiguous_hold "$SCOPE"
	check_hosted_cap_gate
	check_dot_models_quota "$DOT_PROVIDER_KEY" "$MODEL"
	echo "DRY-RUN provider-cloud"
	echo "scope: $SCOPE"
	echo "provider: $PROVIDER"
	echo "dot_provider: $DOT_PROVIDER_KEY"
	echo "mode: $SESSION_MODE"
	echo "repo: $REPO"
	echo "repo_free: $REPO_FREE"
	echo "branch: $BRANCH"
	echo "base_sha: $BASE_SHA"
	echo "model: $MODEL"
	echo "effort: $EFFORT"
	echo "task_class: $TASK_CLASS"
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

# For run, interactive TUI providers (agy, codex interactive) require a real TTY so an agent never hangs.
# claude --cloud detaches immediately after printing the session ID and URL, so PTY capture via `script` works safely even from non-TTY shells.
if [ "$SESSION_MODE" = "interactive" ] && { [ ! -t 0 ] || [ ! -t 1 ]; }; then
	die "interactive mode ($PROVIDER) requires an attached TTY; refusing non-TTY run"
fi

TIMEOUT_CMD="$(find_timeout_cmd)"
require_cmd "$PROVIDER"

# Acquire per-scope lock FIRST; check hold, git checkout, and quota under the lock.
acquire_lock "$SCOPE"
trap 'release_lock' EXIT

check_no_ambiguous_hold "$SCOPE"
if [ "$REPO_FREE" -eq 0 ]; then
	verify_git_checkout_for_run "$TIMEOUT_CMD"
fi
check_hosted_cap_gate
check_dot_models_quota "$DOT_PROVIDER_KEY" "$MODEL"

umask 077
mkdir -p "$LOG_DIR" "$RUNS_DIR" "$HOLDS_DIR"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-${PROVIDER}-${SCOPE##*-}"
RUN_LOG="$LOG_DIR/${RUN_ID}.log"
LAST_MSG_FILE="$LOG_DIR/${RUN_ID}.last.txt"
: >"$RUN_LOG"
write_hold "$SCOPE" "launching" "starting $SESSION_MODE session (log: $RUN_LOG)" 0 "" "" "" "$RUN_ID"
info "launch run_id=$RUN_ID scope=$SCOPE provider=$PROVIDER mode=$SESSION_MODE model=$MODEL effort=$EFFORT task_class=$TASK_CLASS repo=$REPO branch=$BRANCH log=$RUN_LOG timeout=$RUN_TIMEOUT"

set +e
case "$PROVIDER" in
	agy)
		"$TIMEOUT_CMD" "$RUN_TIMEOUT" agy --remote-agent --project "$PROJECT_ID" --model "$MODEL" --effort "$EFFORT" --prompt-interactive "$OUTBOUND_PROMPT"
		rc=$?
		;;
	codex)
		if [ "$SESSION_MODE" = "interactive" ]; then
			if [ -n "$ENV_ID" ]; then
				"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex --cloud --env "$ENV_ID" -m "$MODEL" --effort "$EFFORT" "$OUTBOUND_PROMPT"
			else
				"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex --cloud -m "$MODEL" --effort "$EFFORT" "$OUTBOUND_PROMPT"
			fi
			rc=$?
		elif [ "$REPO_FREE" -eq 1 ]; then
			empty_dir="$(mktemp -d "${TMPDIR:-/tmp}/provider-cloud-empty.XXXXXX")"
			(
				cd "$empty_dir"
				"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex exec --cloud --ignore-user-config --skip-git-repo-check -m "$MODEL" --effort "$EFFORT" --json -o "$LAST_MSG_FILE" "$OUTBOUND_PROMPT" </dev/null
			) 2>&1 | tee "$RUN_LOG"
			rc="${PIPESTATUS[0]}"
			rmdir "$empty_dir" 2>/dev/null || true
		else
			"$TIMEOUT_CMD" "$RUN_TIMEOUT" codex exec --cloud --ignore-user-config --env "$ENV_ID" -m "$MODEL" --effort "$EFFORT" --json -o "$LAST_MSG_FILE" "$OUTBOUND_PROMPT" </dev/null 2>&1 | tee "$RUN_LOG"
			rc="${PIPESTATUS[0]}"
		fi
		;;
	claude)
		run_in_pty "$TIMEOUT_CMD" "$RUN_LOG" claude --cloud --model "$MODEL" --effort "$EFFORT" "$OUTBOUND_PROMPT"
		rc=$?
		;;
esac
set -e

if [ "$PROVIDER" = "codex" ] && [ "$SESSION_MODE" = "stream-json" ]; then
	thread_id="$(jq -R -r 'fromjson? | select(.type == "thread.started") | (.thread_id // .id // empty)' "$RUN_LOG" 2>/dev/null | head -n 1 || true)"
	has_completed="$(jq -R -r 'fromjson? | select(.type == "turn.completed") | "yes"' "$RUN_LOG" 2>/dev/null | head -n 1 || true)"
	output_excerpt=""
	if [ -s "$LAST_MSG_FILE" ]; then
		output_excerpt="$(head -c 4000 "$LAST_MSG_FILE")"
	else
		output_excerpt="$(jq -R -r 'fromjson? | select(.type == "item.completed" or .type == "turn.completed") | (.item.text // .message // .text // empty)' "$RUN_LOG" 2>/dev/null | tail -c 4000 || true)"
	fi
	retrieve_cmd=""
	[ -n "$thread_id" ] && retrieve_cmd="codex resume --cloud $thread_id"

	if [ "$rc" -eq 0 ] && [ -n "$thread_id" ] && [ "$has_completed" = "yes" ]; then
		write_hold "$SCOPE" "completed" "codex exec --cloud stream-json completed (log: $RUN_LOG)" 0 "$thread_id" "" "$retrieve_cmd" "$RUN_ID"
		result_file="$(write_run_record "$RUN_ID" "$SCOPE" "completed" 0 "$thread_id" "" "$retrieve_cmd" "$RUN_LOG" "$output_excerpt")"
		info "status=completed run_id=$RUN_ID provider=codex session_id=$thread_id repo=$REPO log=$RUN_LOG result=$result_file"
		emit_result_envelope "$result_file"
		exit 0
	fi
	write_hold "$SCOPE" "ambiguous" "codex exec --cloud incomplete (rc=$rc session_id=${thread_id:-none} completed=${has_completed:-no}); reconnect with '${retrieve_cmd:-codex resume --cloud <SESSION_ID>}' (log: $RUN_LOG)" "$rc" "$thread_id" "" "$retrieve_cmd" "$RUN_ID"
	result_file="$(write_run_record "$RUN_ID" "$SCOPE" "ambiguous" "$rc" "$thread_id" "" "$retrieve_cmd" "$RUN_LOG" "$output_excerpt")"
	emit_result_envelope "$result_file"
	die "codex exec --cloud did not produce thread.started ID + turn.completed (rc=$rc); scope hold set to ambiguous until reconciled"
fi

if [ "$PROVIDER" = "claude" ]; then
	clean_log="$(strip_ansi <"$RUN_LOG" || true)"
	session_id="$(printf '%s\n' "$clean_log" | grep -Eo 'session_[A-Za-z0-9_-]+' | head -n 1 || true)"
	view_url="$(printf '%s\n' "$clean_log" | grep -Eo 'https://claude\.ai/code/session_[A-Za-z0-9_/?=&-]+' | head -n 1 || true)"
	retrieve_cmd=""
	[ -n "$session_id" ] && retrieve_cmd="claude --teleport $session_id"
	output_excerpt="$(printf '%s\n' "$clean_log" | tail -c 4000)"

	if [ "$rc" -eq 0 ] && [ -n "$session_id" ]; then
		write_hold "$SCOPE" "detached" "claude --cloud detached (session=$session_id); retrieve when stopped with '$retrieve_cmd' and reconcile (log: $RUN_LOG)" 0 "$session_id" "$view_url" "$retrieve_cmd" "$RUN_ID"
		result_file="$(write_run_record "$RUN_ID" "$SCOPE" "detached" 0 "$session_id" "$view_url" "$retrieve_cmd" "$RUN_LOG" "$output_excerpt")"
		info "status=detached run_id=$RUN_ID provider=claude session_id=$session_id view_url=${view_url:-none} retrieve_cmd='$retrieve_cmd' log=$RUN_LOG result=$result_file"
		emit_result_envelope "$result_file"
		exit 0
	fi
	write_hold "$SCOPE" "ambiguous" "claude --cloud did not emit a parseable session ID (rc=$rc, log: $RUN_LOG)" "$rc" "$session_id" "$view_url" "$retrieve_cmd" "$RUN_ID"
	result_file="$(write_run_record "$RUN_ID" "$SCOPE" "ambiguous" "$rc" "$session_id" "$view_url" "$retrieve_cmd" "$RUN_LOG" "$output_excerpt")"
	emit_result_envelope "$result_file"
	die "claude --cloud failed or emitted no session ID (rc=$rc); scope hold set to ambiguous until reconciled"
fi

# Interactive PTY modes (agy or codex --cloud interactive).
write_hold "$SCOPE" "ambiguous" "interactive session exited $rc; verify remote completion before reconciling (log: $RUN_LOG)" "$rc" "" "" "" "$RUN_ID"
result_file="$(write_run_record "$RUN_ID" "$SCOPE" "ambiguous" "$rc" "" "" "" "$RUN_LOG" "")"
info "status=interactive-exited (ambiguous until verified) run_id=$RUN_ID provider=$PROVIDER repo=$REPO log=$RUN_LOG result=$result_file"
emit_result_envelope "$result_file"
exit "$rc"

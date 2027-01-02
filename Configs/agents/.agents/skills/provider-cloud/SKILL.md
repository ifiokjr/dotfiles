---
name: provider-cloud
description: Aggressively route portable repository work to provider-hosted cloud VMs (codex, claude, agy, grok) with strict per-provider model/effort policies, SQLite WAL liveness-checked state, environment registry, and structured T3 output ingestion.
---

# Provider Cloud Compute

**Default to cloud VMs aggressively.** Any portable task that does not require local hardware or live secrets should run on a provider cloud VM via `bun ~/.agents/skills/provider-cloud/scripts/provider-cloud.ts` (or the thin `provider-cloud.sh` shim) rather than consuming local Mac, `agy01`, or mini compute and disk. Use `agy01` as the single dispatch host so the SQLite state DB (`state.sqlite`), run records, and environment registry stay centralized.

## Offload vs stay local

| Task type | Route | Why |
| --- | --- | --- |
| Feature implementation, refactors, migrations, test suites, Rust/TS/Dart builds, benchmarks, security audits, evals, branch-based reviews | **Cloud VM first** (`provider-cloud.sh`) | Saves local CPU, RAM, and disk on `bring-the-heat-yo`, `agy01`, and minis |
| macOS / Xcode / iOS Simulator / Android Emulator / physical devices / Keychain | **Stay local** (`bring-the-heat-yo` or mini) | Requires local OS/hardware |
| Tasks needing live secrets (Monosecret / 1Password) | **Stay local** | Never inject or paste secrets into cloud prompts |
| Dirty or unpublished local edits that cannot be pushed | **Stay local** (or push branch first) | Cloud VMs fetch published refs from `origin` |
| Tiny 1–2 file edit (<2 min, no heavy build/test) | **Local or `agy01`** | VM spin-up exceeds the work itself |

When falling back to `agy01` or a mini on an otherwise portable task, explicitly state the reason (provider quota exhaustion, missing authorized integration, or CLI blocker).

## Per-provider model & reasoning policy

Every launch enforces these rules in `dot cloud` and `provider-cloud.sh` (`--task-class <general|performance|security|eval|setup>`, default `general`):

| Provider | Allowed cloud models | Reasoning / effort | Hard restrictions |
| --- | --- | --- | --- |
| `codex` (`cloud-codex`) | **`gpt-6.3-astra`** | `low\|medium\|high\|xhigh` matching task difficulty (`low` eval/simple, `medium` standard, `high` hard reasoning, `xhigh` deepest tasks) | Always `gpt-6.3-astra`; never Fast mode (`serviceTier: priority`); never `gpt-6-astra`/`gpt-6.2-astra` |
| `claude` (`cloud-claude`) | **`claude-opus-5-6`** (architecture, complex refactors, audits, design) or **`claude-sonnet-5-6`** (scoped implementation, tests, smaller fixes) | `low\|medium\|high\|xhigh` matching task difficulty | No Fast mode; never `claude-fable-*`; never `--environment` (`ccpool_...` self-hosted pools) |
| `agy` (`cloud-agy`) | **`gemini-4-neon`** (preferred at `xhigh` for `performance` & `security` audits; other levels usable for any work), **`gemini-4-carbon`** (`low\|medium\|high`, max `high`), **`gemini-helium`** (evals & less intelligent/routine work), plus **future non-banned `gemini-*` releases** | `low\|medium\|high\|xhigh` (no hard `xhigh` gate on Neon; `xhigh` defaults for Neon perf/security; Carbon caps at `high`) | No banned/fast models |
| `grok` (`cloud-grok`) | **`grok-5*` / `grok5*`**, **open-weight models** (`deepseek-v4.1-flash*`, `kimi-*`, `qwen*`, `llama*`, `mistral*`, `gemma*`, etc.), and **super cheap models** (`gpt-5.4-nano`, `gemini-2.5-flash`, `gemini-3-flash`, `claude-haiku-5-5`) ONLY for `--task-class setup` | `low\|medium\|high\|xhigh` (no fast variants) | Avoid ALL fast models (`*-fast*`, `fastMode`); no closed 3rd-party frontier models; never `deepseek-v4-pro`; never `zai-coding-plan/*`; never `grok-4.*`. Note: `grok` CLI still lacks a non-interactive cloud launch flag, so `run` fails closed until CLI support lands. |

## Native T3 ACP cloud providers (`dot cloud acp`)

Prefer delegating directly to the self-owned T3 ACP providers registered via `dot cloud setup-t3` (`cloud-codex`, `cloud-claude`, `cloud-agy`) on `agy01`:
- Pick dynamically with `dot models pick --cloud <tier>` (`performance`, `security`, `implement`, `judgment`, `review`, `design`, `eval`, `simple`, `setup`).
- Call `delegate_task` with `target.environmentId` set to `agy01` and `target.providerInstanceId` set to `cloud-codex`, `cloud-claude`, or `cloud-agy`.
- `dot cloud acp` automatically handles detached HEAD worktrees (ephemeral `t3-cloud/<run-id>` branch push & cleanup), Claude workspace-trust propagation from trusted parent repos, live Codex JSONL streaming, Claude CLI control RPC completion polling, and telemetry (`telemetry.jsonl`).

## Post-acceptance auto-archiving

Keep provider thread lists clean once the spawning agent verifies and accepts the cloud run's output:
- **In ACP cloud threads:** send `/accept` or `/archive` (or set `auto_archive` to `eval` [default: auto-archives eval/setup runs on green completion] or `always`).
- **From CLI:** `dot cloud accept <run-id>` or `dot cloud archive <run-id>`.
- Archiving attempts the official provider CLI verb (`codex archive`, `agy conversations clean --yes`, Claude control RPC `archive_cloud_session`, `grok sessions delete`), deletes any temporary `t3-cloud/*` remote branch, reconciles state, hides the thread from active lists, and records `provider_archive_status` honestly (`archived` vs `unsupported_by_cli`).

## Verified CLI flags

| Provider | Verified command | Mode | Output capture & retrieval |
| --- | --- | --- | --- |
| `codex` | `codex exec --cloud --ignore-user-config [--skip-git-repo-check \| --env <ID>] -m gpt-6.3-astra --effort <LEVEL> --json -o <LAST_MSG> <PROMPT> </dev/null` | `stream-json` | Non-interactive. Streams JSONL via `tee` to private (`umask 077`) log + writes final message to `-o`. Requires `thread.started` ID + `turn.completed`. Reconnect: `codex resume --cloud <SESSION_ID>`. |
| `claude` | `claude --cloud --model <MODEL> --effort <EFFORT> <DESCRIPTION>` | `pty-detached` | Runs under `script` PTY capture (works even from non-TTY T3 Bash shells), detaches after printing session ID & URL. Launcher parses `session_...` and `view_url` into log, hold, and run record. Retrieve when stopped: `claude --teleport <SESSION_ID>`. Requires `--clean-checkout-confirmed`. Omit `--environment`. |
| `agy` | `agy --remote-agent --project <ID> --model <MODEL> --effort <EFFORT> --prompt-interactive <PROMPT>` | `interactive` | `agy --remote-agent` does not support `--print` yet. Runs under `script` PTY capture (requires `--allow-interactive`), extracts conversation UUID if emitted. Resume: `agy --remote-agent --conversation=<UUID>`. Check quota with `agy usage --json` alongside `dot models`. |
| `grok` | Policy-validated in `dry-run`; `run` fails closed | unavailable | `grok` 1.0.122 has no non-interactive cloud launch flag and `grok-5` is not yet in `grok models`. Recheck after `grok` upgrades. |

## T3 bridge brief & output ingestion contract

Dispatch from `agy01` (single dispatch host for shared locks, holds, run records, and environment registry). The parent T3 thread owns review and ingestion. There are **no automatic live callbacks** from provider cloud VMs — results flow back via T3 completion wake.

Every `provider-cloud.sh run` writes a structured JSON record at `$STATE_DIR/runs/<run-id>.json` and prints a `PROVIDER_CLOUD_RESULT_JSON` block to stdout containing:
- `run_id`, `scope`, `provider`, `model`, `effort`, `task_class`, `mode`, `repo`, `branch`, `base_sha`
- `status` (`completed`, `detached`, `ambiguous`, `failed`), `exit_code`
- `session_id`, `view_url`, `retrieve_cmd`
- `log_path`, `result_path`, `output_excerpt`

Use `provider-cloud.sh ingest --run <run-id> --json` (or `--latest`) to re-read and emit the normalized ingestion payload for T3.

```text
Environment: agy01 (single dispatch host for provider-cloud state & registry)
No recursive delegation. Do not use raw `t3 thread send`.
Repo: <owner/name> | Branch: <branch> | Base SHA: <40-hex>
Provider: <codex|claude|agy> | Model: <policy model> | Effort: <task-matched level> | Task class: <general|performance|security|eval|setup>
Task: <scoped portable task with exact verification commands>
Steps:
1. Run `bash ~/.agents/skills/provider-cloud/scripts/provider-cloud.sh doctor` and `env list`.
2. Run `dry-run` with all required gates (`--binding-confirmed`, `--task-class`, `--hosted-usage-pct` or `--hosted-usage-unknown-trial --included-tier-only`).
3. Run `run` (for repo-free Codex, pass `--repo-free`).
4. Run `ingest --run <run-id> --json` (or capture the emitted `PROVIDER_CLOUD_RESULT_JSON`) and return:
   - `run_id`, `provider`, `model`, `effort`, `task_class`, `status`
   - `session_id`, `view_url`, `retrieve_cmd`
   - `log_path`, `result_path`
   - Exact verified output excerpt / diffstat / test evidence (never fabricate IDs or omit errors).
```

## Per-project setup and environment registry

Before launching a repo-bound cloud session:

1. **Check the registry first:** `bash "$LAUNCHER" env list` or `env get --provider <p> --repo <owner/name>`. Reuse a verified project/environment ID whenever one exists.
2. **Reuse or create a hosted project/environment:** if none exists in the registry or provider UI/CLI, create and configure one via supported provider controls within existing approved integrations and repository scope — no new OAuth/access grants, secrets, or paid overages. Save verified bindings with `env set`.
3. Confirm an **authorized existing provider integration** binds `<owner/name>` to the chosen provider (`--binding-confirmed`).
4. Run from a clean checkout whose `origin` matches the GitHub `<owner/name>` slug, `HEAD` equals the full 40-hex `--base-sha`, and `refs/heads/<branch>` on `origin` matches `--base-sha` (verified on `run` via `timeout 30s git ls-remote`).
5. Before substantive work in a brand-new environment, verify repo binding, toolchain, and test commands with a quick smoke test.
6. Keep credentials, private paths (`/home/...`, `/Users/...`, `~/...`), owner slug, and user info (`ifiokjr`, emails) out of the prompt. Prompts must not start with `-`.
7. Repo-bound prompts are prefixed with only the branch and full base SHA, instructing the cloud session to verify `HEAD` before making changes.
8. On disconnect or ambiguity, inspect/reconnect in the provider UI/CLI first — **do not launch a duplicate** for the same `(provider, repo, branch)` scope while its hold is active.

## Quota, concurrency, and SQLite state (no global holds)

- Fresh `dot models status --json` check is required (`enabled=true`, `status=ready`, `stale=false`). Missing, non-numeric, or out-of-range (`0-100`) `effectiveUsedPercent` fails closed (never treated as `0`). `--dot-models-json` is allowed for `dry-run` only — never `run`.
- For Antigravity, also cross-check `agy usage --json`.
- **No fixed cloud usage cutoff:** `provider-cloud.ts` reports live usage and reset times without percentage-based rejection. Decide per task using fresh provider limits, reset times, expected cost/work size, local pressure, and healthy alternatives; state the reason, and respect actual provider exhaustion.
- Separate hosted compute cap should be passed via `--hosted-usage-pct <0-100>`. If unknown, pass **both** `--hosted-usage-unknown-trial` and `--included-tier-only`. Paid overage is always rejected.
- **SQLite WAL state (`state.sqlite`), zero lockfiles, zero global wedging:**
  - All runs and environment bindings live in `$STATE_DIR/state.sqlite` (WAL mode + `busy_timeout = 5000`), replacing `launch.lock` directories and sticky `hold.json` files.
  - **PID liveness auto-reaping:** `running` rows check OS PID liveness (`kill(pid, 0)`). Crashed or `SIGKILL`'d processes are automatically marked `crashed` and never wedge future runs.
  - **Scope & SHA isolation:** Different providers, repos, or branches run concurrently with zero blocking. Detached interactive launches (`claude`, `agy`) only guard against duplicate retries on the **exact same `(provider, repo, branch, base_sha)`**; pushing a new commit SHA or passing `--force` proceeds immediately.
  - **Legacy Bash holds (`hold.json` / `holds/*.json`) never block launches:** `doctor` and `status` surface them as a non-blocking notice; `reconcile --legacy` removes them.

## Commands

```bash
LAUNCHER=~/.agents/skills/provider-cloud/scripts/provider-cloud.ts

# Probe installed CLIs, flags, dot models, SQLite state, active runs, and legacy notices
bun "$LAUNCHER" doctor

# Show active runs, recent runs, and registered environments (human or --json)
bun "$LAUNCHER" status --json

# Manage reusable cloud environment / project bindings
bun "$LAUNCHER" env set --provider codex --repo owner/repo --env env-123 --note "rust+bun"
bun "$LAUNCHER" env list

# Validate all gates and inspect the redacted command plan (repo-bound codex)
bun "$LAUNCHER" dry-run \
  --provider codex \
  --repo owner/repo \
  --branch feat/example \
  --base-sha 0123456789abcdef0123456789abcdef01234567 \
  --model gpt-6.3-astra \
  --effort medium \
  --task-class general \
  --env env-123 \
  --prompt "Implement the scoped task and run tests." \
  --binding-confirmed \
  --hosted-usage-pct 25

# Repo-free codex task (empty temp dir, --skip-git-repo-check, --ignore-user-config, </dev/null)
bun "$LAUNCHER" run \
  --provider codex \
  --repo-free \
  --model gpt-6.3-astra \
  --effort low \
  --task-class eval \
  --prompt "Reply CLOUD_OK." \
  --hosted-usage-unknown-trial \
  --included-tier-only

# Detached Claude cloud launch (captured via PTY even from non-TTY T3 shell)
bun "$LAUNCHER" run \
  --provider claude \
  --repo owner/repo \
  --branch feat/example \
  --base-sha 0123456789abcdef0123456789abcdef01234567 \
  --model claude-sonnet-5-6 \
  --effort high \
  --allow-interactive \
  --clean-checkout-confirmed \
  --binding-confirmed \
  --prompt "Implement scoped fix and run tests." \
  --hosted-usage-unknown-trial \
  --included-tier-only

# Ingest structured output from a run for T3 reporting
bun "$LAUNCHER" ingest --latest --json

# Reconcile a run or scope (or clean up legacy bash hold.json with --legacy)
bun "$LAUNCHER" reconcile --run <run-id> --status completed --note "verified remote run finished and teleported"
bun "$LAUNCHER" reconcile --legacy --status completed --note "remove legacy bash hold.json"
```

*(Note: `provider-cloud.sh` remains a thin shim forwarding all arguments to `provider-cloud.ts`.)*

## Session states

- `running`: launcher process is currently executing (PID checked for liveness; dead PIDs auto-reap to `crashed`).
- `completed`: `codex exec --cloud` exited `0` **and** log contains `thread.started` ID + `turn.completed`. Output excerpt extracted from `-o` / JSONL and stored in SQLite + `runs/<run-id>.json`.
- `detached`: `claude --cloud` (or `agy`) exited `0` after detaching with a session/conversation ID. Tracked for `status`/`ingest` and same-SHA dedup without blocking other providers, repos, branches, or newer commits (`--force` overrides).
- `ambiguous`: incomplete `codex` stream or non-zero interactive exit. Tracked for inspection/reconciliation without blocking unrelated scopes.

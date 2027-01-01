---
name: provider-cloud
description: Route substantial portable repository work to same-provider hosted cloud compute (codex, agy, claude) with quota, git, privacy, lock, and reconciliation gates.
---

# Provider Cloud Compute

Use `scripts/provider-cloud.sh` to probe, dry-run, run, and reconcile provider-hosted cloud compute sessions. Prefer same-provider hosted compute for substantial portable work — especially under pressure on `agy01` or the minis — before falling back to running directly on `agy01`. Use `agy01` as the single dispatch host so lock and hold state stay shared.

## Stay local when

- The task needs macOS hardware, Xcode, simulators, physical devices, or Keychain.
- The task needs secrets (Monosecret/1Password). Never inject or paste secrets into cloud prompts.
- The task depends on unpublished local commits or dirty working-tree changes that the hosted environment cannot fetch from `origin`.

## Verified CLI flags

| Provider | Verified command | Mode | Notes |
| --- | --- | --- | --- |
| `codex` | `codex exec --cloud --ignore-user-config [--skip-git-repo-check \| --env <ID>] -m gpt-6.3-astra --json <PROMPT> </dev/null` | `stream-json` | Verified working non-interactively on Linux (`CLOUD_OK`). Omit `--env` with `--repo-free` to run from an empty temp dir with `--skip-git-repo-check`. Streams via `tee` to a private (`umask 077`) log, bounded by `timeout 30m`, and requires both `thread.started` ID and `turn.completed`. Reconnect with `codex resume --cloud <SESSION_ID>`. |
| `agy` | `agy --remote-agent --project <ID> --model gemini-helium --effort medium --prompt-interactive <PROMPT>` | `interactive` | Live PTY test passed. `agy --remote-agent` does **not** support `--print` yet. Resume with `agy --remote-agent --conversation=<UUID>`. Check quota with `agy usage --json` alongside `dot models`. |
| `claude` | `claude --cloud --model <MODEL> --effort <EFFORT> <DESCRIPTION>` | `interactive` / `detached` | Live PTY test passed: `claude --cloud` detaches. `--cloud <SESSION_ID>` attachment is disabled on this account; use `claude --teleport <SESSION_ID>` only when stopped to retrieve completed cloud output (moves work locally). May silently upload the entire repo, so require an approved **clean published checkout** (`--clean-checkout-confirmed`). Omit `--environment` (targets self-hosted `ccpool_...` pools). |
| `grok` | `grok agent` / `grok --help` | unavailable | No hosted cloud support. Always fails closed. |

All three hosted providers (`codex exec --cloud`, `agy --remote-agent`, and `claude --cloud`) were also verified from empty non-repo temp folders using the default environment.

## T3 bridge brief

Dispatch from `agy01` (single dispatch host for shared lock/hold state). The parent thread owns review and reports launch plus relayed child updates when available — there are **no automatic live callbacks** from provider cloud VMs, only T3 completion wake.

```text
Environment: agy01 (single dispatch host for provider-cloud lock/hold state)
No recursive delegation. Do not use raw `t3 thread send`.
Repo: <owner/name> | Branch: <branch> | Base SHA: <40-hex>
Provider: <codex|agy|claude> | Model: <allowed model> | Effort: <within ceiling>
Task: <scoped portable task with exact verification commands>
Steps:
1. Run `bash ~/.agents/skills/provider-cloud/scripts/provider-cloud.sh doctor`.
2. Run `dry-run` with all required gates (`--binding-confirmed`, `--hosted-usage-pct` or explicit included-tier opt-in flags).
3. Run `run` (for repo-free Codex, pass `--repo-free`). Capture log path and `thread_id`.
4. Return exit status, log path, `thread_id`/session ID, hold status, and diff/test evidence.
```

## Per-project setup and verification checklist

Before launching a repo-bound cloud session:

1. **Reuse or create a hosted project/environment:** check for a suitable authorized provider cloud project/environment and reuse it first. If none exists or fits, create and configure one as needed via supported provider controls within existing approved integrations and repository scope — no new OAuth/access grants, secrets, or paid overages.
2. Confirm an **authorized existing provider integration** binds `<owner/name>` to the chosen provider (`--binding-confirmed`). Do not create new OAuth connections automatically.
3. Run from a clean checkout whose `origin` matches the GitHub `<owner/name>` slug, `HEAD` equals the full 40-hex `--base-sha`, and `refs/heads/<branch>` on `origin` matches `--base-sha` (verified on `run` via `timeout 30s git ls-remote`).
4. Before substantive work, verify the remote environment's binding, setup/toolchain, and test commands with a quick smoke test.
5. Keep credentials, private paths (`/home/...`, `/Users/...`, `~/...`), owner slug, and user info (`ifiokjr`, emails) out of the prompt. Prompts must not start with `-`.
6. Repo-bound prompts are prefixed with only the branch and full base SHA, instructing the cloud session to verify `HEAD` before making changes.
7. Report the reusable project/environment reference (or any blocker) to the parent. After completion, verify results and diffs locally in the parent before publishing.
8. On disconnect or ambiguity, reconnect or cancel in the provider UI/CLI first — **do not launch a duplicate** while the hold is active.

## Quota, model pinning, concurrency, and hold rules

- Fresh `dot models status --json` check is required (`enabled=true`, `status=ready`, `stale=false`). Missing, non-numeric, or out-of-range (`0-100`) `effectiveUsedPercent` fails closed (never treated as `0`). `--dot-models-json` is allowed for `dry-run` only — never `run`.
- For Antigravity, also cross-check `agy usage --json`.
- **No fixed cloud usage cutoff:** `provider-cloud.sh` prints live usage and reset info without percentage-based rejection. Decide per task using fresh provider limits, reset times, expected cost/work size, local pressure on `agy01`/minis, and healthy alternatives; state the reason in your reply or handoff, and respect actual provider exhaustion (do not push through an exhausted/rate-limited provider).
- Separate hosted compute cap should be passed via `--hosted-usage-pct <0-100>`. If the hosted cap is unknown, pass **both** `--hosted-usage-unknown-trial` and `--included-tier-only` (no static daily cap or marker). Paid overage is always rejected.
- Allowed models/efforts follow global rules: `agy` (`gemini-helium` `medium`, `gemini-4-neon` `medium|xhigh`), `codex` (`gpt-6.3-astra`, `gpt-6.1-terra`, `gpt-6.2-sol`, effort `low|medium|high`), `claude` (`claude-opus-5-6`, `claude-sonnet-5-6`, effort `low|medium|high|xhigh`). Banned/premium models and Fast mode are rejected.
- Single-flight lock (`launch.lock` via atomic `mkdir`) wraps hold check, git check, quota check, and launch. Corrupt or unreconciled `hold.json` always blocks new launches until `reconcile`.

## Commands

```bash
LAUNCHER=~/.agents/skills/provider-cloud/scripts/provider-cloud.sh

# Probe installed CLIs, flags, dot models, timeout, lock, and hold state
bash "$LAUNCHER" doctor

# Validate all gates and inspect the redacted command plan (repo-bound codex)
bash "$LAUNCHER" dry-run \
  --provider codex \
  --repo owner/repo \
  --branch feat/example \
  --base-sha 0123456789abcdef0123456789abcdef01234567 \
  --model gpt-6.3-astra \
  --env env-123 \
  --prompt "Implement the scoped task and run tests." \
  --binding-confirmed \
  --hosted-usage-pct 25

# Repo-free codex task (empty temp dir, --skip-git-repo-check, --ignore-user-config, </dev/null)
bash "$LAUNCHER" run \
  --provider codex \
  --repo-free \
  --model gpt-6.3-astra \
  --prompt "Reply CLOUD_OK." \
  --hosted-usage-pct 25

# Clear an ambiguous or corrupt hold after checking the provider UI/CLI
bash "$LAUNCHER" reconcile --status completed --note "verified remote run finished"
```

## Session states

- `stream-json`: `codex exec --cloud` exited `0` **and** log contains `thread.started` ID + `turn.completed` -> `completed`. Otherwise -> `ambiguous` hold (reconnect with `codex resume --cloud <SESSION_ID>`).
- `interactive`: `agy --remote-agent --prompt-interactive` (resume `agy --remote-agent --conversation=<UUID>`), `codex --cloud`, or `claude --cloud` (detaches; retrieve completed output when stopped with `claude --teleport <SESSION_ID>`) ran in a PTY -> exit still sets `ambiguous` until remote completion is verified.
- `ambiguous` / corrupt: blocks all subsequent launches until `reconcile --status completed|cancelled|failed --note ...` is run.

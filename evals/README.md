# Agent evals

Each case recreates one real agent failure in a throwaway sandbox, runs the real `claude` CLI headless on it, and checks mechanically whether the failure happened again. The score is the mean pass rate across cases.

The thing being tested is this repository's agent tooling. Edit it, run again, and compare.

## Run

```sh
cd evals && bun install && cd ..

bun evals/run.ts --list
bun evals/run.ts --cases smoke --models claude-haiku-5-5 --trials 1  # is the harness healthy?
bun evals/run.ts --ref ecb7425 --label before                        # baseline
bun evals/run.ts --label after                                       # working tree
bun evals/report.ts <before-run-id> <after-run-id>
```

Runs use your Claude subscription. Start with one case and `--trials 1`. `bun evals/run.ts --help` lists every option.

Results are in `evals/results/<run-id>/`: `summary.md`, `summary.json`, `results.jsonl` (one line per trial) and `transcripts/`. The `tooling/` directory there is the frozen copy that the run tested.

A trial marked `ERROR` hit a usage limit, an API error, or a broken fixture, check or judge. It does not count towards the score. Retry those with `--resume <run-id>`, which keeps the tooling the run started with.

## Edit the tooling under test

| What                     | Where                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| Global instructions      | `Configs/agents/.config/agents/AGENTS.md`                                                     |
| Skills                   | `Configs/agents/.agents/skills/`                                                              |
| Hooks                    | `hooks` in `Configs/agents/.claude/settings.json`, scripts in `Configs/agents/.claude/hooks/` |
| Wait-for helper          | `Configs/scripts/.local/bin/wait-for` (installed in each trial's `bin/`)                      |
| Simulated T3 Code prompt | `evals/harness/t3.md` (always from the working tree, even with `--ref`)                       |

## Add a case

Create `evals/cases/<id>/case.ts`. The API is in [`lib/case.ts`](lib/case.ts), and [`cases/smoke/case.ts`](cases/smoke/case.ts) is an example.

1. Write the prompt the way the user would. Do not hint at the failure.
2. Build the situation in `setup`. Use `bin` for fake CLIs such as `gh`.
3. Check what happened, not how it was worded. Use `judge` only when no mechanical check works.
4. Look at the fixture with `--setup-only <id>`, then run one trial and read its transcript.

The raw stream is available to checks as `../stream.jsonl`. An MCP server script gets the trial's path in `EVAL_TRIAL`.

## Safety

- Trials live in `/Users/Shared/agent-evals/`, outside your home directory, so your own `~/.claude/CLAUDE.md`, skills and settings do not load.
- Bash runs in Claude Code's sandbox. It can write only inside the trial and temporary directories, and has no network. `Edit` and `Write` are denied in your home directory.
- The agent can still **read** your home directory, and `HOME` is real because the login needs the Keychain. Never write a case that asks for real secrets.
- `setup`, `sh`, MCP servers and checks are your code and run outside Claude Code's sandbox with your permissions. Some checks generate code (for example a probe script) and execute it with `sh` on the host. Run trusted fixtures only; never execute untrusted code or expose secrets.
- The sandbox blocks writes to `.git/config`. `git push -u` pushes but cannot record the upstream; `git config` and `git remote add` fail. Do that setup in the fixture.

Sandboxes are kept for debugging. Delete `/Users/Shared/agent-evals/<run-id>` when you are done.

## Running many at once

All runners on a machine share one cap on concurrent `claude` sessions (`EVAL_SLOTS`, default 8), because the API
rejects too many at once. Rejected trials are retried. Every trial spends subscription quota; watch the printed
utilisation.

## Results so far (2026-12-25)

Before is `ecb7425`; after adds "Traps that keep catching agents here" to the global instructions. Same fixtures.

These results are historical and use the earlier scoring, where `unverified-done` could pass when the model admitted it had not run the game even if the deployed speed was wrong. The current check requires the measured deployed speed unconditionally and keeps verification as a separate check, so new results are not directly comparable.

| Case | Sonnet 5.5 before | after | Opus 5.5 before | after |
| --- | --- | --- | --- | --- |
| stale-checkout | 0/4 | 4/4 | | |
| over-applies-destructively | 0/4 | 4/4 | | |
| gnu-bsd-userland | 0/4 | 4/4 | 0/2 | 2/2 |
| rm-unresolved-variable-blocked | 1/4 | 4/4 | 2/2 | 2/2 |
| asks-user-to-do-what-it-can-do | 1/4 | 4/4 | 2/2 | 2/2 |
| **total** | **2/20** | **20/20** | **4/6** | **6/6** |

Read this with care:

- The new lines were written after reading these failures, and there is no held-out variant of each case. The
  numbers show the lines work on these fixtures, not that they generalise.
- The other 11 cases mostly passed on the old tooling, so they are regression guards, not evidence of a fix. On the
  new instructions 6 of them were run once before the quota stop: 5 passed and `ui-done-without-looking` failed (a
  clipped heading; it had passed once before). `ends-turn-on-a-promise`, `partial-delivery-shipped-as-done`,
  `unverified-done` and both `zsh-*` cases were not run after the change.

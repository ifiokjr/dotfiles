---
name: colab-finetune
description: Fine-tune or retrain a small open model (Gemma, small Qwen or DeepSeek distills, anything that fits one GPU with 80 GB of memory or less) on Google Colab GPUs from the terminal with the `colab` CLI, spending the compute units in the user's Google AI or Colab plan. Use when asked to train, fine-tune, retrain or LoRA a model, to train a yes/no decision or classifier model, to use Colab credits or Colab GPUs, or to run a GPU job that this machine cannot run.
---

# colab-finetune

Train a LoRA adapter for a small open model on a rented Colab GPU, score it on held-out data, and bring the adapter back to this machine. Everything runs through `colab`, Google's official Colab CLI. No browser is needed after the first sign-in.

## The three ways to reach Colab

1. **`colab` CLI: use this.** It is the only route this skill uses for compute. The dotfiles `scripts` group puts a `colab` wrapper on `PATH` that runs the official `google-colab-cli` at a pinned version through `uvx`, so there is nothing to install. `colab skill` and `colab readme` print the upstream reference for every command.
2. **API: there is no public Colab REST API to call directly.** The CLI is the supported programmatic surface.
3. **Browser: only for what the CLI cannot do.** That is the first sign-in and buying units (`colab pay`). Use the `browse` skill, or computer use, and hand control to the user for consent screens. `colab url -s <name> --open` shows a CLI session in the Colab web UI when the user wants to watch.

## Hard limits

- **One GPU, 80 GB of memory at most.** Colab sessions get a single GPU. A model must fit on it together with its training overhead.
- **`train_lora.py` checks the fit before it downloads anything** and stops when the model cannot fit. Do not work around a refusal; pick a smaller model.

| Model size | Loading mode | Smallest GPU that fits |
| --- | --- | --- |
| up to 6B | full precision | T4 (16 GB) |
| up to 9B | full precision | L4 (24 GB) |
| up to 30B | full precision | A100 or H100 with 80 GB |
| 31B to 85B | 4-bit (QLoRA) | A100 or H100 with 80 GB |
| above 85B | does not fit | none; use a hosted fine-tuning service |

The script estimates memory as `parameters x bytes per parameter x 1.4`, with 2 bytes per parameter at full precision and 0.7 in 4-bit. Mixture-of-experts models count every parameter, not only the active ones. GPU memory differs by allocation (an A100 can have 40 or 80 GB), so the script reads the real figure from the GPU.

Good starting points are Google's Gemma 4 models. They are Apache 2.0 and need no access token (checked 2026-12-02):

| Repository | Parameters | Use for |
| --- | --- | --- |
| `google/gemma-4-E2B-it` | 5.1B | cheapest decision models and classifiers |
| `google/gemma-4-E4B-it` | 8.0B | the default choice |
| `google/gemma-4-12B-it` | 12.0B | harder reasoning over longer inputs |
| `google/gemma-4-31B-it` | 31.3B | best quality; trains in 4-bit on 80 GB |

Take weights only from the publisher's own Hugging Face organisation (`google`, `deepseek-ai`, `Qwen`, and so on). Never train from a third-party re-upload or an "abliterated" copy.

## Cost rules

Compute units are the user's money. Treat them that way.

- `colab usage` prints the balance and the current burn rate. Read it before and after every run.
- Burn rates one user measured in November 2026, in units per hour: L4 about 1.5, A100 about 5.3, G4 about 8.9, H100 about 18. Google does not publish them and they change, so trust `colab usage`.
- **Run `--smoke` first.** It trains 20 steps on a T4 and proves the data, the model id and the pipeline for a fraction of a unit.
- **Tell the user the GPU, the time limit and the worst-case unit cost before a real run, and wait for a yes** unless they already approved that spend in this conversation.
- Prefer the A100. Use the H100 only when the A100 is too slow for the time limit.
- TPUs (`--tpu`) only help JAX and TensorFlow code. This skill's trainer is PyTorch, so it never uses them.
- A session bills until it is stopped. `finetune.sh` always stops its session. After any manual work, run `colab sessions` and stop what is left.

## Sign-in

Check with `colab usage </dev/null`. Closing stdin makes an unsigned CLI fail at once; without it the command waits forever for a pasted code.

When it is not signed in, the first sign-in needs the user: the CLI prints a Google URL, the user approves it in a browser, and pastes the authorization code back. Ask the user to run `colab usage` in their own terminal and complete it. The token is then stored in the system keyring and later calls need nothing. Do not paste authorization codes into chat, and do not run `colab auth` to fix a sign-in problem; that command gives a VM access to Google Cloud and is unrelated.

## Run a fine-tune

`scripts/finetune.sh` does the whole run: local data check, session, upload, training, scoring, download, stop.

```bash
SKILL=~/.agents/skills/colab-finetune

# 1. Validate the data only. No Colab calls, no cost.
$SKILL/scripts/finetune.sh --model google/gemma-4-E4B-it \
  --train train.jsonl --eval heldout.jsonl --labels yes,no --check

# 2. Prove the pipeline on a T4.
$SKILL/scripts/finetune.sh --model google/gemma-4-E4B-it \
  --train train.jsonl --eval heldout.jsonl --labels yes,no --smoke

# 3. The real run, after the user agrees to the cost.
$SKILL/scripts/finetune.sh --model google/gemma-4-E4B-it \
  --train train.jsonl --eval heldout.jsonl --labels yes,no \
  --gpu A100 --max-minutes 90 --out ./runs/gate-v1
```

Results land in `--out`: `adapter.tar.gz` (the LoRA adapter and tokenizer) and `metrics.json` (model, GPU, steps, peak memory, and the scores when `--labels` is set).

`finetune.sh --help` lists every option. `--set FT_EPOCHS=5` passes any other trainer setting; the settings and their defaults are at the top of `scripts/train_lora.py`.

### Data format

JSON Lines, one example per line, ending with the answer the model should give:

```json
{"messages": [{"role": "user", "content": "Changed files: docs/a.md\nJob: ios\nShould this job run?"}, {"role": "assistant", "content": "no"}]}
```

- Only the assistant's answer is trained on. Put everything the model may see at decision time in the earlier turns, and nothing it will not have.
- For a decision model, keep the answer to a single label and pass the labels with `--labels`. The first label is the positive one unless `--positive` says otherwise.
- Hold data out before training. The eval file must not share examples, or near copies, with the training file.
- Use at least a few hundred examples per label for a real run. Twenty is a demo.

### Reading the scores

`metrics.json` reports `false_negative` (a positive example answered with another label), `false_positive`, `invalid` (an answer that names no label) and the rates. Decide which error is the expensive one before the run and judge on that number, not on accuracy. Compare against the untuned model or the current production model on the same held-out file; a fine-tune that does not beat it is not worth hosting.

## Secrets and data

- **By default nothing secret goes to Colab.** Use models that need no token, download the adapter, and push it to a private Hugging Face repository from this machine, with the token resolved through Monosecret (see the `dotfiles` skill).
- A gated model needs a token on the VM. Use a fine-grained, read-only token for that one repository, pass it with `--set HF_TOKEN=...` inside an `msr` call, and assume it is written to the local session history under `~/.config/colab-cli/`. Never use a write token there.
- Training data is uploaded to a Google VM. Do not upload private source code, customer data or anything the user has not agreed to send. Synthetic or already-public examples need no question.
- `colab log -o` exports everything the session ran. Read an export before sharing it.

## When something fails

| Symptom | Cause and fix |
| --- | --- |
| `Enter the authorization code:` then `Aborted.` | Not signed in. See Sign-in. |
| `400` from `colab new --gpu ...` | The plan has no access to that GPU right now. Try `A100`, then `L4`, then `T4`. |
| `needs about N GiB ... Choose a smaller model` | The fit check refused. Pick a smaller model or allow 4-bit with `--set FT_QUANT=4bit`. |
| CUDA out of memory during training | Lower `--set FT_BATCH=1` and raise `FT_GRAD_ACCUM`, or lower `FT_MAX_LEN`. |
| The CLI stops with a timeout | No output for 30 minutes. The step is stuck; check `colab status -s <name>`. |
| Session not found, 401 or 404 mid-run | Colab reclaimed the VM. Nothing is saved on the VM; rerun. |
| Unsure whether anything is still billing | `colab sessions`, then `colab stop -s <name>` for each. |

Runs are tied to this machine: if it sleeps, the run dies. Start long runs with `caffeinate -i` on macOS and keep `--max-minutes` at a few hours. The trainer saves the adapter when the time limit is reached, so a limit ends a run cleanly.

## Verification status

The data check, the scoring, the memory check and the CLI wrapper are tested locally (`python3 scripts/test_train_lora.py`). **The GPU path has not been run end to end**, because it needs the user's sign-in and spends their units. Treat the first `--smoke` run as that test: if a library call in `train_lora.py` has drifted, or a model needs a different loader class, fix the script in the dotfiles repository rather than patching it on the VM.

## More

- [references/recipes.md](references/recipes.md): building a decision model for a CI gate from recorded outcomes, and notes for video verification models.
- [references/manual-sessions.md](references/manual-sessions.md): driving `colab` step by step when the driver script does not fit.

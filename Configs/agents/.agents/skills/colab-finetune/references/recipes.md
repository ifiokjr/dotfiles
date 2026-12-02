# Recipes

## A decision model for a CI gate

Goal: a small model that answers "must this CI job run for this change?" with `yes` or `no`, cheaply enough to call on every push.

### Where the labels come from

Recorded outcomes are the only trustworthy labels. A gate that records each decision and then learns which skipped jobs later failed (monochange's ledger does this with `would_run` and `ci verify`) produces them for free:

| Recorded outcome | Label |
| --- | --- |
| The job ran and failed because of the change | `yes` |
| The job was skipped and a later run of it failed on the same change | `yes` |
| The job ran and passed, and the change touched nothing it builds or tests | `no` |
| The job ran and passed, and the change touched code it builds | leave out, or `yes` |

A passing run does not prove the job was unnecessary: it may have passed because the change was correct. Label those `yes` when the gate must be safe, or leave them out. Never label them `no`.

A larger model can label synthetic changes to grow a small set. Keep those rows marked, and keep them out of the held-out file, which must hold recorded outcomes only.

### The prompt

Put exactly what the gate has at decision time in the user turn, and nothing else:

```json
{"messages": [{"role": "user", "content": "Changed files:\n- crates/core/src/lib.rs\nAffected packages: core\nJob: ios (builds ios_host, which depends on core)\nDependency check: run\nMust this job run?"}, {"role": "assistant", "content": "yes"}]}
```

File names only. Diffs made answers worse in monochange's 2026-12 evals, and they send source code to a third party.

### The bar

A wrongly skipped job is the expensive error, so `yes` is the positive label and the false-negative count is the number to judge on.

1. Split before training: by repository or by time, never at random across near-identical rows.
2. Record the current production model's scores on the held-out file.
3. Train, then compare. Ship only when the fine-tune has zero false negatives on the held-out file and fewer false positives than production.
4. Write down the number of positive examples next to "zero false negatives". Zero out of twelve means little.

```bash
SKILL=~/.agents/skills/colab-finetune
$SKILL/scripts/finetune.sh --model google/gemma-4-E4B-it \
  --train gate-train.jsonl --eval gate-heldout.jsonl \
  --labels yes,no --positive yes --gpu A100 --max-minutes 90
```

### Serving the adapter

Any host with an OpenAI-compatible HTTPS endpoint works. A dedicated endpoint that scales to zero costs nothing idle but takes 30 seconds or more to wake, which a CI gate must allow for in its timeout. Merge the adapter into the base model before serving when the host cannot load adapters.

## A video verification model (Verily)

Goal: given an uploaded video and a claimed action, answer whether the action happened. This recipe is a plan, not a tested path.

- `train_lora.py` trains on text only. Video needs a multimodal trainer: frames sampled from each clip, passed through the model's processor with the text. Write that as a second script next to `train_lora.py`; do not bend the text trainer.
- The Gemma 4 E2B, E4B and 12B repositories are tagged `any-to-any` on Hugging Face, and the 31B one `image-text-to-text`. Check the model card for which inputs each size accepts before choosing.
- Memory grows with frames. Start at 8 frames per clip on an A100 and read `peak_vram_gib` before raising it.
- Upload a clip only when its owner agreed to that. Prefer extracting frames locally and uploading the frames you train on.
- The same bar applies with the labels swapped in importance: decide whether a false "it happened" or a false "it did not happen" is the expensive error, and judge on that count.
- Videos and frames are large. `colab upload` moves one file at a time, so pack a dataset into a single archive and unpack it on the VM.

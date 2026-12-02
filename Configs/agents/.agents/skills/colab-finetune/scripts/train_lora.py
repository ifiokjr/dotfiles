"""LoRA fine-tune a causal language model on a Colab GPU and score it.

Runs inside a Colab kernel through `colab exec -f train_lora.py`. `colab exec`
forwards no arguments, so every setting comes from an FT_* environment variable
(set with `colab exec --env`). `finetune.sh` drives the whole run.

Data is JSON Lines. Each line is {"messages": [{"role": ..., "content": ...}]}
and must end with an assistant turn, which is the text the model learns.

Set FT_DRY_RUN=1 to validate the settings and data without a GPU, a download
or any training library. That mode also runs locally.
"""

import json
import os
import subprocess
import sys
import tarfile
import time
from dataclasses import dataclass

# LoRA keeps the frozen base weights on the GPU. These are bytes per parameter
# for the weights alone; the headroom factor covers activations, gradients for
# the adapter and the optimizer state at the default batch size.
BYTES_PER_PARAM = {"none": 2.0, "4bit": 0.7}
HEADROOM = 1.4
GIB = 1024**3


@dataclass(frozen=True)
class Settings:
    model: str
    train_path: str
    eval_path: str
    out_dir: str
    epochs: float
    max_steps: int
    max_samples: int
    max_minutes: float
    learning_rate: float
    rank: int
    batch_size: int
    grad_accum: int
    max_length: int
    quant: str
    max_vram_gb: float
    labels: tuple[str, ...]
    positive: str
    dry_run: bool


def read_settings(env: dict[str, str]) -> Settings:
    model = env.get("FT_MODEL", "").strip()
    if not model:
        raise SystemExit("FT_MODEL is required, for example google/gemma-4-E4B-it")

    quant = env.get("FT_QUANT", "auto")
    if quant not in ("auto", "none", "4bit"):
        raise SystemExit(f"FT_QUANT must be auto, none or 4bit, not {quant!r}")

    labels = tuple(
        label.strip().lower()
        for label in env.get("FT_LABELS", "").split(",")
        if label.strip()
    )
    positive = env.get("FT_POSITIVE", labels[0] if labels else "").strip().lower()
    if labels and positive not in labels:
        raise SystemExit(f"FT_POSITIVE {positive!r} is not one of FT_LABELS {labels}")

    return Settings(
        model=model,
        train_path=env.get("FT_TRAIN", "/content/ft/train.jsonl"),
        eval_path=env.get("FT_EVAL", ""),
        out_dir=env.get("FT_OUT", "/content/ft/out"),
        epochs=float(env.get("FT_EPOCHS", "3")),
        max_steps=int(env.get("FT_MAX_STEPS", "-1")),
        max_samples=int(env.get("FT_MAX_SAMPLES", "0")),
        max_minutes=float(env.get("FT_MAX_MINUTES", "120")),
        learning_rate=float(env.get("FT_LR", "2e-4")),
        rank=int(env.get("FT_RANK", "16")),
        batch_size=int(env.get("FT_BATCH", "4")),
        grad_accum=int(env.get("FT_GRAD_ACCUM", "4")),
        max_length=int(env.get("FT_MAX_LEN", "2048")),
        quant=quant,
        max_vram_gb=float(env.get("FT_MAX_VRAM_GB", "80")),
        labels=labels,
        positive=positive,
        dry_run=env.get("FT_DRY_RUN", "") == "1",
    )


def load_examples(path: str, labels: tuple[str, ...], limit: int) -> list[dict]:
    """Read and validate a JSON Lines chat dataset, failing on the first bad line."""
    examples = []
    with open(path, encoding="utf-8") as handle:
        for number, line in enumerate(handle, start=1):
            if not line.strip():
                continue
            where = f"{path}:{number}"
            try:
                record = json.loads(line)
            except json.JSONDecodeError as error:
                raise SystemExit(f"{where}: not valid JSON ({error})") from error

            messages = record.get("messages") if isinstance(record, dict) else None
            if not isinstance(messages, list) or len(messages) < 2:
                raise SystemExit(f"{where}: needs a 'messages' list with at least two turns")
            for message in messages:
                if (
                    not isinstance(message, dict)
                    or not isinstance(message.get("role"), str)
                    or not isinstance(message.get("content"), str)
                ):
                    raise SystemExit(f"{where}: every message needs string 'role' and 'content'")
            if messages[-1]["role"] != "assistant":
                raise SystemExit(f"{where}: the last message must be the assistant's answer")
            if labels and normalise(messages[-1]["content"]) not in labels:
                raise SystemExit(
                    f"{where}: answer {messages[-1]['content']!r} is not one of {labels}"
                )

            examples.append({"messages": messages})
            if limit and len(examples) >= limit:
                break

    if not examples:
        raise SystemExit(f"{path}: no examples found")
    return examples


def normalise(text: str) -> str:
    return text.strip().strip(".!\"'`").lower()


def match_label(generated: str, labels: tuple[str, ...]) -> str | None:
    """Map generated text to a label, or None when it names no label.

    The text must start with the label and the label must end there, so "no"
    matches "No." and "no, the docs job is unaffected" but not "notable".
    Longer labels are tried first so that "no" cannot shadow "no-op".
    """
    text = generated.strip().strip("\"'`").lower()
    for label in sorted(labels, key=len, reverse=True):
        if not text.startswith(label):
            continue
        rest = text[len(label):]
        if not rest or not (rest[0].isalnum() or rest[0] in "-_"):
            return label
    return None


def score_decisions(
    gold: list[str], predicted: list[str | None], positive: str
) -> dict[str, float | int]:
    """Score a labelled decision task around its positive label.

    A false negative is a positive example answered with another label. An
    answer that names no label is counted as `invalid` rather than as either
    error, because a caller should treat it as "no verdict", not as a decision.
    """
    counts = {
        "true_positive": 0,
        "false_negative": 0,
        "true_negative": 0,
        "false_positive": 0,
        "invalid": 0,
    }
    correct = 0
    for want, got in zip(gold, predicted, strict=True):
        if got is None:
            counts["invalid"] += 1
            continue
        if got == want:
            correct += 1
        if want == positive:
            counts["true_positive" if got == positive else "false_negative"] += 1
        else:
            counts["false_positive" if got == positive else "true_negative"] += 1

    total = len(gold)
    positives = counts["true_positive"] + counts["false_negative"]
    negatives = counts["true_negative"] + counts["false_positive"]
    return {
        **counts,
        "total": total,
        "accuracy": correct / total if total else 0.0,
        "false_negative_rate": counts["false_negative"] / positives if positives else 0.0,
        "false_positive_rate": counts["false_positive"] / negatives if negatives else 0.0,
    }


def choose_quantisation(parameters: int | None, vram_gb: float, requested: str) -> str:
    """Pick the lightest loading mode that fits, or stop before downloading."""
    if parameters is None:
        mode = "4bit" if requested == "auto" else requested
        print(f"[ft] parameter count unknown; loading with quant={mode} without a size check")
        return mode

    def need_gb(mode: str) -> float:
        return parameters * BYTES_PER_PARAM[mode] * HEADROOM / GIB

    candidates = ("none", "4bit") if requested == "auto" else (requested,)
    for mode in candidates:
        if need_gb(mode) <= vram_gb:
            print(
                f"[ft] {parameters / 1e9:.1f}B parameters, quant={mode}: "
                f"about {need_gb(mode):.0f} GiB of {vram_gb:.0f} GiB"
            )
            return mode

    raise SystemExit(
        f"{parameters / 1e9:.1f}B parameters needs about {need_gb(candidates[-1]):.0f} GiB "
        f"with quant={candidates[-1]}, but the limit is {vram_gb:.0f} GiB. "
        "Choose a smaller model."
    )


def parameter_count(model: str) -> int | None:
    from huggingface_hub import model_info

    try:
        info = model_info(model)
    except Exception as error:  # noqa: BLE001 - any hub failure means "unknown size"
        print(f"[ft] could not read model info for {model}: {error}")
        return None
    return info.safetensors.total if info.safetensors else None


def train(settings: Settings, train_rows: list[dict], eval_rows: list[dict]) -> None:
    # The kernel image ships torch and transformers; these four are not all
    # present, and bitsandbytes needs a recent build for current GPUs.
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "-q", "-U",
         "peft", "trl", "datasets", "bitsandbytes>=0.46.1"],
        check=True,
    )

    import torch
    from datasets import Dataset
    from peft import LoraConfig, get_peft_model
    from transformers import (
        AutoModelForCausalLM,
        AutoTokenizer,
        BitsAndBytesConfig,
        TrainerCallback,
    )
    from trl import SFTConfig, SFTTrainer

    if not torch.cuda.is_available():
        raise SystemExit("No GPU in this runtime. Create the session with --gpu.")

    gpu_gb = torch.cuda.get_device_properties(0).total_memory / GIB
    vram_gb = min(gpu_gb, settings.max_vram_gb)
    print(f"[ft] GPU: {torch.cuda.get_device_name(0)}, {gpu_gb:.0f} GiB")
    quant = choose_quantisation(parameter_count(settings.model), vram_gb, settings.quant)

    tokenizer = AutoTokenizer.from_pretrained(settings.model)
    model = AutoModelForCausalLM.from_pretrained(
        settings.model,
        dtype=torch.bfloat16,
        device_map="auto",
        quantization_config=(
            BitsAndBytesConfig(
                load_in_4bit=True,
                bnb_4bit_quant_type="nf4",
                bnb_4bit_compute_dtype=torch.bfloat16,
            )
            if quant == "4bit"
            else None
        ),
    )
    model = get_peft_model(
        model,
        LoraConfig(
            r=settings.rank,
            lora_alpha=settings.rank * 2,
            target_modules="all-linear",
            task_type="CAUSAL_LM",
        ),
    )
    if quant == "4bit":
        # Gradients must reach the adapter through the frozen 4-bit base.
        model.enable_input_require_grads()
    model.print_trainable_parameters()

    class StopAfter(TrainerCallback):
        """End training cleanly at the time budget so the adapter is still saved."""

        def __init__(self, minutes: float) -> None:
            self.deadline = time.monotonic() + minutes * 60

        def on_step_end(self, args, state, control, **kwargs):
            if time.monotonic() >= self.deadline:
                print(f"[ft] time budget reached at step {state.global_step}; stopping")
                control.should_training_stop = True

    trainer = SFTTrainer(
        model=model,
        train_dataset=Dataset.from_list(train_rows),
        processing_class=tokenizer,
        callbacks=[StopAfter(settings.max_minutes)],
        args=SFTConfig(
            output_dir=os.path.join(settings.out_dir, "checkpoints"),
            num_train_epochs=settings.epochs,
            max_steps=settings.max_steps,
            per_device_train_batch_size=settings.batch_size,
            gradient_accumulation_steps=settings.grad_accum,
            learning_rate=settings.learning_rate,
            max_length=settings.max_length,
            assistant_only_loss=True,
            logging_steps=10,
            save_strategy="no",
            report_to="none",
        ),
    )
    trainer.train()

    adapter_dir = os.path.join(settings.out_dir, "adapter")
    trainer.model.save_pretrained(adapter_dir)
    tokenizer.save_pretrained(adapter_dir)

    metrics: dict[str, object] = {
        "model": settings.model,
        "quant": quant,
        "gpu": torch.cuda.get_device_name(0),
        "train_examples": len(train_rows),
        "steps": trainer.state.global_step,
        "peak_vram_gib": round(torch.cuda.max_memory_allocated() / GIB, 1),
    }
    if eval_rows and settings.labels:
        metrics["eval"] = evaluate(settings, trainer.model, tokenizer, eval_rows)
    elif eval_rows:
        print("[ft] FT_LABELS is unset, so the eval file was validated but not scored")

    with open(os.path.join(settings.out_dir, "metrics.json"), "w", encoding="utf-8") as handle:
        json.dump(metrics, handle, indent=2)
    # `colab download` moves one file at a time, so ship the adapter as one.
    with tarfile.open(os.path.join(settings.out_dir, "adapter.tar.gz"), "w:gz") as archive:
        archive.add(adapter_dir, arcname="adapter")
    print("[ft] metrics:", json.dumps(metrics))
    print(f"[ft] wrote {settings.out_dir}/adapter.tar.gz and metrics.json")


def evaluate(settings: Settings, model, tokenizer, rows: list[dict]) -> dict:
    import torch

    model.eval()
    gold, predicted = [], []
    for index, row in enumerate(rows, start=1):
        prompt = tokenizer.apply_chat_template(
            row["messages"][:-1], tokenize=False, add_generation_prompt=True
        )
        inputs = tokenizer(prompt, return_tensors="pt").to(model.device)
        with torch.no_grad():
            output = model.generate(
                **inputs,
                max_new_tokens=8,
                do_sample=False,
                pad_token_id=tokenizer.pad_token_id,
            )
        text = tokenizer.decode(
            output[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True
        )
        gold.append(normalise(row["messages"][-1]["content"]))
        predicted.append(match_label(text, settings.labels))
        if index % 25 == 0:
            print(f"[ft] evaluated {index}/{len(rows)}")
    return score_decisions(gold, predicted, settings.positive)


def main() -> None:
    settings = read_settings(dict(os.environ))
    train_rows = load_examples(settings.train_path, settings.labels, settings.max_samples)
    eval_rows = (
        load_examples(settings.eval_path, settings.labels, 0) if settings.eval_path else []
    )
    print(f"[ft] {len(train_rows)} training and {len(eval_rows)} eval examples are valid")

    if settings.dry_run:
        print("[ft] dry run: settings and data are valid; nothing was trained")
        return

    os.makedirs(settings.out_dir, exist_ok=True)
    train(settings, train_rows, eval_rows)


if __name__ == "__main__":
    main()

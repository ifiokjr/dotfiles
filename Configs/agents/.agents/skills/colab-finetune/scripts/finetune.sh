#!/usr/bin/env bash
# finetune.sh - run one LoRA fine-tune on a Colab GPU and bring the results home.
#
# Creates a Colab session, uploads the data, runs train_lora.py on the VM,
# downloads adapter.tar.gz and metrics.json, and always stops the session, also
# when a step fails or the run is interrupted. A session left running keeps
# spending compute units.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TRAINER="$SCRIPT_DIR/train_lora.py"
REMOTE_DIR="/content/ft"

usage() {
	cat <<'EOF'
Usage: finetune.sh --model ID --train FILE [options]

Required:
  --model ID          Hugging Face model id, e.g. google/gemma-4-E4B-it
  --train FILE        Training data, JSON Lines of {"messages": [...]}

Options:
  --eval FILE         Held-out data in the same format, scored after training
  --labels A,B        Allowed answers; turns on scoring (first is --positive)
  --positive A        Label whose misses count as false negatives
  --gpu NAME          T4, L4, G4, A100 or H100 (default: A100)
  --max-minutes N     Stop training cleanly after N minutes (default: 120)
  --out DIR           Local directory for results (default: ./colab-ft-<name>)
  --name NAME         Session name (default: ft-<time>)
  --set KEY=VALUE     Extra FT_* setting for train_lora.py; repeatable
  --smoke             Cheap pipeline check: T4, 64 examples, 20 steps
  --keep              Leave the session running afterwards (it keeps billing)
  --check             Validate the data locally and exit; no Colab calls
EOF
}

die() {
	echo "finetune.sh: $*" >&2
	exit 1
}

model="" train="" eval_file="" labels="" positive="" out="" name=""
gpu="A100" max_minutes="120" smoke=0 keep=0 check=0
extra=()

while [ $# -gt 0 ]; do
	case "$1" in
	--model) model="${2:?}" && shift 2 ;;
	--train) train="${2:?}" && shift 2 ;;
	--eval) eval_file="${2:?}" && shift 2 ;;
	--labels) labels="${2:?}" && shift 2 ;;
	--positive) positive="${2:?}" && shift 2 ;;
	--gpu) gpu="${2:?}" && shift 2 ;;
	--max-minutes) max_minutes="${2:?}" && shift 2 ;;
	--out) out="${2:?}" && shift 2 ;;
	--name) name="${2:?}" && shift 2 ;;
	--set) extra+=("${2:?}") && shift 2 ;;
	--smoke) smoke=1 && shift ;;
	--keep) keep=1 && shift ;;
	--check) check=1 && shift ;;
	-h | --help) usage && exit 0 ;;
	*) usage >&2 && die "unknown option: $1" ;;
	esac
done

[ -n "$model" ] || die "--model is required"
[ -f "$train" ] || die "--train file not found: $train"
[ -z "$eval_file" ] || [ -f "$eval_file" ] || die "--eval file not found: $eval_file"

# `colab new` silently turns an unknown GPU name into an A100, the most
# expensive mistake available, so reject anything it does not list.
case "$gpu" in
T4 | L4 | G4 | A100 | H100) ;;
*) die "--gpu must be one of T4, L4, G4, A100, H100" ;;
esac

if [ "$smoke" -eq 1 ]; then
	gpu="T4"
	max_minutes="15"
	extra+=("FT_MAX_SAMPLES=64" "FT_MAX_STEPS=20")
fi

name="${name:-ft-$(date +%m%d-%H%M%S)}"
out="${out:-./colab-ft-$name}"

# Settings shared by the local check and the remote run. Paths differ.
settings=("FT_MODEL=$model" "FT_MAX_MINUTES=$max_minutes")
[ -z "$labels" ] || settings+=("FT_LABELS=$labels")
[ -z "$positive" ] || settings+=("FT_POSITIVE=$positive")
settings+=(${extra[@]+"${extra[@]}"})

echo "==> Checking the data locally"
env "${settings[@]}" FT_DRY_RUN=1 FT_TRAIN="$train" FT_EVAL="$eval_file" \
	python3 "$TRAINER"
[ "$check" -eq 0 ] || exit 0

command -v colab >/dev/null 2>&1 || die "colab is not on PATH; deploy the dotfiles scripts group"

# With no saved login the CLI prompts for an authorization code. Closing stdin
# makes that fail at once instead of hanging an agent.
echo "==> Checking the Colab login and compute-unit balance"
if ! usage_before="$(colab usage </dev/null 2>&1)" || ! grep -qi "balance" <<<"$usage_before"; then
	die "not signed in to Colab. Ask the user to run 'colab usage' in a terminal once and complete the sign-in."
fi
echo "$usage_before"

stop_session() {
	if [ "$keep" -eq 1 ]; then
		echo "==> --keep: session $name is still running and billing. Stop it with: colab stop -s $name"
		return
	fi
	echo "==> Stopping session $name"
	colab stop -s "$name" </dev/null ||
		echo "finetune.sh: could not stop $name; run 'colab sessions' and stop it by hand" >&2
}

echo "==> Creating session $name on $gpu"
colab new -s "$name" --gpu "$gpu" </dev/null
trap stop_session EXIT

echo "import os; os.makedirs('$REMOTE_DIR/out', exist_ok=True)" | colab exec -s "$name"

echo "==> Uploading data"
colab upload -s "$name" "$train" "$REMOTE_DIR/train.jsonl" </dev/null
remote=("FT_TRAIN=$REMOTE_DIR/train.jsonl" "FT_OUT=$REMOTE_DIR/out")
if [ -n "$eval_file" ]; then
	colab upload -s "$name" "$eval_file" "$REMOTE_DIR/eval.jsonl" </dev/null
	remote+=("FT_EVAL=$REMOTE_DIR/eval.jsonl")
fi

env_flags=()
for pair in "${settings[@]}" "${remote[@]}"; do
	env_flags+=(--env "$pair")
done

# --timeout is an idle limit. Model downloads and evaluation can be quiet for
# minutes, so allow 30 minutes of silence before the CLI gives up.
echo "==> Training $model"
colab exec -s "$name" --timeout 1800 "${env_flags[@]}" -f "$TRAINER" </dev/null

echo "==> Downloading results to $out"
mkdir -p "$out"
colab download -s "$name" "$REMOTE_DIR/out/metrics.json" "$out/metrics.json" </dev/null
colab download -s "$name" "$REMOTE_DIR/out/adapter.tar.gz" "$out/adapter.tar.gz" </dev/null

echo "==> Done. Results:"
cat "$out/metrics.json"
echo
echo "==> Balance after the run (the session stops next)"
colab usage </dev/null || true

# Driving `colab` by hand

Use this when `finetune.sh` does not fit: a different trainer, an evaluation-only run, or a debugging session. `colab skill` prints the upstream reference for every command and is the authority when this page and the installed CLI disagree.

## The model

- A session is a Jupyter kernel on a rented VM. `colab new` starts billing and `colab stop` ends it.
- Kernel state survives between `colab exec` calls in one session: imports, variables and loaded models stay.
- The working directory on the VM is `/content`. Use absolute paths.
- Always name sessions with `-s`. Add `</dev/null` to every call an agent makes, so a prompt fails instead of hanging.

## A session, step by step

```bash
colab usage </dev/null                                  # signed in? balance?
colab new -s job --gpu A100 </dev/null                  # billing starts
echo 'import torch; print(torch.cuda.get_device_name(0))' | colab exec -s job
colab upload -s job ./data.jsonl /content/data.jsonl </dev/null
colab install -s job peft trl </dev/null
colab exec -s job --timeout 1800 --env EPOCHS=3 -f ./my_script.py </dev/null
colab download -s job /content/out/result.json ./result.json </dev/null
colab stop -s job </dev/null                            # billing stops
colab sessions </dev/null                               # confirm nothing is left
```

## Facts that are easy to get wrong

- `colab exec -f script.py` sends the local file to the kernel. It forwards no arguments; pass settings with `--env KEY=VALUE`.
- `colab run script.py arg1 arg2` does forward arguments, on a fresh VM that it stops afterwards. It cannot upload files first, so the script must fetch its own data.
- `--timeout` on `exec` and `run` is an idle limit in seconds, 30 by default. A step that prints nothing for longer is killed. Use `--timeout 1800` for training, and make long steps print progress.
- An unknown `--gpu` value becomes an A100 without warning. Use exactly `T4`, `L4`, `G4`, `A100` or `H100`.
- A `400` from `colab new` means the plan cannot get that GPU now. Try a smaller one.
- `colab download` and `colab upload` move single files. Pack directories with `tar` first.
- `colab repl`, bare `colab ssh`, `colab auth` and `colab drivemount` need a person at a terminal. Do not run them from an agent.
- A shell command on the VM: `echo '!nvidia-smi' | colab exec -s job`. Keep untrusted text out of `!` lines.
- `colab log -s job -o run.ipynb` exports the session as a notebook. Assume it includes every value passed with `--env`.

## Updating the pinned CLI

The wrapper at `Configs/scripts/.local/bin/colab` in the dotfiles repository pins the version and a dependency cut-off date. Change both there, through a pull request, and rerun `colab version` and `python3 scripts/test_train_lora.py`.

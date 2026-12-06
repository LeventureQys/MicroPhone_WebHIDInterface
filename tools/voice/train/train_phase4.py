"""Train the frozen phase-four candidate. Re-run the same entry point to resume."""
import argparse
import hashlib
import json
import math
import mmap
import os
import sys
import time
from array import array
from contextlib import ExitStack
from datetime import datetime
from pathlib import Path

import qlora

VOICE = qlora.VOICE_DIR
REVISION = "c5cae8dc7bfa901a"
DATA = VOICE / "语料补充计划" / "四期修订" / "版本" / REVISION
M4 = VOICE / "train/out/m001-listening-m4"
RUN = VOICE / "train/out" / f"m001-phase4-{REVISION}"
CHECKPOINT_FILES = ("trainer_state.json", "adapter_model.safetensors", "optimizer.pt",
                    "scheduler.pt", "rng_state.pth")
sys.path.insert(0, str(VOICE))
from llm import full_snapshot_line, load_whitelist


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def save_json(path, obj):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def corpus_rows(manifest, split):
    count = manifest["counts"][split]
    return count["rows"] if isinstance(count, dict) else count


def validate_corpus(data, manifest):
    verification = read_json(data / "复验结果.json")
    if manifest["version"] == REVISION or data == DATA:
        if not verification.get("machinePass"):
            raise ValueError("Missing corpus execution verification")
    elif (manifest.get("trainingReady") is not True or verification.get("errors") != {} or
          verification.get("counts") != manifest["counts"] or
          verification.get("idCount") != sum(manifest["counts"].values()) or
          verification.get("candidateManifestSHA256") != manifest.get("candidateManifestSHA256") or
          sha256(data / "复验结果.json") != manifest["files"]["复验结果.json"] or
          sha256(data / "长度复核.json") != manifest["files"]["长度复核.json"]):
        raise ValueError("The selected corpus has no matching passing verification")


def lock_run(lock):
    if os.name == "nt":
        import msvcrt

        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def checkpoint_files(path):
    return {name: (path / name).stat().st_size for name in CHECKPOINT_FILES if (path / name).is_file()}


def complete_checkpoint(path, legacy):
    files = checkpoint_files(path)
    if len(files) != len(CHECKPOINT_FILES) or not all(files.values()):
        return False
    try:
        return legacy or read_json(path / "checkpoint-ready.json") == files
    except (OSError, ValueError):
        return False


class FrozenSamples:
    def __init__(self, path, expected_hash, count, make_sample, stack):
        stream = stack.enter_context(path.open("rb"))
        self.file = stack.enter_context(mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ))
        if hashlib.sha256(self.file).hexdigest() != expected_hash:
            raise ValueError(f"SHA-256 mismatch: {path}")
        self.make_sample = make_sample
        self.offsets = array("Q", [0])
        while self.file.readline():
            self.offsets.append(self.file.tell())
        if len(self) != count:
            raise ValueError(f"Expected {count} rows, found {len(self)} in {path}")

    def __len__(self):
        return len(self.offsets) - 1

    def __getitem__(self, index):
        if isinstance(index, slice):
            return [self[i] for i in range(*index.indices(len(self)))]
        if not 0 <= index < len(self):
            raise IndexError(index)
        row = json.loads(self.file[self.offsets[index]:self.offsets[index + 1]])
        return self.make_sample(row)


def train(stack, data=DATA, run=RUN, batch_size=1, gradient_checkpointing=True, benchmark_steps=None):
    import torch
    from transformers import Qwen3ForCausalLM, TrainerCallback

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise RuntimeError("Phase-four training requires a CUDA GPU with BF16 support.")

    sys.path.insert(0, str(M4))
    # The pinned M4 helper resolves its historical Windows Node path on import.
    added_profile = "USERPROFILE" not in os.environ
    os.environ.setdefault("USERPROFILE", str(Path.home()))
    try:
        from train_suffix import suffix_forward, verify
    finally:
        if added_profile:
            del os.environ["USERPROFILE"]

    manifest = read_json(data / "manifest.json")
    validate_corpus(data, manifest)
    lengths = read_json(data / "长度复核.json")
    cfg = qlora.load_config(M4 / "config.json")
    grad_accum = 4 // batch_size
    train_rows, dev_rows = (corpus_rows(manifest, split) for split in ("train", "dev"))
    if train_rows % 4 or cfg["train"]["epochs"] != 1:
        raise ValueError("Expected one complete epoch and a corpus divisible by effective batch 4")
    steps = benchmark_steps or train_rows // 4
    cfg.update(initialAdapter=(M4 / "adapter").relative_to(qlora.REPO_ROOT).as_posix(),
               data=(data / "sft/train.jsonl").relative_to(qlora.REPO_ROOT).as_posix(),
               out=(run / "adapter").relative_to(qlora.REPO_ROOT).as_posix())
    if data != DATA or batch_size != 1 or not gradient_checkpointing:
        cfg["train"].update(batchSize=batch_size, gradAccum=grad_accum)
        cfg["runtime"].update(batchSize=batch_size, gradAccum=grad_accum,
                              gradientCheckpointing=gradient_checkpointing)
    base = qlora.resolve_path(cfg["base"])
    hashes = {
        "systemPrompt": sha256(VOICE / "prompts/system.zh.txt"),
        "tokenizer": sha256(base / "tokenizer.json"),
        "parentAdapter": sha256(M4 / "adapter/adapter_model.safetensors"),
        "parentConfig": sha256(M4 / "adapter/adapter_config.json"),
        "train": manifest["files"]["sft/train.jsonl"],
        "dev": manifest["files"]["sft/holdout.jsonl"],
        "baseWeights": {p.name: sha256(p) for p in sorted(base.glob("*.safetensors"))},
        "baseConfig": sha256(base / "config.json"),
        "tokenizerConfig": sha256(base / "tokenizer_config.json"),
        "snapshotCode": sha256(VOICE / "llm.py"),
        "whitelist": sha256(VOICE / "schema/targets.json"),
        "trainer": sha256(Path(qlora.__file__)),
        "suffixForward": sha256(M4 / "train_suffix.py"),
    }
    if (hashes["systemPrompt"] != lengths["prodPromptSHA256"]
            or hashes["tokenizer"] != lengths["tokenizerSHA256"]
            or hashes["parentAdapter"] != "76afbe617226009ddb8dd085cb34bc57b75ee626899a21c4949e9e5bb33ca1c4"):
        raise ValueError("The parent, tokenizer or production prompt differs from the verified inputs")
    record = dict(revision=REVISION if data == DATA else manifest["version"],
                  inputs=hashes, config=cfg, purpose="local candidate",
                  independentReviewCompleted=manifest["independentReviewCompleted"],
                  independentBlindAuthorship=manifest["independentBlindAuthorship"])
    if data != DATA or benchmark_steps:
        record.update(manifestSHA256=sha256(data / "manifest.json"), plannedSteps=steps,
                      entrypointSHA256=sha256(Path(__file__)), torchVersion=str(torch.__version__),
                      cudaVersion=torch.version.cuda, gpu=torch.cuda.get_device_name(),
                      purpose="throughput benchmark" if benchmark_steps else "local candidate")
    lineage = run / "lineage.json"
    if lineage.exists() and read_json(lineage) != record:
        raise ValueError("Training inputs changed since the previous launch")
    save_json(lineage, record)
    save_json(run / "config.json", cfg)
    allowed = load_whitelist(VOICE / "schema/targets.json").param_ids

    def datasets(tokenizer, system):
        encode, answer, eos = qlora.make_chat_encoders(tokenizer)
        limit = cfg["train"]["maxLen"]

        def sample(row):
            state = full_snapshot_line(row["state"], allowed, row["text"])
            result = qlora.build_sample(row, system, state, encode_prompt=encode,
                                        encode_answer=answer, end_of_turn=eos, max_len=limit + 1)
            if len(result["input_ids"]) > limit:
                raise ValueError(f"Sequence exceeds {limit} tokens: {row['id']}")
            return result

        return (FrozenSamples(data / "sft/train.jsonl", hashes["train"], train_rows, sample, stack),
                FrozenSamples(data / "sft/holdout.jsonl", hashes["dev"], dev_rows, sample, stack))

    verify()
    Qwen3ForCausalLM.forward = suffix_forward
    trainer, dev, _, dev_collator, counter, model, _, _ = qlora.build_trainer(
        cfg, None, [], [], batch_size=batch_size, grad_accum=grad_accum, run_steps=benchmark_steps,
        smoke=bool(benchmark_steps),
        dataset_factory=datasets,
    )
    # Keep unfiltered loss in logs so the existing NaN guard sees the actual value.
    trainer.args.logging_nan_inf_filter = False
    out = qlora.resolve_path(cfg["out"])
    checkpoints = sorted((p for p in out.glob("checkpoint-*") if p.name[11:].isdigit()),
                         key=lambda p: int(p.name[11:]), reverse=True)
    resume = next((p for p in checkpoints if complete_checkpoint(p, legacy=data == DATA)), None)
    log = stack.enter_context((run / "progress.jsonl").open("a", encoding="utf-8", buffering=1))
    started = time.monotonic()

    def event(kind, **fields):
        line = dict(time=datetime.now().astimezone().isoformat(timespec="seconds"),
                    event=kind, elapsedSeconds=round(time.monotonic() - started, 2), **fields)
        log.write(json.dumps(line, ensure_ascii=False, allow_nan=False) + "\n")

    class Evidence(TrainerCallback):
        def on_train_begin(self, args, state, control, **kwargs):
            if state.max_steps != steps:
                raise ValueError(f"Unexpected optimizer step budget {state.max_steps}")
            self.name, self.param = next((n, p) for n, p in model.named_parameters()
                                          if p.requires_grad and ".lora_B." in n)
            self.before = self.param.detach().float().cpu().clone()
            event("started", step=state.global_step, plannedSteps=state.max_steps, pid=os.getpid(),
                  gpu=torch.cuda.get_device_name(), trainableParameters=sum(
                      p.numel() for p in model.parameters() if p.requires_grad),
                  resume=str(resume) if resume else None)

        def on_step_end(self, args, state, control, **kwargs):
            if self.before is not None:
                diff = (self.param.detach().float().cpu() - self.before).abs().max().item()
                if not math.isfinite(diff):
                    raise ValueError("Non-finite adapter parameter")
                if diff > 0:
                    event("weight_update", step=state.global_step, parameter=self.name, maxAbsDelta=diff)
                    self.before = None
            if state.global_step == 3 and not benchmark_steps:
                control.should_save = True

        def on_log(self, args, state, control, logs=None, **kwargs):
            if logs and "loss" in logs:
                event("training", step=state.global_step, loss=logs["loss"],
                      gradNorm=logs.get("grad_norm"), lr=logs.get("learning_rate"),
                      inputTokensThisSession=counter["tokens"])

        def on_save(self, args, state, control, **kwargs):
            checkpoint = out / f"checkpoint-{state.global_step}"
            files = checkpoint_files(checkpoint)
            if len(files) != len(CHECKPOINT_FILES) or not all(files.values()):
                raise RuntimeError(f"Incomplete checkpoint: {checkpoint}")
            save_json(checkpoint / "checkpoint-ready.json", files)
            event("checkpoint", step=state.global_step)

    trainer.add_callback(Evidence())
    result = trainer.train(resume_from_checkpoint=str(resume) if resume else None)
    if trainer.state.global_step != steps:
        raise RuntimeError(f"Training stopped at step {trainer.state.global_step}")
    if benchmark_steps:
        metrics = dict(result.metrics, steps=steps, batchSize=batch_size, gradAccum=grad_accum,
                       gradientCheckpointing=gradient_checkpointing, tokens=counter["tokens"],
                       peakAllocatedMiB=round(torch.cuda.max_memory_allocated() / 2**20),
                       peakReservedMiB=round(torch.cuda.max_memory_reserved() / 2**20))
        save_json(run / "benchmark.json", metrics)
        event("benchmark_finished", **metrics)
        return
    model.save_pretrained(str(out))
    trainer.save_state()
    event("trained", step=trainer.state.global_step)
    dev_loss = qlora.evaluate_loss(model, dev, dev_collator, next(model.parameters()).device, batch_size=1)
    metrics = dict(result.metrics, steps=trainer.state.global_step, effectiveEpochs=1,
                   trainExamples=train_rows, evalExamples=len(dev), eval_loss=dev_loss,
                   initialAdapter=cfg["initialAdapter"], adapterSHA256=sha256(out / "adapter_model.safetensors"))
    save_json(out / "train_metrics.json", metrics)
    event("finished", step=trainer.state.global_step, devLoss=dev_loss)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=DATA, help="Frozen corpus version directory.")
    parser.add_argument("--batch-size", type=int, choices=(1, 2, 4), default=1)
    parser.add_argument("--no-gradient-checkpointing", action="store_true")
    parser.add_argument("--benchmark-steps", type=int, choices=range(3, 101), metavar="3..100",
                        help="Measure a short disposable run in a separate directory.")
    args = parser.parse_args()

    if sys.prefix == sys.base_prefix:
        print("Run the trainer from its dedicated virtual environment.", file=sys.stderr)
        return 1
    data = args.data.resolve()
    if not data.is_relative_to(qlora.REPO_ROOT):
        parser.error("--data must be a frozen version directory inside the repository")
    manifest = read_json(data / "manifest.json")
    version = manifest["version"]
    if not version or any(not (c.isalnum() or c in "-_") for c in version):
        parser.error("Invalid version in the corpus manifest")
    run = RUN if data == DATA else VOICE / "train/out" / f"m001-{version}"
    gradient_checkpointing = not args.no_gradient_checkpointing
    if args.benchmark_steps:
        mode = "checkpointing" if gradient_checkpointing else "no-checkpointing"
        run /= f"benchmark/batch-{args.batch_size}-{mode}-{args.benchmark_steps}"
    run.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        lock = stack.enter_context((run / "run.lock").open("a+b"))
        lock_run(lock)
        if (run / "adapter/train_metrics.json").exists():
            print("Training and dev evaluation have already finished.")
            return 0
        if args.benchmark_steps and (run / "benchmark.json").exists():
            print((run / "benchmark.json").read_text(encoding="utf-8"))
            return 0
        os.environ["QLORA_BASE_DTYPE"] = "bf16"
        train(stack, data, run, args.batch_size, gradient_checkpointing, args.benchmark_steps)
    return 0


if __name__ == "__main__":
    sys.exit(main())

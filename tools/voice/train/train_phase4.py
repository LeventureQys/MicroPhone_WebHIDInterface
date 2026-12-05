"""Train the frozen phase-four candidate. Re-run the same entry point to resume."""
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
sys.path.insert(0, str(VOICE))
from llm import full_snapshot_line, load_whitelist


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def save_json(path, obj):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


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


def train(stack):
    import torch
    from transformers import Qwen3ForCausalLM, TrainerCallback

    sys.path.insert(0, str(M4))
    from train_suffix import suffix_forward, verify

    manifest = read_json(DATA / "manifest.json")
    lengths = read_json(DATA / "长度复核.json")
    cfg = qlora.load_config(M4 / "config.json")
    cfg.update(initialAdapter=(M4 / "adapter").relative_to(qlora.REPO_ROOT).as_posix(),
               data=(DATA / "sft/train.jsonl").relative_to(qlora.REPO_ROOT).as_posix(),
               out=(RUN / "adapter").relative_to(qlora.REPO_ROOT).as_posix())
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
    if not read_json(DATA / "复验结果.json")["machinePass"]:
        raise ValueError("Missing corpus execution verification")
    record = dict(revision=REVISION, inputs=hashes, config=cfg, purpose="local candidate",
                  independentReviewCompleted=manifest["independentReviewCompleted"],
                  independentBlindAuthorship=manifest["independentBlindAuthorship"])
    lineage = RUN / "lineage.json"
    if lineage.exists() and read_json(lineage) != record:
        raise ValueError("Training inputs changed since the previous launch")
    save_json(lineage, record)
    save_json(RUN / "config.json", cfg)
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

        return (FrozenSamples(DATA / "sft/train.jsonl", hashes["train"], 120000, sample, stack),
                FrozenSamples(DATA / "sft/holdout.jsonl", hashes["dev"], 2400, sample, stack))

    verify()
    Qwen3ForCausalLM.forward = suffix_forward
    trainer, dev, _, dev_collator, counter, model, _, _ = qlora.build_trainer(
        cfg, None, [], [], batch_size=1, grad_accum=4, run_steps=None, smoke=False,
        dataset_factory=datasets,
    )
    # Keep unfiltered loss in logs so the existing NaN guard sees the actual value.
    trainer.args.logging_nan_inf_filter = False
    out = qlora.resolve_path(cfg["out"])
    required = ["trainer_state.json", "adapter_model.safetensors", "optimizer.pt",
                "scheduler.pt", "rng_state.pth"]
    checkpoints = sorted((p for p in out.glob("checkpoint-*") if p.name[11:].isdigit()),
                         key=lambda p: int(p.name[11:]), reverse=True)
    resume = next((p for p in checkpoints if all((p / f).is_file() for f in required)), None)
    log = stack.enter_context((RUN / "progress.jsonl").open("a", encoding="utf-8", buffering=1))
    started = time.monotonic()

    def event(kind, **fields):
        line = dict(time=datetime.now().astimezone().isoformat(timespec="seconds"),
                    event=kind, elapsedSeconds=round(time.monotonic() - started, 2), **fields)
        log.write(json.dumps(line, ensure_ascii=False, allow_nan=False) + "\n")

    class Evidence(TrainerCallback):
        def on_train_begin(self, args, state, control, **kwargs):
            if state.max_steps != 30000:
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
            if state.global_step == 3:
                control.should_save = True

        def on_log(self, args, state, control, logs=None, **kwargs):
            if logs and "loss" in logs:
                event("training", step=state.global_step, loss=logs["loss"],
                      gradNorm=logs.get("grad_norm"), lr=logs.get("learning_rate"),
                      inputTokensThisSession=counter["tokens"])

        def on_save(self, args, state, control, **kwargs):
            event("checkpoint", step=state.global_step)

    trainer.add_callback(Evidence())
    result = trainer.train(resume_from_checkpoint=str(resume) if resume else None)
    if trainer.state.global_step != 30000:
        raise RuntimeError(f"Training stopped at step {trainer.state.global_step}")
    model.save_pretrained(str(out))
    trainer.save_state()
    event("trained", step=trainer.state.global_step)
    dev_loss = qlora.evaluate_loss(model, dev, dev_collator, next(model.parameters()).device, batch_size=1)
    metrics = dict(result.metrics, steps=trainer.state.global_step, effectiveEpochs=1,
                   trainExamples=120000, evalExamples=len(dev), eval_loss=dev_loss,
                   initialAdapter=cfg["initialAdapter"], adapterSHA256=sha256(out / "adapter_model.safetensors"))
    save_json(out / "train_metrics.json", metrics)
    event("finished", step=trainer.state.global_step, devLoss=dev_loss)


def main():
    import msvcrt

    if qlora.check_train_venv():
        return 1
    RUN.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        lock = stack.enter_context((RUN / "run.lock").open("a+b"))
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        if (RUN / "adapter/train_metrics.json").exists():
            print("Training and dev evaluation have already finished.")
            return 0
        os.environ["QLORA_BASE_DTYPE"] = "bf16"
        train(stack)
    return 0


if __name__ == "__main__":
    sys.exit(main())

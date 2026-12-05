#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 训练运行目录准备（任务书 §七：M2 试训 / M3 正式）。

做三件事，全部幂等：
1. 建 `tools/voice/train/out/m001-semantic-tuning-v3/{pilot,formal}`；
2. 写各自的 `config.json` 与数据：
   - `formal` 用三期 `sft/train.jsonl`（3,600 条）+ 同级 `holdout.jsonl`
   - `pilot` 从正式数据里**分层抽 480 条**（含回放、长答案、零写入），种子固定
3. 从最终文件重算并打印分布（动作数、零写入、四动作），写 `run-notes.json`。

`initialAdapter` 指向**本轮续训的起点**：v1.0.5 包内 tone-repair GGUF 的同源适配器
（`tools/voice/train/out/m001-tone-repair-v1/adapter`）。抄上次配置会从它的上一级重训。

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/prepare_runs.py"
"""

from __future__ import annotations

import hashlib
import json
import random
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
RUNS = REPO / "tools" / "voice" / "train" / "out" / "m001-semantic-tuning-v3"
PILOT_ROWS = 480
SEED = 20261203

LORA = {
    "r": 16, "alpha": 32, "dropout": 0.05,
    "target_modules": ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")


def stats(rows: list[dict]) -> dict:
    ops = defaultdict(int)
    zero = 0
    four = 0
    for r in rows:
        n = len((r.get("plan") or {}).get("ops") or [])
        ops[n] += 1
        if n == 0:
            zero += 1
        if n == 4:
            four += 1
    return {"rows": len(rows), "ops": dict(sorted(ops.items())), "zero": zero, "four": four}


def stratified_pick(rows: list[dict], n: int) -> list[dict]:
    """按 (动作数, 是否零写入, 文本长度档) 分层轮转抽 n 条，保证长答案与零写入都进试训。"""
    buckets: dict[tuple, list[dict]] = defaultdict(list)
    for r in rows:
        k = len((r.get("plan") or {}).get("ops") or [])
        status = (r.get("plan") or {}).get("status")
        length = "long" if len(r.get("text", "")) >= 24 else "short"
        buckets[(k, status, length)].append(r)
    rng = random.Random(SEED)
    keys = sorted(buckets, key=lambda k: (-k[0], str(k)))
    for k in keys:
        rng.shuffle(buckets[k])
    picked: list[dict] = []
    round_no = 0
    while len(picked) < n:
        added = 0
        for k in keys:
            bucket = buckets[k]
            if round_no < len(bucket) and len(picked) < n:
                picked.append(bucket[round_no])
                added += 1
        if added == 0:
            break
        round_no += 1
    return picked


def config_for(run: str, data: str, out: str, rows: int) -> dict:
    return {
        "v": 1,
        "base": "tools/voice/models/base-hf/Qwen3-1.7B",
        "initialAdapter": "tools/voice/train/out/m001-tone-repair-v1/adapter",
        "data": data,
        "out": out,
        "lora": LORA,
        "train": {
            "epochs": 1, "batchSize": 1, "gradAccum": 4, "lr": 5e-05,
            "maxLen": 3072, "warmupRatio": 0.03, "seed": SEED,
        },
        "quant": {"bits": 4, "type": "Q4_K_M"},
        # 优化器默认 paged_adamw_8bit 在本机会在显存吃满后换页到 CPU（步时 >50 s、功耗恒 56 W）；
        # 换 adamw_torch 后 6.3 s/步、峰值 9,170 MB。见 audit/experiments.jsonl 的 E-1。
        "runtime": {"dtype": "bf16", "batchSize": 1, "gradAccum": 4, "effectiveBatch": 4,
                    "optim": "adamw_torch"},
        "_note": (
            f"{run}：initialAdapter 是本轮起点（v1.0.5 包内 tone-repair 的同源适配器）；"
            f"数据 {rows} 条；直接照抄上次配置会从 tone-repair 的上一级重新训练。"
        ),
    }


def main() -> int:
    train_src = OUT / "sft" / "train.jsonl"
    holdout_src = OUT / "sft" / "holdout.jsonl"
    train = read_jsonl(train_src)
    holdout = read_jsonl(holdout_src)

    formal_dir = RUNS / "formal"
    pilot_dir = RUNS / "pilot"
    for d in (formal_dir, pilot_dir):
        d.mkdir(parents=True, exist_ok=True)

    # 正式：直接指向三期 sft/
    write_jsonl(formal_dir / "train.jsonl", train)
    write_jsonl(formal_dir / "holdout.jsonl", holdout)
    formal_cfg = config_for(
        "formal",
        "tools/voice/train/out/m001-semantic-tuning-v3/formal/train.jsonl",
        "tools/voice/train/out/m001-semantic-tuning-v3/formal/adapter",
        len(train),
    )

    # 试训：分层 480
    # 定点补的边界样本必须全部进试训（E-2 教训：上一版试训 480 条里只抽到 6 条 Z 族，等于没训到）
    _forced = [r for r in train if str(r.get("family", "")).startswith("Z-")]
    _rest = [r for r in train if not str(r.get("family", "")).startswith("Z-")]
    pilot_rows = _forced + stratified_pick(_rest, max(0, PILOT_ROWS - len(_forced)))
    write_jsonl(pilot_dir / "train.jsonl", pilot_rows)
    write_jsonl(pilot_dir / "holdout.jsonl", holdout[:32])
    pilot_cfg = config_for(
        "pilot",
        "tools/voice/train/out/m001-semantic-tuning-v3/pilot/train.jsonl",
        "tools/voice/train/out/m001-semantic-tuning-v3/pilot/adapter",
        len(pilot_rows),
    )
    pilot_cfg["_note"] += f" 分层抽 {len(pilot_rows)} 条（种子 {SEED}；定点边界样本 {len(_forced)} 条全部入选）。"
    pilot_cfg["train"]["lr"] = 5e-05
    pilot_cfg["_note"] += f" 分层抽 {len(pilot_rows)} 条（种子 {SEED}）。"

    (formal_dir / "config.json").write_text(json.dumps(formal_cfg, ensure_ascii=False, indent=2) + "\n",
                                            encoding="utf-8")
    (pilot_dir / "config.json").write_text(json.dumps(pilot_cfg, ensure_ascii=False, indent=2) + "\n",
                                           encoding="utf-8")

    notes = {
        "v": 1,
        "initialAdapter": formal_cfg["initialAdapter"],
        "initialAdapterSha256": sha256(REPO / formal_cfg["initialAdapter"] / "adapter_model.safetensors"),
        "base": formal_cfg["base"],
        "pilot": {"rows": len(pilot_rows), **stats(pilot_rows)},
        "formal": {"rows": len(train), **stats(train)},
        "files": {
            "formal/train.jsonl": {"rows": len(train), "sha256": sha256(formal_dir / "train.jsonl")},
            "formal/holdout.jsonl": {"rows": len(holdout), "sha256": sha256(formal_dir / "holdout.jsonl")},
            "pilot/train.jsonl": {"rows": len(pilot_rows), "sha256": sha256(pilot_dir / "train.jsonl")},
        },
        "estimate": "上一轮 tone-repair 65 步 / 374 s ≈ 5.8 s/步；正式 3,600 条约 900 步 ≈ 90 min。",
    }
    (RUNS / "run-notes.json").write_text(json.dumps(notes, ensure_ascii=False, indent=1) + "\n",
                                         encoding="utf-8")
    print(json.dumps(notes, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

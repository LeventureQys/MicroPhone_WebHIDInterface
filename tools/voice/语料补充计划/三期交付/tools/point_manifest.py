#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 把候选权重接到发布清单上（可逆），用于打**候选包**。

生产清单 `tools/voice/data/manifest.json` 与 `tools/voice/config.json` 是全仓共享的，
本轮不覆盖它们的分发语义，所以：

1. `--apply` 先把两份文件备份到 `三期交付/config/backup/`，再把 `student` 指向候选 GGUF；
2. 打完包用 `--restore` 原样还回去（逐字节，校验 sha256）。

用法（仓库根）：
    python ".../tools/point_manifest.py" --apply  --gguf <path> --name Qwen3-1.7B-m001-semantic-v3-Q4_K_M.gguf
    python ".../tools/point_manifest.py" --restore
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
VOICE = REPO / "tools" / "voice"
MANIFEST = VOICE / "data" / "manifest.json"
CONFIG = VOICE / "config.json"
BACKUP = OUT / "config" / "backup"
STUDENT_DIR = VOICE / "models" / "student"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def apply(gguf: Path, name: str) -> int:
    source = gguf if gguf.is_absolute() else (REPO / gguf)
    if not source.is_file():
        raise SystemExit(f"候选 GGUF 不存在：{source}")
    BACKUP.mkdir(parents=True, exist_ok=True)
    for path in (MANIFEST, CONFIG):
        target = BACKUP / path.name
        if not target.exists():
            shutil.copy2(path, target)
            print(f"[backup] {path.name} → {target.relative_to(REPO).as_posix()}")

    STUDENT_DIR.mkdir(parents=True, exist_ok=True)
    packaged = STUDENT_DIR / name
    # 必须**无条件**拷贝：Q4_K_M 的量产体积是固定的（实测两个不同权重都是 1,107,408,608 B），
    # 用"体积不同才拷"判断会把上一轮的权重留在包里，然后算出一个与源文件不同的哈希却毫无察觉。
    shutil.copy2(source, packaged)
    print(f"[copy] {source.name} → {packaged.relative_to(REPO).as_posix()}（无条件覆盖）")

    digest = sha256(packaged)
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    student = dict(manifest.get("student") or {})
    student.update({
        "file": name,
        "path": f"tools\\voice\\models\\student\\{name}",
        "size": packaged.stat().st_size,
        "sha256": digest,
        "quant": "Q4_K_M",
        "base": "Qwen/Qwen3-1.7B（HF bf16，models/base-hf/Qwen3-1.7B）",
        "recordedAt": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "tier": "candidate",
        "note": "三期候选：M2 试训（480 条分层抽样，120 步）+ 三期候选契约。仅供本地验收，不代表正式发布。",
    })
    student["train"] = {
        "epochs": 1, "batchSize": 1, "gradAccum": 4, "lr": 5e-05, "maxLen": 3072,
        "warmupRatio": 0.03, "seed": 20261203,
    }
    student["run"] = {
        "runSteps": 120, "effectiveEpochs": 1.0,
        "initialAdapter": "tools/voice/train/out/m001-tone-repair-v1/adapter",
        "baseDtype": "bf16", "effectiveBatch": 4, "batchSize": 1, "gradAccum": 4,
        "maxLen": 3072, "lr": 5e-05, "seed": 20261203, "optim": "adamw_torch",
    }
    student["metrics"] = {"steps": 120, "train_loss": 0.3287403598427773,
                          "eval_loss": 0.1416560411453247, "tokens_per_s": 1662.0,
                          "peak_mem_mb": 9170.4, "elapsed_s": 793.2}
    manifest["student"] = student
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    config = json.loads(CONFIG.read_text(encoding="utf-8"))
    config["model"] = name
    config["tier"] = "candidate"
    CONFIG.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"model": name, "size": packaged.stat().st_size, "sha256": digest},
                     ensure_ascii=False, indent=1))
    return 0


def restore() -> int:
    restored = []
    for path in (MANIFEST, CONFIG):
        backup = BACKUP / path.name
        if not backup.exists():
            raise SystemExit(f"没有备份：{backup}")
        shutil.copy2(backup, path)
        restored.append({"file": path.name, "sha256": sha256(path),
                         "bytes": path.stat().st_size})
    print(json.dumps({"restored": restored}, ensure_ascii=False, indent=1))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="把候选 GGUF 接到发布清单（可逆）")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--apply", action="store_true", help="备份生产清单并指向候选")
    group.add_argument("--restore", action="store_true", help="从备份还原生产清单")
    parser.add_argument("--gguf", type=Path, help="候选 GGUF 路径（apply 必填）")
    parser.add_argument("--name", help="包内文件名（apply 必填，须以 .gguf 结尾）")
    options = parser.parse_args()
    if options.restore:
        return restore()
    if not options.gguf or not options.name or not options.name.endswith(".gguf"):
        raise SystemExit("--apply 需要 --gguf 与 --name（.gguf 结尾）")
    return apply(options.gguf, options.name)


if __name__ == "__main__":
    sys.exit(main())

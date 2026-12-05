#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""二期 · 冻结快照（任务书 §2.1）。

记录：工作区提交、相关未提交文件内容的 SHA-256、系统提示、活动模型及适配器、
采样配比、旧 train/dev/test 哈希。**只读**，不改任何旧文件。

用法（仓库根）：
    python "tools/voice/语料补充计划/二期交付/tools/freeze_snapshot.py"
输出：snapshot/freeze.json、snapshot/freeze.md
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
VOICE = REPO / "tools" / "voice"
PHASE1 = OUT.parent / "全量交付"
GIT = r"C:\Program Files\Git\cmd\git.exe"

# 契约与数据链路：改其中任何一个，二期标签都可能失效，所以逐个记哈希。
TRACKED = [
    "tools/voice/prompts/system.zh.txt",
    "tools/voice/prompts/fewshot.zh.jsonl",
    "tools/voice/schema/voice-plan.schema.json",
    "tools/voice/schema/targets.json",
    "tools/voice/gen/rules.json",
    "tools/voice/contract/canonicalize.ts",
    "tools/voice/contract/kb.ts",
    "tools/voice/contract/rules.ts",
    "tools/voice/contract/targets.ts",
    "tools/voice/contract/schemas.ts",
    "tools/voice/contract/confirm.ts",
    "tools/voice/contract/readback.ts",
    "tools/voice/contract/undo.ts",
    "tools/voice/contract/tuning-recipes.json",
    "tools/voice/contract/eq-preservation.json",
    "tools/voice/lexicons/zh.json",
    "tools/voice/lexicons/parameter-examples.zh.json",
    "tools/voice/normalize.py",
    "tools/voice/parser.py",
    "tools/voice/pipeline.py",
    "tools/voice/llm.py",
    "tools/voice/executor.mjs",
    "tools/voice/emit.mjs",
    "tools/voice/config.json",
    "tools/voice/manifest.json",
    "tools/voice/调音先验.md",
    "tools/voice/data/style-priors.zh.jsonl",
    "tools/voice/data/train.jsonl",
    "tools/voice/data/holdout.jsonl",
    "src/renderer/src/device/registers.ts",
    "src/renderer/src/domain/params.ts",
    "src/renderer/src/domain/defaults.ts",
    "src/renderer/src/domain/quick-controls.ts",
    "src/renderer/src/domain/scenes.ts",
    "src/renderer/src/eq/curve.ts",
    "src/renderer/src/eq/types.ts",
    "Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx",
]

PHASE1_FILES = [
    "sft/train.jsonl",
    "sft/holdout.jsonl",
    "sealed/test.jsonl",
    "manifest.json",
    "验收报告.md",
]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def git(*args: str) -> str:
    try:
        return subprocess.run([GIT, "-C", str(REPO), *args], capture_output=True, text=True,
                              encoding="utf-8", errors="replace").stdout.strip()
    except FileNotFoundError:
        return ""


def entries(rel_paths) -> dict:
    out = {}
    for rel in rel_paths:
        p = REPO / rel
        if p.exists():
            out[rel] = {"bytes": p.stat().st_size, "sha256": sha256(p)}
        else:
            out[rel] = None
    return out


def main() -> int:
    now = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    doc = {
        "v": 1,
        "生成时间": now,
        "工作区": str(REPO),
        "提交": {
            "branch": git("rev-parse", "--abbrev-ref", "HEAD"),
            "HEAD": git("rev-parse", "HEAD"),
            "HEAD_short": git("rev-parse", "--short", "HEAD"),
            "HEAD_时间": git("log", "-1", "--format=%cI"),
            "remote": git("remote", "get-url", "origin"),
        },
        "未提交改动（tools/voice 与 src 范围内）": git(
            "status", "--porcelain=v1", "--", "tools/voice", "src"
        ).splitlines(),
        "契约与数据链路文件": entries(TRACKED),
        "一期交付文件": entries([f"tools/voice/语料补充计划/全量交付/{p}" for p in PHASE1_FILES]),
        "活动模型": active_model(),
        "适配器": adapters(),
        "首轮试训数据": pilot_data(),
        "采样配比": sampling(),
        "二期生成工具": entries([
            "tools/voice/语料补充计划/二期交付/tools/audit_baseline.py",
            "tools/voice/语料补充计划/二期交付/tools/freeze_snapshot.py",
            "tools/voice/语料补充计划/二期交付/tools/probe-plan.mjs",
        ]),
        "说明": [
            "所有路径相对仓库根；哈希为文件内容的 SHA-256（小写十六进制）。",
            "「未提交改动」用 git status --porcelain 原样记录，便于别人复现同一份工作区内容。",
            "旧 train/dev/test 与封存题只记哈希，不打开题目、不用来挖词或造题（任务书 §2.1）。",
        ],
    }
    OUT.joinpath("snapshot").mkdir(parents=True, exist_ok=True)
    with (OUT / "snapshot" / "freeze.json").open("w", encoding="utf-8", newline="\n") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    (OUT / "snapshot" / "freeze.md").write_text(render(doc), encoding="utf-8", newline="\n")
    print(json.dumps({
        "HEAD": doc["提交"]["HEAD_short"],
        "dirty": len(doc["未提交改动（tools/voice 与 src 范围内）"]),
        "model": doc["活动模型"].get("配置指向"),
    }, ensure_ascii=False, indent=1))
    return 0


def active_model() -> dict:
    cfg_path = VOICE / "config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.exists() else {}
    ggufs = {}
    for p in sorted((VOICE / "models" / "student").glob("*.gguf")) if (VOICE / "models" / "student").exists() else []:
        ggufs[str(p.relative_to(REPO)).replace("\\", "/")] = {"bytes": p.stat().st_size, "sha256": sha256(p)}
    base = VOICE / "models" / "llm" / "Qwen3-1.7B-Q4_K_M.gguf"
    return {
        "tools/voice/config.json": cfg,
        "配置指向": cfg.get("model"),
        "配置指向的文件是否存在": bool(cfg.get("model")) and (VOICE / "models" / "student" / str(cfg.get("model"))).exists(),
        "student_gguf": ggufs,
        "基座": {"path": str(base.relative_to(REPO)).replace("\\", "/"), "bytes": base.stat().st_size,
                 "sha256": sha256(base)} if base.exists() else None,
        "系统提示": {
            "path": "tools/voice/prompts/system.zh.txt",
            "sha256": sha256(VOICE / "prompts" / "system.zh.txt"),
            "行数": len((VOICE / "prompts" / "system.zh.txt").read_text(encoding="utf-8").splitlines()),
        },
    }


def adapters() -> dict:
    out = {}
    root = VOICE / "train" / "out"
    for name in ("qwen3-1.7b-lora-relative-v1", "m001-corpus-20261202", "m001-tone-repair-v1"):
        d = root / name
        if not d.exists():
            out[name] = None
            continue
        item = {"dir": str(d.relative_to(REPO)).replace("\\", "/"), "files": {}}
        for f in sorted(d.glob("adapter*")):
            if not f.is_file():
                continue
            item["files"][f.name] = {"bytes": f.stat().st_size, "sha256": sha256(f)}
        for f in ("config.json", "train.jsonl", "status.json", "data-audit.json"):
            p = d / f
            if p.exists():
                item["files"][f] = {"bytes": p.stat().st_size, "sha256": sha256(p)}
        ckpts = sorted(x.name for x in d.glob("adapter/checkpoint-*"))
        item["checkpoints"] = ckpts
        out[name] = item
    return out


def pilot_data() -> dict:
    out = {}
    for name in ("m001-corpus-20261202", "m001-tone-repair-v1"):
        p = VOICE / "train" / "out" / name / "train.jsonl"
        if not p.exists():
            out[name] = None
            continue
        counts = {}
        total = 0
        with p.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                row = json.loads(line)
                n = len((row.get("plan") or {}).get("ops") or [])
                counts[n] = counts.get(n, 0) + 1
                total += 1
        out[name] = {
            "path": str(p.relative_to(REPO)).replace("\\", "/"),
            "sha256": sha256(p),
            "行数": total,
            "动作数分布": {str(k): v for k, v in sorted(counts.items())},
        }
    return out


def sampling() -> dict:
    return {
        "二期建议目标（任务书 §5）": {
            "A 多模块与最小调整": {"train": 2000, "dev": 200, "test": 200},
            "B 七段 EQ 与滤波设计": {"train": 1600, "dev": 160, "test": 160},
            "C 声线用语到听感约束": {"train": 1600, "dev": 160, "test": 160},
            "D 状态、保护、纠错与回归": {"train": 800, "dev": 80, "test": 80},
            "合计": {"train": 6000, "dev": 600, "test": 600},
            "试标": {"train": 240, "dev": 120},
        },
        "动作数最低占比（合并训练采样清单）": {"2 个 L1 操作": 0.15, "3 个 L1 操作": 0.05, "4 个 L1 操作": 0.02},
        "首轮回放比例（旧库∶专项）": "1∶2（旧库采样 2,000 + 专项 4,000 量级的基础）",
        "一期末次试训配比": "新增 2,000 + 回放 500 = 2,500（实测双动作仅 9 条）",
    }


def render(doc: dict) -> str:
    lines = ["# 二期冻结快照\n", f"生成时间：{doc['生成时间']}\n"]
    lines.append("## 工作区提交\n")
    for k, v in doc["提交"].items():
        lines.append(f"- {k}：`{v}`")
    lines.append("")
    dirty = doc["未提交改动（tools/voice 与 src 范围内）"]
    lines.append(f"## 未提交改动（{len(dirty)} 个文件）\n")
    if dirty:
        lines.append("```")
        lines.extend(dirty)
        lines.append("```")
    else:
        lines.append("无。")
    lines.append("")
    lines.append("## 契约与数据链路文件哈希\n")
    lines.append("| 文件 | 字节 | SHA-256 |\n|---|---:|---|")
    for rel, meta in doc["契约与数据链路文件"].items():
        if meta:
            lines.append(f"| `{rel}` | {meta['bytes']:,} | `{meta['sha256']}` |")
        else:
            lines.append(f"| `{rel}` | — | **文件缺失** |")
    lines.append("")
    lines.append("## 一期交付文件哈希\n")
    lines.append("| 文件 | 字节 | SHA-256 |\n|---|---:|---|")
    for rel, meta in doc["一期交付文件"].items():
        if meta:
            lines.append(f"| `{rel}` | {meta['bytes']:,} | `{meta['sha256']}` |")
        else:
            lines.append(f"| `{rel}` | — | **文件缺失** |")
    lines.append("")
    lines.append("## 活动模型\n")
    am = doc["活动模型"]
    lines.append(f"- `tools/voice/config.json`：{json.dumps(am['tools/voice/config.json'], ensure_ascii=False)}")
    lines.append(f"- 配置指向：`{am.get('配置指向')}`（文件存在：{am.get('配置指向的文件是否存在')}）")
    lines.append(f"- 系统提示：`{am['系统提示']['path']}` · {am['系统提示']['行数']} 行 · `{am['系统提示']['sha256']}`")
    lines.append("")
    lines.append("| student GGUF | 字节 | SHA-256 |\n|---|---:|---|")
    for rel, meta in am["student_gguf"].items():
        lines.append(f"| `{rel}` | {meta['bytes']:,} | `{meta['sha256']}` |")
    lines.append("")
    lines.append("## 适配器\n")
    for name, item in doc["适配器"].items():
        if not item:
            lines.append(f"- `{name}`：不存在")
            continue
        lines.append(f"- `{item['dir']}`：checkpoints={item['checkpoints']}")
        for f, meta in item["files"].items():
            lines.append(f"  - `{f}` {meta['bytes']:,} B `{meta['sha256'][:16]}…`")
    lines.append("")
    lines.append("## 首轮试训数据\n")
    for name, item in doc["首轮试训数据"].items():
        if not item:
            lines.append(f"- `{name}`：不存在")
            continue
        lines.append(f"- `{item['path']}`：{item['行数']:,} 行，动作数分布 {json.dumps(item['动作数分布'], ensure_ascii=False)}")
    lines.append("")
    lines.append("## 采样配比\n")
    lines.append("```json")
    lines.append(json.dumps(doc["采样配比"], ensure_ascii=False, indent=1))
    lines.append("```")
    lines.append("")
    lines.append("## 说明\n")
    for n in doc["说明"]:
        lines.append(f"- {n}")
    lines.append("")
    return "\n".join(lines)


if __name__ == "__main__":
    raise SystemExit(main())

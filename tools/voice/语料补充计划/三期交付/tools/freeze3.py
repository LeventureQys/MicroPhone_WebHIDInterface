#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 基线冻结（任务书 §二 / §三.1）。

同时冻结三样东西，缺一样后面都无法归因：

1. **工作区**：提交、未提交改动、契约与数据链路文件哈希；
2. **发布包 v1.0.5**：包内 `config.json` / 提示 / Schema / 规则 / 学生 GGUF 的 SHA-256，
   以及从包内 `data/manifest.json` 读到的 `student.file` 与声明哈希；
3. **父适配器**：本轮续训的起点（tone-repair adapter），与包内 GGUF 是否同源由哈希对照说明。

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/freeze3.py"
输出：`三期交付/audit/freeze.json`、`三期交付/audit/baseline-release-v1.0.5.json`
"""

from __future__ import annotations

import hashlib
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
VOICE = REPO / "tools" / "voice"
GIT = r"C:\Program Files\Git\cmd\git.exe"

RELEASE = REPO / "release" / "Xiaotang-MicStudio-v1.0.5-win-x64-20261202-222219-709321" / "Xiaotang-MicStudio-v1.0.5-win-x64"

# 包内与工作区里必须逐字节对照的文件（相对仓库根 / 相对包内 tools/voice）
CONTRACT_FILES = [
    "prompts/system.zh.txt",
    "prompts/fewshot.zh.jsonl",
    "schema/voice-plan.schema.json",
    "schema/targets.json",
    "gen/rules.json",
    "contract/canonicalize.ts",
    "contract/kb.ts",
    "contract/rules.ts",
    "contract/targets.ts",
    "contract/tuning-recipes.json",
    "contract/eq-preservation.json",
    "lexicons/zh.json",
    "lexicons/parameter-examples.zh.json",
    "normalize.py",
    "parser.py",
    "pipeline.py",
    "llm.py",
    "config.json",
    "data/manifest.json",
]
SRC_FILES = [
    "src/renderer/src/device/registers.ts",
    "src/renderer/src/domain/params.ts",
    "src/renderer/src/domain/defaults.ts",
    "src/renderer/src/domain/quick-controls.ts",
    "src/renderer/src/domain/scenes.ts",
    "src/renderer/src/eq/curve.ts",
    "src/renderer/src/eq/types.ts",
    "Document/Update/Alpha/v1.4.0/M001参数表V0.4.xlsx",
]
ADAPTERS = [
    "tools/voice/train/out/m001-tone-repair-v1/adapter",
    "tools/voice/train/out/m001-corpus-20261202/adapter",
    "tools/voice/train/out/qwen3-1.7b-lora-relative-v1",
]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def dir_digest(root: Path) -> dict:
    """目录级摘要：逐文件相对路径 + 哈希再整体哈希一次（适配器目录几十 MB 文件也能比）。"""
    if not root.exists():
        return {"exists": False}
    files = sorted(p for p in root.rglob("*") if p.is_file())
    acc = hashlib.sha256()
    items = {}
    for f in files:
        digest = sha256(f)
        rel = f.relative_to(root).as_posix()
        items[rel] = {"bytes": f.stat().st_size, "sha256": digest}
        acc.update(rel.encode("utf-8"))
        acc.update(digest.encode("ascii"))
    return {"exists": True, "files": len(files), "bytes": sum(i["bytes"] for i in items.values()),
            "digest": acc.hexdigest(), "items": items}


def git(*args: str) -> str:
    try:
        return subprocess.run([GIT, "-C", str(REPO), *args], capture_output=True, text=True,
                              encoding="utf-8", errors="replace").stdout.strip()
    except FileNotFoundError:
        return ""


def workspace_block() -> dict:
    contract = {}
    for rel in CONTRACT_FILES:
        p = VOICE / rel
        contract[rel] = {"bytes": p.stat().st_size, "sha256": sha256(p)} if p.exists() else None
    src = {}
    for rel in SRC_FILES:
        p = REPO / rel
        src[rel] = {"bytes": p.stat().st_size, "sha256": sha256(p)} if p.exists() else None
    return {
        "提交": git("rev-parse", "HEAD"),
        "分支": git("rev-parse", "--abbrev-ref", "HEAD"),
        "提交时间": git("log", "-1", "--format=%cI"),
        "未提交改动（tools/voice, src, scripts）": git("status", "--porcelain=v1", "--", "tools/voice", "src", "scripts").splitlines(),
        "契约与数据链路": contract,
        "渲染端源码": src,
    }


def release_block() -> dict:
    if not RELEASE.exists():
        return {"exists": False, "path": str(RELEASE)}
    pkg_files = {}
    for rel in CONTRACT_FILES:
        p = RELEASE / "tools" / "voice" / rel
        pkg_files[rel] = {"bytes": p.stat().st_size, "sha256": sha256(p)} if p.exists() else None
    gguf_dir = RELEASE / "tools" / "voice" / "models" / "student"
    ggufs = {}
    if gguf_dir.exists():
        for f in sorted(gguf_dir.glob("*.gguf")):
            ggufs[f.name] = {"bytes": f.stat().st_size, "sha256": sha256(f)}
    manifest_path = RELEASE / "tools" / "voice" / "data" / "manifest.json"
    student = None
    if manifest_path.exists():
        doc = json.loads(manifest_path.read_text(encoding="utf-8"))
        student = doc.get("student")
    cfg_path = RELEASE / "tools" / "voice" / "config.json"
    config = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.exists() else {}
    pkg_json = RELEASE / "package.json"
    return {
        "exists": True,
        "path": str(RELEASE.relative_to(REPO)).replace("\\", "/"),
        "package.json": json.loads(pkg_json.read_text(encoding="utf-8")) if pkg_json.exists() else None,
        "tools/voice/config.json": config,
        "data/manifest.json → student": student,
        "包内 GGUF": ggufs,
        "包内契约与数据链路": pkg_files,
        "与工作区的差异": diff_block(pkg_files),
    }


def diff_block(pkg_files: dict) -> dict:
    """包内文件 vs 工作区同名文件：一致 / 不同 / 包内缺失。"""
    out = {}
    for rel, meta in pkg_files.items():
        work = VOICE / rel
        if not work.exists():
            out[rel] = "工作区缺失"
            continue
        if meta is None:
            out[rel] = "包内缺失"
            continue
        same = sha256(work) == meta["sha256"]
        out[rel] = "一致" if same else "不同"
    return out


def adapter_block() -> dict:
    return {rel: dir_digest(REPO / rel) for rel in ADAPTERS}


def main() -> int:
    now = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    base = OUT / "audit"
    base.mkdir(parents=True, exist_ok=True)

    workspace = workspace_block()
    release = release_block()
    adapters = adapter_block()

    # 包内 GGUF 声明哈希是否与实际文件一致（不一致说明包被改过）
    gguf_check = {}
    if release.get("exists"):
        declared = (release.get("data/manifest.json → student") or {})
        for name, meta in (release.get("包内 GGUF") or {}).items():
            gguf_check[name] = {
                "actual": meta["sha256"],
                "declared": declared.get("sha256"),
                "match": declared.get("sha256") == meta["sha256"],
            }

    freeze = {
        "v": 1,
        "生成时间": now,
        "工作区": workspace,
        "父适配器": adapters,
        "说明": [
            "所有路径相对仓库根；哈希为 SHA-256。",
            "「未提交改动」按 git status --porcelain 原样记录，便于复现同一份工作区内容。",
            "父适配器用目录级摘要：逐文件哈希后再整体哈希一次，避免只看单个大文件。",
        ],
    }
    (base / "freeze.json").write_text(json.dumps(freeze, ensure_ascii=False, indent=1) + "\n",
                                      encoding="utf-8", newline="\n")

    release_doc = {
        "v": 1,
        "生成时间": now,
        "发布包": release,
        "包内 GGUF 自检": gguf_check,
        "说明": [
            "包内 data/manifest.json 的 student.sha256 应与包内 GGUF 实际哈希一致；不一致说明包被改过。",
            "「与工作区的差异」是候选分支的改动面：一致的文件不需要重新生成派生产物。",
        ],
    }
    (base / "baseline-release-v1.0.5.json").write_text(
        json.dumps(release_doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")

    # 人读版
    lines = ["# 三期基线冻结", f"\n生成时间：{now}\n"]
    lines.append("## 工作区\n")
    lines.append(f"- 提交：`{workspace['提交']}`（{workspace['分支']}，{workspace['提交时间']}）")
    lines.append(f"- 未提交改动：{len(workspace['未提交改动（tools/voice, src, scripts）'])} 个文件")
    lines.append("")
    lines.append("## 发布包 v1.0.5\n")
    rel = release_doc["发布包"]
    lines.append(f"- 路径：`{rel.get('path')}`")
    pj = rel.get("package.json") or {}
    lines.append(f"- package.json：`{pj.get('name')}` v`{pj.get('version')}`")
    cfg = rel.get("tools/voice/config.json") or {}
    lines.append(f"- 包内 config.json：model=`{cfg.get('model')}`，source=`{cfg.get('source')}`")
    st = rel.get("data/manifest.json → student") or {}
    lines.append(f"- manifest → student.file：`{st.get('file')}`（声明 sha256 `{str(st.get('sha256'))[:16]}…`）")
    lines.append("")
    lines.append("| 包内 GGUF | 字节 | 实际 sha256 | 与声明一致 |\n|---|---:|---|---|")
    for name, meta in (rel.get("包内 GGUF") or {}).items():
        chk = gguf_check.get(name, {})
        lines.append(f"| `{name}` | {meta['bytes']:,} | `{meta['sha256']}` | {chk.get('match')} |")
    lines.append("")
    lines.append("### 包内 vs 工作区\n")
    lines.append("| 文件 | 差异 |\n|---|---|")
    for name, verdict in (rel.get("与工作区的差异") or {}).items():
        lines.append(f"| `tools/voice/{name}` | {verdict} |")
    lines.append("")
    lines.append("## 父适配器\n")
    lines.append("| 适配器 | 文件数 | 字节 | 目录摘要 |\n|---|---:|---:|---|")
    for name, meta in adapters.items():
        if meta.get("exists"):
            lines.append(f"| `{name}` | {meta['files']} | {meta['bytes']:,} | `{meta['digest'][:32]}…` |")
        else:
            lines.append(f"| `{name}` | — | — | **不存在** |")
    lines.append("")
    (base / "freeze.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")

    print(json.dumps({
        "git": workspace["提交"][:8],
        "dirty": len(workspace["未提交改动（tools/voice, src, scripts）"]),
        "release": rel.get("path"),
        "release_model": cfg.get("model"),
        "gguf_match": {k: v["match"] for k, v in gguf_check.items()},
        "pkg_vs_work": rel.get("与工作区的差异"),
        "adapters": {k: (v.get("digest") or "")[:12] for k, v in adapters.items()},
    }, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

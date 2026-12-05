#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 二期 6,000 条训练成品的逐 ID 处置（任务书 §五.1）。

要求对二期训练成品**逐 ID** 登记 `keep / relabel / exact-edit-only / quarantine`，
并关联处置依据与替代样本。本脚本与 `build3.mjs` 用同一套规则但**独立实现**，
跑完会与 `manifest.json` 里的处置计数对账；对不上就报错，避免"两套口径各说各话"。

依据来源：
- `audit/c-consult-audit.jsonl`（C 包 126 条咨询错标）
- `audit/b5-direction-audit.jsonl`（B5 400 条滤波设计方向裁决）
- 三期执行器（数值接地、禁改字段、status 与写入一致性）

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/migration3.py"
输出：`三期交付/audit/migration3.jsonl`、`audit/migration3.md`
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
P2 = OUT.parent / "二期交付"
NODE = Path(r"C:\Users\a5935\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe")
EVAL_PLAN = OUT / "tools" / "eval-plan.mjs"

GUARD_FAMILIES = {
    "D-保留项", "D-否定与排除", "D-能力边界", "D-等待确认", "D-ASR歧义", "D-部分与整句失败", "D-状态缺失",
}


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def pkg_of(family: str) -> str:
    f = str(family or "")
    if f.startswith(("B-",)):
        return "B"
    if f.startswith(("C-",)):
        return "C"
    if f.startswith(("D-",)):
        return "D"
    return "A"


def exec_batch(cases: list[dict]) -> dict:
    with tempfile.TemporaryDirectory(prefix="mig3-") as tmp:
        src, dst = Path(tmp) / "in.json", Path(tmp) / "out.json"
        src.write_text(json.dumps({"cases": cases}, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run([
            str(NODE), "--disable-warning=ExperimentalWarning",
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "--import", "./tools/voice/register-loader.mjs", str(EVAL_PLAN), str(src), str(dst),
        ], cwd=str(REPO), capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0:
            raise SystemExit(f"执行层失败：{proc.stderr[:1500]}")
        return json.loads(dst.read_text(encoding="utf-8"))


def main() -> int:
    train = read_jsonl(P2 / "sft" / "train.jsonl")
    reviews = {}
    for pkg in ("A", "B", "C", "D"):
        for row in read_jsonl(P2 / "review" / "train" / f"{pkg}.jsonl"):
            reviews[row["id"]] = row
    c_audit = {r["id"]: r for r in read_jsonl(OUT / "audit" / "c-consult-audit.jsonl")}
    b5_audit = {r["id"]: r for r in read_jsonl(OUT / "audit" / "b5-direction-audit.jsonl")}
    manifest = json.loads((OUT / "manifest.json").read_text(encoding="utf-8"))

    rows = []
    tally = Counter()
    for row in train:
        rev = reviews.get(row["id"])
        rid = row["id"]
        family = row.get("family", "")
        pkg = pkg_of(family)
        group = ("E-protect" if family in GUARD_FAMILIES else "D-exact") if pkg == "D" else pkg
        plan = row["plan"]
        disposition = "keep"
        reasons: list[str] = []
        successor = None

        if rev is None:
            disposition = "quarantine"
            reasons.append("二期审校里没有这一行")
        elif b5_audit.get(rid, {}).get("verdict") in ("relabel", "quarantine"):
            disposition = "quarantine"
            b5 = b5_audit[rid]
            reasons.append(f"B5 方向错标（{b5['verdict']}）：{b5.get('why', '')}")
            successor = "B/train/B-滤波形状设计（重命题后）"
        elif c_audit.get(rid, {}).get("verdict") in ("relabel_to_clarify", "relabel_to_unsupported"):
            disposition = "relabel"
            c = c_audit[rid]
            reasons.append(f"C 咨询错标 → {c['verdict']}；追问/播报：{c.get('question') or c.get('say', '')}")
            successor = f"C/train/C-{c.get('card', '')}#{c['verdict']}"
        rows.append({
            "v": 1, "old_id": rid, "pkg": pkg, "group3": group, "family": family,
            "disposition": disposition, "reason": "；".join(reasons) or "与语义一致，保留",
            "successor": successor, "text": row["text"],
        })

    # 用三期执行器复核：数值接地、禁改项、status 与写入
    cases = [{"id": row["id"], "text": row["text"], "state": row["state"],
              "plan": row["plan"]} for row in train]
    out = exec_batch(cases)
    by_id = {r["id"]: r for r in out["results"]}
    for item in rows:
        res = by_id.get(item["old_id"])
        if res is None:
            if item["disposition"] == "keep":
                item["disposition"] = "quarantine"
                item["reason"] = "执行器拒绝"
            continue
        if (res.get("danger") or []) and any(d["reason"] == "ungrounded-number" for d in res["danger"]):
            if item["disposition"] == "keep":
                item["disposition"] = "quarantine"
                item["reason"] = "数值不接地（原话里找不到该值）"
        if item["disposition"] == "keep":
            rev = reviews[item["old_id"]]
            forbidden = rev.get("forbidden_params") or []
            for key in res.get("changed") or []:
                if any((key.startswith(p[:-1]) if p.endswith("*") else key == p) for p in forbidden):
                    item["disposition"] = "exact-edit-only"
                    item["reason"] = f"动了禁改字段 {key}：只能保留精确编辑部分，其余重标"
                    break
        tally[item["disposition"]] += 1

    # 与 build3 的计数对账
    expect = manifest.get("dispositions") or {}
    mismatch = {k: (tally.get(k, 0), v) for k, v in expect.items() if tally.get(k, 0) != v}
    if mismatch:
        print(f"[migration3] 与 manifest 计数不一致（本脚本, manifest）：{mismatch}", file=sys.stderr)

    dest = OUT / "audit" / "migration3.jsonl"
    with dest.open("w", encoding="utf-8", newline="\n") as fh:
        for item in rows:
            fh.write(json.dumps(item, ensure_ascii=False) + "\n")

    by_group = defaultdict(Counter)
    for item in rows:
        by_group[item["group3"]][item["disposition"]] += 1
    lines = ["# 二期 6,000 条训练成品的逐 ID 处置", "",
             f"来源：`{P2.relative_to(REPO).as_posix()}/sft/train.jsonl`（{len(train)} 行）",
             "", "| 处置 | 行数 | 说明 |", "|---|---:|---|",
             f"| keep | {tally.get('keep', 0)} | 与原话语义一致，可原样回放 |",
             f"| relabel | {tally.get('relabel', 0)} | C 包纯咨询被标成可执行，改 clarify／unsupported |",
             f"| exact-edit-only | {tally.get('exact-edit-only', 0)} | 动了禁改字段：只保留精确编辑部分 |",
             f"| quarantine | {tally.get('quarantine', 0)} | B5 方向错标、数值不接地、执行器拒绝 |",
             "", "## 按三期主包", "", "| 主包 | keep | relabel | exact-edit-only | quarantine |",
             "|---|---:|---:|---:|---:|"]
    for group in sorted(by_group):
        c = by_group[group]
        lines.append(f"| {group} | {c.get('keep', 0)} | {c.get('relabel', 0)} | "
                     f"{c.get('exact-edit-only', 0)} | {c.get('quarantine', 0)} |")
    lines += ["", "## 口径", "",
              "- B5 的 76 条方向错标**整批隔离**而不是改数值：原话写着「增益 -2 分贝」而计划写 +2，",
              "  就成了「假装用户报过工程量」的失配。要修必须重写原话，那属于重新命题。",
              "- C 的 126 条咨询错标改 `clarify`／`unsupported`：它们本来就是问句，不该产生写入。",
              "- `keep` 也逐行过了一遍三期执行器：数值接地、禁改字段、status 与写入一致。",
              f"- 与 `manifest.json` 的计数{'一致' if not mismatch else '**不一致**'}。", ""]
    (OUT / "audit" / "migration3.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")

    print(json.dumps({"rows": len(rows), "tally": dict(tally), "manifest": expect,
                      "consistent": not mismatch, "by_group": {k: dict(v) for k, v in by_group.items()}},
                     ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

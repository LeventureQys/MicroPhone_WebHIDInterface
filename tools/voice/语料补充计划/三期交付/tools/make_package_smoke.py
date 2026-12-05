#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 生成包内冒烟用例（48 条：五句演示 + 43 条规则路径题）。

为什么只取"规则路径"的题：包内跑的是完整管线（含模型权重），模型输出会随权重量而变。
规则能直接答的题与权重无关，可以断言**精确写入**；其余题只能断言结构不变量。
所以这里挑 `dev-runs-nomodel.jsonl` 里 route=rule 的行，加上五句演示，
期望值直接取那一轮执行器的实测差分（同一份契约算出来的）。

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/make_package_smoke.py"
输出：`config/package-smoke-cases.jsonl`（48 行）
"""

from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
TARGET = 48


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def main() -> int:
    nomodel = read_jsonl(OUT / "audit" / "dev-runs-nomodel.jsonl")
    cases = {row["id"]: row for row in read_jsonl(OUT / "config" / "dev-cases.jsonl")}

    picked: list[dict] = []

    # 1) 五句演示（规则层判定的那五条）
    demo = read_jsonl(OUT / "audit" / "demo5-rules-only.json")
    for row in demo:
        execute = row.get("execute") or {}
        picked.append({
            "id": row["id"],
            "text": row["text"],
            "state": row["state"],
            "expect_outcome": execute.get("outcome"),
            "expect_delta": execute.get("delta") or {},
            "expect_state": execute.get("after") or {},
            "expect_tier": execute.get("tier"),
            "kind": "demo",
        })

    # 2) 规则路径题：按主包轮转，保证覆盖面
    by_pkg: dict[str, list[dict]] = {}
    for row in nomodel:
        if (row.get("product") or {}).get("route") != "rule":
            continue
        execute = row.get("execute") or {}
        if not execute.get("delta"):
            continue
        case = cases.get(row["id"]) or {}
        if not case.get("state"):
            continue
        pkg = row["id"][0]
        by_pkg.setdefault(pkg, []).append({
            "id": row["id"],
            "text": row["text"],
            "state": case["state"],
            "expect_outcome": execute.get("outcome"),
            "expect_delta": execute["delta"],
            "expect_state": execute.get("after") or {},
            "expect_tier": execute.get("tier"),
            "kind": "rule",
        })

    order = ["A", "B", "C", "D"]
    round_no = 0
    while len(picked) < TARGET and round_no < 40:
        added = False
        for pkg in order:
            bucket = by_pkg.get(pkg, [])
            if round_no < len(bucket) and len(picked) < TARGET:
                picked.append(bucket[round_no])
                added = True
        if not added:
            break
        round_no += 1

    dest = OUT / "config" / "package-smoke-cases.jsonl"
    dest.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in picked),
                    encoding="utf-8", newline="\n")
    tally: dict[str, int] = {}
    for row in picked:
        tally[row["id"][0]] = tally.get(row["id"][0], 0) + 1
    print(json.dumps({"cases": len(picked), "by_pkg": tally,
                      "demos": sum(1 for row in picked if row["kind"] == "demo")},
                     ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

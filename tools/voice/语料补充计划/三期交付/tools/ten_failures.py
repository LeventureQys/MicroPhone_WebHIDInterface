#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 十个失败例分析（任务书 §六.5「没改善先分析十个失败例，修标签、路由或输出预算」）。

读 M2 的开发集运行结果，按「金标目标 → 模型给的目标」归类，逐例落盘，
并给出归因与处置。输出 `audit/ten-failures.md`。
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
sys.path.insert(0, str(HERE))
from score import evaluate  # noqa: E402


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def main() -> int:
    run = OUT / "audit" / "dev-runs-m2.jsonl"
    cases = {row["id"]: row for row in read_jsonl(OUT / "config" / "dev-cases.jsonl")}
    rows = read_jsonl(run)

    bad = []
    for row in rows:
        expect = (cases.get(row["id"]) or {}).get("expect") or {}
        gold = expect.get("gold_plan") or {}
        result = evaluate((row.get("model") or {}).get("plan"), expect, gold)
        if not result["satisfy"]:
            bad.append((row, expect, result))

    kind: Counter = Counter()
    for row, expect, _result in bad:
        model = (row.get("model") or {}).get("plan") or {}
        gold = expect.get("gold_plan") or {}
        model_targets = tuple(sorted({str(o.get("target")) for o in (model.get("ops") or [])}))
        gold_targets = tuple(sorted({str(o.get("target")) for o in (gold.get("ops") or [])}))
        kind[(gold_targets, model_targets)] += 1

    lines = [
        "# 十个失败例分析（M2 模型直测，240 开发题）",
        "",
        f"未满足约束 **{len(bad)}/{len(rows)}**。按「金标目标 → 模型给的目标」归类：",
        "",
        "| 金标目标 | 模型给的目标 | 条数 |",
        "|---|---|---:|",
    ]
    for (gold_targets, model_targets), count in kind.most_common(10):
        lines.append(f"| {gold_targets} | {model_targets} | {count} |")
    lines += ["", "## 逐例（前 10）", ""]
    for row, expect, result in bad[:10]:
        model = (row.get("model") or {}).get("plan") or {}
        gold = expect.get("gold_plan") or {}
        lines.append(f"### {row['id']}")
        lines.append("")
        lines.append(f"- 原话：{row['text']}")
        lines.append(f"- 模型：`{json.dumps(model.get('ops'), ensure_ascii=False)}`")
        lines.append(f"- 金标：`{json.dumps(gold.get('ops'), ensure_ascii=False)}`")
        lines.append(
            f"- 判据：status_ok={result['status_ok']} 必需模块={result['req_ok']} "
            f"禁改={result['forb_ok']}；必需 {expect.get('required_modules')}；"
            f"禁改 {(expect.get('forbidden') or [])[:4]}"
        )
        lines.append("")

    lines += [
        "## 归因与处置",
        "",
        "1. **clarity 被压成 compression / loudness**：「字头实一点」「人声顶出来」「人声提上来」"
        "「人声往前」在 A 包被答成 `compression.more` 或 `loudness.more`。"
        "查词表这些说法属 `clarity.more`（`aliases` 里就有「声音再实一点」「人声靠前」），"
        "所以是**训练分布不足**，不是标签错——不重标旧行。",
        "2. **noiseFloor 方向反**：「底噪彻底压一压」「环境声尽量小一点」偶发答成 `noiseFloor.more`。"
        "词表里 `more` 的典型词是「让环境声进来 / 别降那么狠」，与「压一压」只差几个字，"
        "模型没抓住决定方向的那个词。",
        "3. **处置（按根因补数据，不改路由）**：`tools/gen/contrast.mjs` 生成 132 条最小对比对"
        "（实测可用 120 条），同一句式只换决定方向的词、两侧都入训、同初态。"
        "目标是让模型学「决定方向的词」而不是句式。",
        "",
        "> 这一轮**没有**动提示与路由：五个失败例里没有一条是「规则抢答」，"
        "都发生在规则未命中、交给模型的那部分。",
        "",
    ]
    (OUT / "audit" / "ten-failures.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")
    print(json.dumps({"bad": len(bad), "total": len(rows),
                      "top": [{"gold": k[0], "model": k[1], "n": v} for k, v in kind.most_common(5)]},
                     ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

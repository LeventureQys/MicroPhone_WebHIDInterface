#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 给开发／封存集补**成对反事实**标注（任务书 §五「每包 ≥40 组」）。

先把话说清楚：任务书要求"每个包 48 条、其中 ≥40 组成对反事实"。如果一对的两半都要
算作独立用例，48 条最多只能组成 24 对——要求本身对不上。所以这里按**能落到数据结构上的读法**实现：

- `counterpart_id`：同族 + 同初态、但动作方向/目标/status 不同的**另一条真实用例**；
- `counterfactual`：找不到真实兄弟时，给出"只改一个决定性条件、结果就会翻转"的**确定性说明**
  （由金标动作直接推出，不新造数据、不改标签）。

两种标注都记在用例行上，评测时可以据此检查"模型是不是只认句式"。

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/annotate_pairs.py"
原地重写 `sft/holdout.jsonl`、`sealed/test.jsonl`、`review/dev/cases.jsonl`、`sealed/review/cases.jsonl`。
"""

from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent

# 方向翻转的"决定性词"：评测里的人话说明用
FLIP_WORD = {
    ("noiseFloor", "less"): ("压一压", "让环境声进来"),
    ("noiseFloor", "more"): ("让环境进来", "压一压"),
    ("clarity", "more"): ("声音太靠后", "人声太靠前"),
    ("clarity", "less"): ("人声太靠前", "声音太靠后"),
    ("warmth", "more"): ("太薄", "太暖"),
    ("warmth", "less"): ("太暖", "太薄"),
    ("brightness", "more"): ("不够亮", "亮过头"),
    ("brightness", "less"): ("亮过头", "不够亮"),
    ("compression", "more"): ("忽大忽小", "压得太死"),
    ("compression", "less"): ("压得太死", "忽大忽小"),
    ("loudness", "more"): ("不够响", "太响"),
    ("loudness", "less"): ("太响", "不够响"),
    ("gate", "less"): ("吞字", "气口被切"),
    ("gate", "more"): ("气口太多", "吞字"),
    ("limiter", "more"): ("爆音", "不用限幅"),
    ("limiter", "less"): ("限幅太重", "爆音"),
}


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
                    encoding="utf-8", newline="\n")


def signature(row: dict) -> tuple:
    plan = row.get("plan") or {}
    return (plan.get("status"), tuple(sorted(
        (op.get("kind"), str(op.get("target")), str(op.get("direction")), str(op.get("on")))
        for op in (plan.get("ops") or [])
    )))


def key_of(row: dict) -> tuple:
    return (row.get("family"), json.dumps(row.get("state") or {}, sort_keys=True))


def describe_counterfactual(row: dict) -> str | None:
    """由金标动作推出"改哪个词结果就翻"的说明。"""
    plan = row.get("plan") or {}
    ops = plan.get("ops") or []
    if plan.get("status") != "ok" or not ops:
        return "把诉求换成明确可调的一项（方向/目标不同）→ 就会从「不写」变成「写」"
    op = ops[0]
    target = op.get("target")
    direction = op.get("direction")
    if target and direction:
        pair = FLIP_WORD.get((str(target), str(direction)))
        if pair:
            return (f"把「{pair[0]}」换成「{pair[1]}」→ {target} 的方向翻成 "
                    f"{'more' if direction == 'less' else 'less'}")
        return f"保持 {target} 不动、只把方向词换成 {('less' if direction == 'more' else 'more')} → 差分符号翻转"
    if op.get("kind") in ("set", "offset", "eq"):
        return "只把数值改成另一侧的同一个量 → 差分符号翻转"
    return None


def annotate(rows: list[dict]) -> dict:
    buckets: dict[tuple, list[int]] = defaultdict(list)
    for index, row in enumerate(rows):
        buckets[key_of(row)].append(index)

    real_pairs = 0
    for indices in buckets.values():
        if len(indices) < 2:
            continue
        for i in indices:
            for j in indices:
                if i == j:
                    continue
                if signature(rows[i]) != signature(rows[j]):
                    rows[i]["counterpart_id"] = rows[j]["id"]
                    rows[i]["counterpart_diff"] = {
                        "自我": rows[i]["plan"].get("status"),
                        "对方": rows[j]["plan"].get("status"),
                    }
                    real_pairs += 1
                    break
            if "counterpart_id" not in rows[i]:
                rows[i]["counterpart_id"] = None

    described = 0
    for row in rows:
        row.pop("counterpart_diff", None)
        if row.get("counterpart_id") is None:
            row.pop("counterpart_id", None)
        text = describe_counterfactual(row)
        if text:
            row["counterfactual"] = text
            described += 1
        else:
            row.pop("counterfactual", None)

    annotated = sum(1 for row in rows if row.get("counterpart_id") or row.get("counterfactual"))
    return {"rows": len(rows), "real_pairs": real_pairs, "described": described,
            "annotated": annotated, "ratio": round(annotated / len(rows), 3) if rows else 0}


def main() -> int:
    report = {}
    for sft_path, review_path, name in (
        (OUT / "sft" / "holdout.jsonl", OUT / "review" / "dev" / "cases.jsonl", "dev"),
        (OUT / "sealed" / "test.jsonl", OUT / "sealed" / "review" / "cases.jsonl", "sealed"),
    ):
        sft_rows = read_jsonl(sft_path)
        review_rows = read_jsonl(review_path)
        by_id = {row["id"]: row for row in sft_rows}

        # 族与初态要在 sft 行上算（review 行没有 state 字段里同样的形状）
        for row in sft_rows:
            review = next((item for item in review_rows if item["id"] == row["id"]), None)
            if review and review.get("family"):
                row["family"] = review["family"]
        stats = annotate(sft_rows)

        # 把标注同步到 review 侧（评测读的是 review）
        REVIEW_KEYS = ("counterpart_id", "counterfactual")
        for review in review_rows:
            source = by_id.get(review["id"], {})
            for key in REVIEW_KEYS:
                if key in source:
                    review[key] = source[key]
                else:
                    review.pop(key, None)

        write_jsonl(sft_path, sft_rows)
        write_jsonl(review_path, review_rows)
        report[name] = stats

    (OUT / "audit" / "counterfactual.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps(report, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

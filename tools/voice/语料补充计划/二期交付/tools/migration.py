#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""二期 · 一期训练 ID 的主处置（任务书 §2.4，输出 audit/migration.jsonl）。

对一期 `sft/train.jsonl` 的**每一个** ID 给一个主处置：
`old_id → keep / relabel / downweight / quarantine → reason → new_id`。

规则是**可复算**的，不靠人肉逐条看；每条都写清楚用了哪一条判据：

- keep        T03 精确单项、T05 状态边界、T08 操作、T09 零写入/拒绝 —— 优先保留，原样回放
- relabel     句中出现第二个独立诉求的连接词（也/还/同时/另外/顺便/并且），却只给了一个动作
- downweight  同模板同标签的批量克隆（同 family + 同动作签名 + 文本去数字后相同，且 ≥ 阈值）
- quarantine  保护项与动作冲突（说"低音别动"却改第 3/4 段、说"高频保持"却改第 6/7 段），
              或 plan 非法、或零差分却声称 applied

同一训练索引里一个旧 ID 只出现一次；`new_id` 指向二期同能力样本的分片代表（`<pkg>/<split>/<family>`），
没有对应能力的写 null。

用法（仓库根）：
    python "tools/voice/语料补充计划/二期交付/tools/migration.py"
"""

from __future__ import annotations

import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
PHASE1 = OUT.parent / "全量交付"
REPO = OUT.parent.parent.parent.parent

# 一期包 → 二期承接的能力（new_id 用的分片代表）
SUCCESSOR = {
    "T03": "B/train/B-类型设入",
    "T04": "B/train/B-七段四字段点名",
    "T05": "A/train/A-同一句不同初态",
    "T07": "A/train/A-单配方多写",
    "T08": "A/train/A-独立双动作",
    "T09": "D/train/D-咨询与先别执行",
    "T10": "C/train/C-ASR最小对照",
    "T01": "A/train/A-底噪与人声存在感",
    "T02": "A/train/A-不应多调的近邻",
    "T06": "A/train/A-防爆音与动态",
}

# 第二诉求连接词（只取明确"另起一件事"的，不取"再/更"这种程度副词）
SECOND_REQUEST = re.compile(r"(?:也|还|同时|另外|顺便|并且|另外再|再有)")
HOLD_LOW = re.compile(r"(?:低音|低频|低区)(?:别动|不要动|不动|保持|别改|不要改|维持)")
HOLD_HIGH = re.compile(r"(?:高音|高频|高区|上面)(?:别动|不要动|不动|保持|别改|不要改|维持)")
HOLD_GATE = re.compile(r"(?:门控|噪声门|门)(?:别动|不要动|不动|保持|别改)")
HOLD_COMP = re.compile(r"(?:压缩)(?:别动|不要动|不动|保持|别改)")

BAND_FIELDS = re.compile(r"^eq\.band([1-7])\.(type|freq|gain|q)$")
LOW_BANDS = {3, 4}
HIGH_BANDS = {6, 7}

DOWNWEIGHT_MIN = 20


def strip_digits(text: str) -> str:
    """同模板判据：去掉数字与程度词后比较，避免"微亮/稍亮"被当成两种模板。"""
    t = re.sub(r"\d+(?:\.\d+)?", "#", text)
    return re.sub(r"(?:稍微|略微|轻轻|微微|一点|一点点|些|再|更|明显|大幅|尽量|彻底)", "", t)


def action_signature(plan: dict) -> str:
    parts = []
    for op in plan.get("ops") or []:
        kind = op.get("kind")
        if kind in ("tune",):
            parts.append(f"tune:{op.get('target')}:{op.get('direction')}:{op.get('strength')}")
        elif kind == "eq":
            parts.append(f"eq:{op.get('band')}:{op.get('field')}:{op.get('direction')}")
        elif kind in ("set", "offset"):
            parts.append(f"{kind}:{op.get('param')}")
        elif kind == "toggle":
            parts.append(f"toggle:{op.get('target')}:{op.get('on')}")
        elif kind == "recipe":
            parts.append(f"recipe:{op.get('recipe')}")
        else:
            parts.append(str(kind))
    return "|".join(parts) or f"status:{plan.get('status')}"


def changed_bands(expect: dict) -> set[int]:
    bands = set()
    for key, value in (expect.get("delta") or {}).items():
        if not value:
            continue
        m = BAND_FIELDS.match(key)
        if m:
            bands.add(int(m.group(1)))
    return bands


def main() -> int:
    train_path = PHASE1 / "sft" / "train.jsonl"
    final_ids = []
    for line in train_path.open(encoding="utf-8"):
        if line.strip():
            final_ids.append(json.loads(line)["id"])
    final_set = set(final_ids)

    # 先扫一遍 review/train，只保留最终 ID，并按 (family, 签名, 骨架) 计克隆数
    rows_by_id = {}
    clone_counts = Counter()
    for path in sorted((PHASE1 / "review" / "train").glob("*.jsonl")):
        for line in path.open(encoding="utf-8"):
            if not line.strip():
                continue
            row = json.loads(line)
            rid = row["id"]
            if rid not in final_set:
                continue
            plan = row.get("plan") or {}
            key = (row.get("family", ""), action_signature(plan), strip_digits(row.get("text", "")))
            clone_counts[key] += 1
            rows_by_id[rid] = row

    # 标签批次：同 family + 同动作签名。这才是"批量同模板同义同标签"的真正口径——
    # 一期 3 万种子各 4 条，文本骨架几乎不重复，但标签批次可以到 4,000 条。
    label_batches: Counter = Counter()
    for row in rows_by_id.values():
        label_batches[(row.get("family", ""), action_signature(row.get("plan") or {}))] += 1

    missing = [rid for rid in final_ids if rid not in rows_by_id]
    if missing:
        print(f"有 {len(missing)} 个最终 ID 在 review/train 里找不到（示例 {missing[:3]}）", file=sys.stderr)
        return 1

    out = []
    tally = Counter()
    tally_weight = defaultdict(float)
    why = defaultdict(Counter)
    for rid in final_ids:
        row = rows_by_id[rid]
        pkg = row.get("_pkg") or rid[:3]
        plan = row.get("plan") or {}
        expect = row.get("expect") or {}
        text = row.get("text", "")
        ops = plan.get("ops") or []
        delta = expect.get("delta") or {}
        changed = [k for k, v in delta.items() if v]
        signature = action_signature(plan)
        key = (row.get("family", ""), signature, strip_digits(text))
        clones = clone_counts[key]
        batch_size = label_batches[(row.get("family", ""), signature)]

        disposition = "keep"
        reason = ""
        weight = 1.0

        # 1) 零写入/拒绝/追问 与 操作类：优先保留
        if plan.get("status") != "ok":
            disposition = "keep"
            reason = f"零动作样本（status={plan.get('status')}），二期的 D/C 包直接沿用这一族"
        elif pkg in ("T03", "T05", "T08"):
            disposition = "keep"
            reason = f"{pkg} 属于「精确单项/状态边界/操作」，任务书列为优先保留"
        # 2) plan 非法或零差分却声称 applied
        elif not ops:
            disposition = "quarantine"
            reason = "status=ok 却没有动作"
        elif expect.get("outcome") == "applied" and not changed:
            disposition = "quarantine"
            reason = "声称 applied 但差分全零"
        # 3) 保护项与动作冲突
        elif (HOLD_LOW.search(text) and (changed_bands(expect) & LOW_BANDS)):
            disposition = "quarantine"
            reason = "说「低音别动」却改了第 3/4 段"
        elif (HOLD_HIGH.search(text) and (changed_bands(expect) & HIGH_BANDS)):
            disposition = "quarantine"
            reason = "说「高频保持」却改了第 6/7 段"
        elif (HOLD_GATE.search(text) and any(k.startswith("noisegate.") for k in changed)):
            disposition = "quarantine"
            reason = "说「门控别动」却改了门控"
        elif (HOLD_COMP.search(text) and any(k.startswith("comp.") for k in changed)):
            disposition = "quarantine"
            reason = "说「压缩别动」却改了压缩"
        # 4) 两个独立诉求被折成一个动作
        elif len(ops) == 1 and SECOND_REQUEST.search(text):
            disposition = "relabel"
            reason = "句中有第二个独立诉求的连接词，却只给了一个动作；二期按 A 包双动作重标"
        # 5) 批量同模板同义同标签 → 下调采样
        #    T03/T05/T08 已在上面按"优先保留"返回，T09 的零动作也在第一条返回，都不受这一条影响。
        elif batch_size >= DOWNWEIGHT_MIN:
            disposition = "downweight"
            reason = f"同 family + 同动作签名的标签批次有 {batch_size} 条，保留但下调采样权重"
            weight = round(min(1.0, (DOWNWEIGHT_MIN / batch_size) ** 0.5), 3)
        else:
            reason = "单项表述、动作与语义一致，保留原样"

        tally[disposition] += 1
        tally_weight[disposition] += weight
        why[disposition][reason] += 1
        out.append({
            "v": 1,
            "old_id": rid,
            "pkg": pkg,
            "family": row.get("family", ""),
            "split": "train",
            "disposition": disposition,
            "weight": weight,
            "reason": reason,
            "new_id": SUCCESSOR.get(pkg) if disposition in ("relabel", "downweight") else None,
            "action_signature": signature,
            "expect_outcome": expect.get("outcome"),
            "clone_group_size": clones,
            "label_batch_size": batch_size,
            "changed": changed[:12],
            "text": text,
        })

    dest = OUT / "audit" / "migration.jsonl"
    with dest.open("w", encoding="utf-8", newline="\n") as fh:
        for row in out:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")

    summary = {
        "rows": len(out),
        "unique_old_ids": len({r["old_id"] for r in out}),
        "by_disposition": dict(tally),
        "effective_weight": {k: round(v, 1) for k, v in tally_weight.items()},
        "reasons": {k: dict(v.most_common(6)) for k, v in why.items()},
        "successor_map": SUCCESSOR,
        "file": str(dest.relative_to(REPO)).replace("\\", "/"),
    }
    (OUT / "audit" / "migration-summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""规则层对照：把成品里的口令过一遍 `parser.py` 的规则层，看与金标是否同向。

用途有两个：
1. 验收报告里给出「规则层与金标一致率」，说明新语料补的正是规则层做反的那部分；
2. 把反向样例抽出来写进问题清单，交规则维护者修。

    python "tools/voice/语料补充计划/全量交付/工具/规则对照.py" [--limit 2000] [--write]
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parents[3]
sys.path.insert(0, str(REPO / "tools" / "voice"))

import parser as P  # noqa: E402

TARGETS = P.load_targets()


def gold_op(plan: dict):
    ops = plan.get("ops") or []
    if len(ops) != 1:
        return None
    op = ops[0]
    if op.get("kind") != "tune":
        return None
    return (op["target"], op["direction"])


def rule_op(plan: dict | None):
    if not isinstance(plan, dict):
        return None
    ops = plan.get("ops") or []
    if len(ops) != 1:
        return None
    op = ops[0]
    if op.get("kind") != "tune":
        return None
    return (op.get("target"), op.get("direction"))


def main() -> int:
    limit = 2000
    if "--limit" in sys.argv:
        limit = int(sys.argv[sys.argv.index("--limit") + 1])
    write = "--write" in sys.argv

    path = OUT / "sft" / "train.jsonl"
    if not path.exists():
        print("缺 sft/train.jsonl")
        return 1

    stats = Counter()
    mismatches: list[dict] = []
    with path.open(encoding="utf-8") as fh:
        for i, line in enumerate(fh):
            if i >= limit:
                break
            row = json.loads(line)
            gold = gold_op(row["plan"])
            if gold is None:
                continue
            parsed = P.parse(row["text"], targets=TARGETS)
            got = rule_op(parsed)
            if got is None:
                stats["rule-miss"] += 1
                continue
            if got == gold:
                stats["agree"] += 1
            elif got[0] == gold[0]:
                stats["same-target-wrong-direction"] += 1
                mismatches.append({
                    "id": row["id"], "text": row["text"], "gold": gold, "rule": got, "kind": "direction",
                })
            else:
                stats["different-target"] += 1
                mismatches.append({
                    "id": row["id"], "text": row["text"], "gold": gold, "rule": got, "kind": "target",
                })

    total = sum(stats.values())
    compare = stats["agree"] + stats["same-target-wrong-direction"] + stats["different-target"]
    print(f"抽样 {total} 条（单 tune 动作）")
    for key, value in stats.most_common():
        print(f"  {key}: {value}")
    if compare:
        print(f"规则层与金标一致率：{stats['agree'] / compare:.1%}（分母 = 规则层也给出单 tune 的 {compare} 条）")

    artifact = {
        "sample": total,
        "stats": dict(stats),
        "agreement": (stats["agree"] / compare) if compare else None,
        "mismatches": mismatches[:200],
    }
    if write:
        (OUT / "清单" / "规则对照.json").write_text(
            json.dumps(artifact, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        print("写入 清单/规则对照.json")
    for item in mismatches[:8]:
        print(f"  {item['id']} {item['text']} 金标={item['gold']} 规则={item['rule']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

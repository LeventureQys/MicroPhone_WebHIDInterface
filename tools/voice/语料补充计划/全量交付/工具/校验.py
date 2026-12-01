"""全量交付校验：逐行过项目 schema 与 validate_plan，并核对成品与清单一致。

    python "tools/voice/语料补充计划/全量交付/工具/校验.py" [--limit N]

退出码 1 = 有问题。
"""

from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parents[3]
sys.path.insert(0, str(REPO / "tools" / "voice"))

import llm  # noqa: E402

SCHEMA = json.loads((REPO / "tools/voice/schema/voice-plan.schema.json").read_text(encoding="utf-8"))
WHITELIST = llm.load_whitelist(REPO / "tools/voice/schema/targets.json")
TARGETS = json.loads((REPO / "tools/voice/schema/targets.json").read_text(encoding="utf-8"))
PARAM_IDS = set(TARGETS["paramIds"])

FILES = {
    "train": OUT / "sft" / "train.jsonl",
    "dev": OUT / "sft" / "holdout.jsonl",
    "test": OUT / "sealed" / "test.jsonl",
}


def rows_of(path: Path, limit: int | None):
    if not path.exists():
        return
    with path.open(encoding="utf-8") as fh:
        for i, line in enumerate(fh):
            if limit is not None and i >= limit:
                break
            if not line.strip():
                continue
            yield i + 1, json.loads(line)


def main() -> int:
    limit = None
    if "--limit" in sys.argv:
        limit = int(sys.argv[sys.argv.index("--limit") + 1])

    problems: list[str] = []
    ids: dict[str, str] = {}
    counts: dict[str, int] = {}
    shapes: Counter = Counter()
    states: Counter = Counter()
    plans_status: Counter = Counter()
    by_pkg: dict[str, Counter] = defaultdict(Counter)
    texts = {k: set() for k in FILES}

    for split, path in FILES.items():
        n = 0
        for lineno, row in rows_of(path, limit):
            n += 1
            where = f"{split}:{lineno}"
            keys = set(row)
            if keys != {"id", "text", "state", "plan", "family"}:
                problems.append(f"{where} 键集不对：{sorted(keys)}")
                continue
            if row["id"] in ids:
                problems.append(f"{where} ID 重复：{row['id']}（另见 {ids[row['id']]}）")
            ids[row["id"]] = where
            if not row["id"].startswith(("T01-", "T02-", "T03-", "T04-", "T05-", "T06-", "T07-", "T08-", "T09-", "T10-")):
                problems.append(f"{where} ID 前缀不对：{row['id']}")
            if not row["id"].startswith(f"{row['id'][:3]}-{split}-"):
                problems.append(f"{where} ID 与分区不一致：{row['id']}")
            if not isinstance(row["text"], str) or not row["text"].strip():
                problems.append(f"{where} text 为空")
            state = row["state"]
            if not isinstance(state, dict):
                problems.append(f"{where} state 不是字典")
            else:
                states[len(state)] += 1
                unknown = set(state) - PARAM_IDS
                if unknown:
                    problems.append(f"{where} state 含未知键：{sorted(unknown)[:3]}")
            errors = llm.schema_errors(row["plan"], SCHEMA)
            if errors:
                problems.append(f"{where} schema：{errors[0]}")
            checked, notes = llm.validate_plan(row["plan"], whitelist=WHITELIST)
            if checked is None:
                problems.append(f"{where} validate_plan：{notes}")
            elif checked != row["plan"]:
                problems.append(f"{where} validate_plan 会改写：{notes}")
            plans_status[row["plan"].get("status")] += 1
            pkg = row["id"][:3]
            by_pkg[f"{pkg}-{split}"][row["id"][:3]] += 1
            key = row["text"].strip()
            if key in texts[split]:
                problems.append(f"{where} 分区内重复文本：{key}")
            texts[split].add(key)
            shapes[len(row["text"])] += 1
        counts[split] = n
        print(f"{split}: {n} 行")

    # 泄漏检查
    train_texts = texts["train"]
    for split in ("dev", "test"):
        leak = texts[split] & train_texts
        if leak:
            problems.append(f"{split} 有 {len(leak)} 条与 train 重复，例如：{next(iter(leak))}")

    # 清单一致性
    manifest_path = OUT / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for split, expected in (("train", 120000), ("dev", 2400), ("test", 3600)):
            got = manifest["counts"][split]
            if got != counts.get(split, 0):
                problems.append(f"manifest.counts.{split}={got} 与实际 {counts.get(split, 0)} 不一致")
            if counts.get(split, 0) > expected:
                problems.append(f"{split} 超过目标：{counts.get(split, 0)} > {expected}")
    else:
        problems.append("缺 manifest.json")

    # 审校分片可回查
    for split in ("train", "dev"):
        review_dir = OUT / "review" / split
        if not review_dir.exists():
            problems.append(f"缺审校目录 review/{split}")
    if not (OUT / "sealed" / "review").exists():
        problems.append("缺审校目录 sealed/review")

    print("\n状态分布：", dict(plans_status))
    print("state 键数分布：", dict(states))
    print("逐包：")
    for key in sorted(by_pkg):
        print(" ", key, dict(by_pkg[key]))

    print("\n=== 校验结论 ===")
    if problems:
        print(f"发现 {len(problems)} 个问题（只显示前 40 条）：")
        print("\n".join(problems[:40]))
        return 1
    print(f"全部通过：{sum(counts.values())} 行；schema + validate_plan + ID/分区/泄漏/清单均一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

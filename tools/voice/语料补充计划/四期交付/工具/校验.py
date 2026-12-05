"""四期交付校验：逐行过项目 schema 与 validate_plan，并核对配额、去重与泄漏。

    python "tools/voice/语料补充计划/四期交付/工具/校验.py" [--limit N]

退出码 1 = 有问题。

与「全量交付」的 校验.py 的差别：
  - 包号是 A–F，训练集里还混着旧库复用行（ID 形如 `A-train-R000001`）；
  - **同一分区允许同文多行**，但仅在「状态不同、期望因此不同」时才算合法——
    任务书 §六 明确要求同句换初态的反事实对留在同一分区；
  - 额外核对 30 格配额、六包数量、dev/test 与 train 的文本泄漏。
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

PACKAGES = ["A", "B", "C", "D", "E", "F"]
FILES = {
    "train": OUT / "sft" / "train.jsonl",
    "dev": OUT / "sft" / "holdout.jsonl",
    "test": OUT / "sealed" / "test.jsonl",
}
QUOTA = {
    "A": {"train": 30000, "dev": 600, "test": 900},
    "B": {"train": 24000, "dev": 480, "test": 720},
    "C": {"train": 18000, "dev": 360, "test": 540},
    "D": {"train": 18000, "dev": 360, "test": 540},
    "E": {"train": 18000, "dev": 360, "test": 540},
    "F": {"train": 12000, "dev": 240, "test": 360},
}
TOTAL = {"train": 120000, "dev": 2400, "test": 3600}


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
    by_pkg: dict[str, Counter] = defaultdict(Counter)
    plans_status: Counter = Counter()
    state_shapes: Counter = Counter()
    texts: dict[str, dict[str, dict]] = {k: {} for k in FILES}   # split -> text -> state 摘要
    dup_same_state = 0
    dup_diff_state = 0
    reuse = 0

    for split, path in FILES.items():
        n = 0
        for lineno, row in rows_of(path, limit):
            n += 1
            where = f"{split}:{lineno}"
            keys = set(row)
            if keys != {"id", "text", "state", "plan", "family"}:
                problems.append(f"{where} 键集不对：{sorted(keys)}")
                continue
            rid = row["id"]
            if rid in ids:
                problems.append(f"{where} ID 重复：{rid}（另见 {ids[rid]}）")
            ids[rid] = where
            if rid[:1] not in PACKAGES:
                problems.append(f"{where} 包号不对：{rid}")
            if not rid.startswith(f"{rid[:1]}-{split}-"):
                problems.append(f"{where} ID 与分区不一致：{rid}")
            if "-R" in rid:
                reuse += 1
            if not isinstance(row["text"], str) or not row["text"].strip():
                problems.append(f"{where} text 为空")
            state = row["state"]
            if not isinstance(state, dict):
                problems.append(f"{where} state 不是字典")
                continue
            state_shapes[len(state)] += 1
            unknown = set(state) - PARAM_IDS
            if unknown:
                problems.append(f"{where} state 含未知键：{sorted(unknown)[:3]}")
            if len(state) != 72:
                problems.append(f"{where} state 键数 {len(state)} ≠ 72")
            errors = llm.schema_errors(row["plan"], SCHEMA)
            if errors:
                problems.append(f"{where} schema：{errors[0]}")
            checked, notes = llm.validate_plan(row["plan"], whitelist=WHITELIST)
            if checked is None:
                problems.append(f"{where} validate_plan：{notes}")
            elif checked != row["plan"]:
                problems.append(f"{where} validate_plan 会改写：{notes}")
            plans_status[row["plan"].get("status")] += 1
            by_pkg[f"{rid[:1]}-{split}"][rid[:1]] += 1
            key = row["text"].strip()
            digest = json.dumps(state, sort_keys=True, ensure_ascii=False)
            prev = texts[split].get(key)
            if prev is None:
                texts[split][key] = {"state": digest, "ids": [rid]}
            else:
                # 同文多行：只有状态不同（期望因此不同）才合法
                if prev["state"] == digest:
                    dup_same_state += 1
                    problems.append(f"{where} 同分区同文同状态：{key}")
                else:
                    dup_diff_state += 1
                prev["ids"].append(rid)
        counts[split] = n
        print(f"{split}: {n} 行")

    # 泄漏
    for a in ("dev", "test"):
        for b in ("train", "test", "dev"):
            if a == b:
                continue
            leak = set(texts[a]) & set(texts[b])
            if a < b or b == "train":
                if leak:
                    problems.append(f"{a} 与 {b} 有 {len(leak)} 条同文，例如：{next(iter(leak))}")

    # 配额
    for pkg in PACKAGES:
        for split in ("train", "dev", "test"):
            got = by_pkg.get(f"{pkg}-{split}", Counter()).get(pkg, 0)
            want = QUOTA[pkg][split]
            if got != want:
                problems.append(f"{pkg}-{split} 配额 {got}/{want}")

    # 清单一致性
    manifest_path = OUT / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for split, expected in TOTAL.items():
            got = manifest["counts"][split]
            if got != counts.get(split, 0):
                problems.append(f"manifest.counts.{split}={got} 与实际 {counts.get(split, 0)} 不一致")
            if counts.get(split, 0) > expected:
                problems.append(f"{split} 超过目标：{counts.get(split, 0)} > {expected}")
        if manifest.get("gate", {}).get("pass") is not True:
            problems.append("manifest 里数据闸门未通过")
    else:
        problems.append("缺 manifest.json")

    # 交付目录齐备
    for rel in ("review/train", "review/dev", "sealed/review", "audit/migration.jsonl",
                "audit/quarantine.jsonl", "audit/data-gate.json", "dev/cases.jsonl",
                "research/style-cards.jsonl"):
        if not (OUT / rel).exists():
            problems.append(f"缺交付物 {rel}")

    print("\n状态分布：", dict(plans_status))
    print("state 键数分布：", dict(state_shapes))
    print(f"复用行（ID 含 -R）：{reuse}")
    print(f"同分区同文：状态不同 {dup_diff_state} 行（合法反事实对）／状态相同 {dup_same_state} 行（不合法）")
    print("逐包：")
    for key in sorted(by_pkg):
        print(" ", key, dict(by_pkg[key]))

    print("\n=== 校验结论 ===")
    if problems:
        print(f"发现 {len(problems)} 个问题（只显示前 40 条）：")
        print("\n".join(problems[:40]))
        return 1
    print(f"全部通过：{sum(counts.values())} 行；schema + validate_plan + 配额/ID/泄漏/清单均一致")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

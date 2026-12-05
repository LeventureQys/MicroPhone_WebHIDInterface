"""词库索引与冲突探测：把 r2 生成器实际用到的说法按维度归类，找出跨维度重复说法。

用途：r2 的原文完全由固定词库拼接而成，因此「原文里出现的说法属于哪个维度」可以用
精确子串判定，不必猜语义。冲突说法（同一句话同时属于两个维度）正是旧包方向标签的
系统性风险点，需要逐条登记。
"""
import json
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
V1 = ROOT.parent / "四期交付"
TMP = ROOT / "临时"
LEX = {p: json.loads((V1 / f"工具/词库/{p}.json").read_text(encoding="utf-8")) for p in "ABCDEF"}

# 生成器实际会去取的桶（设计.py select() 只在这些 key 上取值）
USED_KEYS = ["clarity.more", "clarity.less", "noiseFloor.less", "warmth.more",
             "warmth.less", "compression.more", "gate.more", "gate.less", "limiter.more"]
# 词库里有、但 设计.py 一次都没取过的桶（覆盖缺口，r3 的 G 包要接手）
UNUSED_KEYS = ["noiseFloor.more", "compression.less", "sibilance.less", "loudness.more",
               "limiter.less", "brightness.more", "brightness.less", "lowEnd.more"]


def bank_index():
    index = defaultdict(set)
    for pkg, d in LEX.items():
        for key, clauses in d.get("symptom", {}).items():
            for clause in clauses:
                index[clause].add(f"{pkg}:{key}")
    return index


def main():
    index = bank_index()
    used = {c: sorted(s) for c, s in index.items() if any(k.split(":")[1] in USED_KEYS for k in s)}
    unused = {c: sorted(s) for c, s in index.items() if not any(k.split(":")[1] in USED_KEYS for k in s)}
    cross = {c: s for c, s in index.items() if len({k.split(":")[1] for k in s}) > 1}
    by_dim = Counter()
    for clause, srcs in used.items():
        for dim in {s.split(":")[1] for s in srcs}:
            by_dim[dim] += 1
    report = dict(
        clauses_total=len(index),
        clauses_used=len(used),
        clauses_unused=len(unused),
        used_by_dimension=dict(by_dim),
        cross_dimension=dict(sorted(cross.items())),
        unused_by_dimension=dict(sorted(Counter(
            dim for srcs in unused.values() for dim in {x.split(":")[1] for x in srcs}).items())),
        protect_banks={p: sorted(LEX[p].get("protect", {})) for p in LEX},
        unusedSamples={k: LEX[[p for p in LEX if k in LEX[p].get("symptom", {})][0]]["symptom"][k][:6] for k in UNUSED_KEYS},
    )
    (TMP / "词库索引.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps({k: v for k, v in report.items() if k not in ("unusedSamples",)}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()

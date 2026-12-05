"""r3 逐行审计与迁移决策。

旧包原文由固定词库拼接，因此「原文在要求调哪个维度、哪个方向」可以用精确说法匹配还原，
不必猜语义。每一步只做四件事，分别计数：

1. 出现某个词（cue）        —— 说法命中，属于某维度某方向；
2. 该字段被保护（protect）   —— 原文说了保持／别动；
3. 实际要求调它（request）   —— cue 与 plan 的动作一致；
4. 最后调到了什么值（delta） —— 执行器重放后的真实变化。

运行：python 审计.py --probe   # 只统计不写文件
      python 审计.py           # 写 临时/迁移-<split>.jsonl
"""
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VOICE = ROOT.parents[1]
REV = ROOT.parent / "四期修订/版本/c5cae8dc7bfa901a"
V1 = ROOT.parent / "四期交付"
TMP = ROOT / "临时"
TMP.mkdir(exist_ok=True)
LEX = {p: json.loads((V1 / f"工具/词库/{p}.json").read_text(encoding="utf-8")) for p in "ABCDEF"}

# 设计.py 实际取用的桶 → (维度, 方向)。没有 lowEnd/loudness/brightness 等桶，这是覆盖缺口本身。
USED = {
    "clarity.more": ("clarity", "more"),
    "clarity.less": ("clarity", "less"),
    "noiseFloor.less": ("noiseFloor", "less"),
    "warmth.more": ("warmth", "more"),
    "warmth.less": ("warmth", "less"),
    "compression.more": ("compression", "more"),
    "gate.more": ("gate", "more"),
    "gate.less": ("gate", "less"),
    "limiter.more": ("limiter", "more"),
}
# 词库里有、设计从未取用的桶：r3 的 G 包接手，旧行不因「文体接近」被错标。
UNUSED = {
    "noiseFloor.more": ("noiseFloor", "more"), "compression.less": ("compression", "less"),
    "sibilance.less": ("sibilance", "less"), "loudness.more": ("loudness", "more"),
    "limiter.less": ("limiter", "less"), "brightness.more": ("brightness", "more"),
    "brightness.less": ("brightness", "less"), "lowEnd.more": ("lowEnd", "more"),
}
# 生成器写进原话的保持句（HOLD），与 contract 的 preservesOf 对齐
HOLD = {
    "eq": "厚薄和明暗保持原样", "enc": "周围那层声响请留着", "comp": "大声轻声的表演要保留",
    "high": "高频别动", "mic": "麦克风要一直收音", "loud": "总音量留在原来的位置",
    "gate": "停顿的收尾照旧",
}
HELD = {  # 与 验算.mjs 的 held 表一致
    "eq": re.compile(r"^eq\."), "enc": re.compile(r"^enc\."), "comp": re.compile(r"^comp\."),
    "gate": re.compile(r"^noisegate\."), "high": re.compile(r"^eq\.band[67]\."),
    "mic": re.compile(r"^mic\."), "loud": re.compile(r"^comp\.MakeUpGain$"),
}


def cue_index():
    index = []
    for pkg, data in LEX.items():
        for key, clauses in data.get("symptom", {}).items():
            if key in USED:
                dim, direction = USED[key]
                index.append((clause_cls(key), clauses, dim, direction))
            elif key in UNUSED:
                dim, direction = UNUSED[key]
                index.append((clause_cls(key), clauses, dim, direction))
    return index


def clause_cls(key):
    return key


def build_matcher():
    """长说法优先，避免「低音少」被「低音」截断。"""
    entries = []
    for key, clauses, dim, direction in cue_index():
        for clause in clauses:
            entries.append((clause, dim, direction, key))
    entries.sort(key=lambda e: -len(e[0]))
    return entries


MATCHER = build_matcher()
USED_KEYS = {k for k in USED}
ALL_CUES = {c: (dim, direction, key) for c, dim, direction, key in MATCHER}


def decode(text):
    """原文 → (cue 集合, 命中的说法)。被更长说法覆盖的位置不再重复计。"""
    taken = [False] * len(text)
    cues = []
    hits = []
    for clause, dim, direction, key in MATCHER:
        start = text.find(clause)
        while start >= 0:
            end = start + len(clause)
            if not any(taken[start:end]):
                for i in range(start, end):
                    taken[i] = True
                cues.append((dim, direction, key))
                hits.append(clause)
            start = text.find(clause, start + 1)
    return sorted(set(cues)), sorted(set(hits))


def protects(text):
    return sorted({key for key, phrase in HOLD.items() if phrase in text})


def plan_targets(plan):
    return {(o["target"], o["direction"]) for o in plan.get("ops", []) if o.get("kind") == "tune"}


def plan_fields(plan, state):
    """执行器语义的近似：tune/set/offset/eq 会写到哪些参数 id。"""
    fields = set()
    for o in plan.get("ops", []):
        if o.get("kind") in ("set", "offset"):
            fields.add(o["param"])
        elif o.get("kind") == "eq":
            if o.get("band"):
                fields.add(f"eq.band{o['band']}.gain")
            elif o.get("centerHz") is not None:
                fields.add("eq.centerHz")
    return fields


def classify(row):
    """返回 (decision, reasons, intent)。decision ∈ keep/relabel/isolate。"""
    text = row.get("raw") or row["text"]
    plan = row["plan"]
    cues, hits = decode(text)
    cue_dims = {(dim, direction) for dim, direction, _ in cues}
    cue_targets = {dim for dim, _ in cue_dims}
    plan_dims = plan_targets(plan)
    plan_target_set = {t for t, _ in plan_dims}
    reasons = []

    # 1) 同维度反方向：原文要求增加，计划写减少（或反之）——反向错标，必须改。
    for dim in sorted(cue_targets & plan_target_set):
        want = {d for x, d in cue_dims if x == dim}
        have = {d for x, d in plan_dims if x == dim}
        if want and have and not (want & have):
            reasons.append(f"方向反向:{dim}:{'/'.join(sorted(want))}->{'/'.join(sorted(have))}")

    # 2) 原文点名了某个维度，计划完全没动它——目标漏标。
    for dim in sorted(cue_targets - plan_target_set):
        if plan["status"] != "ok":
            reasons.append(f"应答类型:{dim}:{plan['status']}")
        else:
            reasons.append(f"目标漏标:{dim}")

    # 3) 计划动了原文没要求的维度——多标。
    for dim in sorted(plan_target_set - cue_targets):
        # 只作观察项：v1 沿用句与开发集措辞不在词库里，解码不到不等于标错。
        reasons.append(f"观察-目标多标:{dim}")

    # 4) 原文说保持，计划却写被保护字段——禁改项写入。
    for key in protects(text):
        for field in plan_fields(plan, row["state"]):
            if HELD[key].search(field):
                reasons.append(f"禁改项写入:{key}:{field}")

    # 5) 状态与「已经开着/关着」的说法矛盾（原文没写的记 0，不罚）。
    for key, phrase in (("comp.Enable", "压缩先关着"), ("noisegate.Enable", "噪声门先关")):
        if phrase in text and row["state"].get(key) != 0:
            reasons.append(f"状态矛盾:{key}")

    if not reasons:
        decision = "keep"
    elif any(r.startswith(("方向反向", "目标漏标", "禁改项写入")) for r in reasons):
        decision = "isolate" if any(r.startswith("目标漏标") for r in reasons) else "relabel"
    else:
        decision = "keep"
    intent = dict(cues=[f"{d}:{x}" for d, x in cue_dims], hits=hits, protect=protects(text))
    return decision, reasons, intent


def split_rows(name):
    with (REV / name).open(encoding="utf8") as f:
        for line in f:
            yield json.loads(line)


def audit_file(name, split):
    stat = Counter()
    reason_counter = Counter()
    by_family = defaultdict(Counter)
    samples = defaultdict(list)
    out = []
    for row in split_rows(name):
        decision, reasons, intent = classify(row)
        stat[decision] += 1
        for r in reasons:
            reason_counter[r.split(":")[0]] += 1
        by_family[row["family"]][decision] += 1
        if decision != "keep" and len(samples[decision]) < 25:
            samples[decision].append(dict(id=row["id"], family=row["family"], reasons=reasons, raw=row.get("raw", "")[:90]))
        out.append(dict(id=row["id"], split=split, decision=decision, reasons=reasons, intent=intent))
    return dict(stat=dict(stat), reasons=dict(reason_counter),
                byFamily={k: dict(v) for k, v in by_family.items()}, samples=dict(samples)), out


if __name__ == "__main__":
    probe = "--probe" in sys.argv
    report = {}
    allrows = []
    for name, split in [("sft/train.jsonl", "train"), ("sft/holdout.jsonl", "dev")]:
        rep, rows = audit_file(name, split)
        report[split] = rep
        allrows.extend(rows)
        print(split, json.dumps(rep["stat"], ensure_ascii=False), json.dumps(rep["reasons"], ensure_ascii=False), flush=True)
    (TMP / "审计-探针.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    if not probe:
        with (TMP / "迁移-草稿.jsonl").open("w", encoding="utf8", newline="\n") as f:
            for row in allrows:
                f.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")
    print("samples:", json.dumps({k: v[:6] for k, v in report["train"]["samples"].items()}, ensure_ascii=False, indent=1)[:3000])

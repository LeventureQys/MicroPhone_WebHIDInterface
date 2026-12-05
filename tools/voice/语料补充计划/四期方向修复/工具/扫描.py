"""冻结版逐行扫描：把"出现词 / 被保护 / 真要求 / 落到什么值"四件事分开计数。

只读冻结目录，不写版本目录。所有计数落 `临时/扫描-<名称>.json`，供迁移与验收报告引用。
运行：& .\\tools\\voice\\.venv-train\\Scripts\\python.exe tools\\voice\\语料补充计划\\四期方向修复\\工具\\扫描.py
"""
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VOICE = ROOT.parents[1]
REV = ROOT.parent / "四期修订/版本/c5cae8dc7bfa901a"
TMP = ROOT / "临时"
TMP.mkdir(exist_ok=True)

LOW_WORDS = re.compile(r"低音|低频|重低音|下潜|轰|轰隆")
LOUD_WORDS = re.compile(r"总音量|整体音量|音量|响度")
COMP_WORDS = re.compile(r"压缩")
EQ3 = "eq.band3.gain"


def rows(name):
    with (REV / name).open(encoding="utf8") as f:
        for line in f:
            yield json.loads(line)


def opsig(plan):
    return tuple(sorted((o.get("kind"), o.get("target") or o.get("param"), o.get("direction")) for o in plan.get("ops", [])))


def scan_train():
    stat = Counter()
    targets = Counter()
    pair = Counter()
    lowend_rows = Counter()
    lowend_texts = []
    loud_rows = 0
    comp_rows = 0
    fam = Counter()
    status = Counter()
    strength = Counter()
    lowend_by_bucket = Counter()
    for r in rows("sft/train.jsonl"):
        plan = r["plan"]
        ops = plan.get("ops", [])
        stat["rows"] += 1
        status[plan["status"]] += 1
        fam[r["family"]] += 1
        text = r["text"]
        mentions_low = bool(LOW_WORDS.search(text))
        if mentions_low:
            stat["textMentionsLow"] += 1
        if LOUD_WORDS.search(text):
            loud_rows += 1
        if COMP_WORDS.search(text):
            comp_rows += 1
        row_targets = [(o.get("kind"), o.get("target"), o.get("direction")) for o in ops if o.get("kind") == "tune"]
        for kind, target, direction in row_targets:
            targets[target] += 1
            strength[f"{target}/{direction}/{o_strength(ops, target, direction)}"] += 1
        if any(t == "lowEnd" for _, t, _ in row_targets):
            stat["planHasLowEnd"] += 1
            bucket = "-".join(r["id"].split("-")[:3])
            lowend_by_bucket[bucket] += 1
            for kind, target, direction in row_targets:
                if target == "lowEnd":
                    lowend_rows[direction] += 1
                    if len(lowend_texts) < 40:
                        lowend_texts.append({"id": r["id"], "direction": direction, "text": text})
        bysig(r, pair, ops)
        stat["textMentionsLow_planLowEnd"] += int(mentions_low and any(t == "lowEnd" for _, t, _ in row_targets))
        stat["textMentionsLow_noPlanLowEnd"] += int(mentions_low and not any(t == "lowEnd" for _, t, _ in row_targets))
    out = dict(rows=stat["rows"], status=dict(status), family=dict(fam.most_common()),
               textMentionsLow=stat["textMentionsLow"], planHasLowEnd=stat["planHasLowEnd"],
               mentionsLowWithPlan=stat["textMentionsLow_planLowEnd"],
               mentionsLowWithoutPlan=stat["textMentionsLow_noPlanLowEnd"],
               textMentionsLoud=loud_rows, textMentionsComp=comp_rows,
               lowEndDirections=dict(lowend_rows), lowEndByBucket=dict(lowend_by_bucket),
               tuneTargets=dict(targets.most_common()), strengths=dict(strength),
               distinctOpSignatures=len(pair), topSignatures=dict(pair.most_common(25)),
               lowEndSamples=lowend_texts)
    return out


def o_strength(ops, target, direction):
    for o in ops:
        if o.get("kind") == "tune" and o.get("target") == target and o.get("direction") == direction:
            return o.get("strength")
    return "?"


def bysig(r, pair, ops):
    pair["|".join(str(part) for part in opsig(r["plan"]))] += 1


def scan_dev():
    out = {}
    for name, key in [("sft/holdout.jsonl", "holdout"), ("sealed/test.jsonl", "sealed"), ("dev/cases.jsonl", "devCases")]:
        c = Counter()
        directions = Counter()
        for r in rows(name):
            plan = r.get("plan") or {}
            c["rows"] += 1
            c["status/" + plan.get("status", "?")] += 1
            for o in plan.get("ops", []):
                if o.get("kind") == "tune":
                    directions[o.get("target") + "/" + o.get("direction")] += 1
        out[key] = dict(counts=dict(c), directions=dict(directions.most_common(20)))
    return out


def audit_rows():
    """审校记录里的 reference（case）在哪些行要求了低音方向。"""
    c = Counter()
    for r in rows("review/train.jsonl"):
        case = r["case"]
        if case.get("signed", {}).get(EQ3):
            c["signedBand3"] += 1
            c["signedBand3/" + ("+" if case["signed"][EQ3] > 0 else "-")] += 1
            if r["id"].startswith("A-"):
                c["signedBand3_A"] += 1
        if case.get("exact", {}).get(EQ3) is not None:
            c["exactBand3"] += 1
        if case.get("curve"):
            c["curve"] += 1
    return dict(c)


if __name__ == "__main__":
    report = dict(revision=str(REV.relative_to(VOICE.parents[1])),
                  train=scan_train(), splits=scan_dev(), audit=audit_rows())
    target = TMP / "扫描-r2.json"
    target.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps({k: v for k, v in report["train"].items() if k != "lowEndSamples"}, ensure_ascii=False, indent=1)[:4000])
    print(json.dumps(report["splits"], ensure_ascii=False, indent=1)[:2000])
    print(json.dumps(report["audit"], ensure_ascii=False, indent=1))
    print("written", target, file=sys.stderr)

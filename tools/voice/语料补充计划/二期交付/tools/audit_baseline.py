#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""二期 · 一期统计复现（任务书 §1 / §2.3）。

只读一期产物，不修改任何旧文件。输出 `audit/baseline.json` 与 `audit/baseline.md`。

刻意做成"可重算"的：所有口径在 METRICS 里写成一项一项，报告里逐项给出定义、
分子、分母与原始文件名，别人换台机器跑同一条命令应得到同一组数。

用法（仓库根）：
    python "tools/voice/语料补充计划/二期交付/tools/audit_baseline.py"
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
PHASE1 = OUT.parent / "全量交付"
REPO = OUT.parent.parent.parent.parent

# ---------------------------------------------------------------------------
# L1 动作 → 顶层字段组
# ---------------------------------------------------------------------------
# 「字段首段」= paramId 第一个点之前的部分。eq 的 7 段共用一个组，
# 这样「两个 EQ 段都有变化」不会被误计成跨模块（任务书 §1 第 2 行）。
EQ_FIELDS = ("type", "freq", "gain", "q")
EQ_KEY_RE = re.compile(r"^eq\.band([1-7])\.(type|freq|gain|q)$")

GROUP_ZH = {
    "mic": "输入静音",
    "hp": "监听",
    "enc": "环境降噪",
    "eq": "七段 EQ",
    "comp": "宽带压缩",
    "limit": "限幅",
    "noisegate": "噪声门",
    "drc3": "三分频动态",
    "rgb": "灯效",
    "gain": "硬件增益（只读）",
    "micLevel": "电平（只读）",
}


def group_of(param: str) -> str:
    if param.startswith("eq.band"):
        return "eq"
    return param.split(".", 1)[0]


def eq_parts(param: str):
    m = EQ_KEY_RE.match(param)
    if not m:
        return None
    return int(m.group(1)), m.group(2)


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def iter_jsonl(path: Path):
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                yield json.loads(line)


def counter_dict(c: Counter) -> dict:
    return {str(k): int(v) for k, v in sorted(c.items(), key=lambda kv: (-kv[1], str(kv[0])))}


def pct(num: int, den: int) -> float | None:
    return round(num / den, 6) if den else None


# ---------------------------------------------------------------------------
# 角色词 / ASR 候选字面检索（§1 第 6 行）
# ---------------------------------------------------------------------------
LITERALS = ["御姐", "萝莉", "正太", "青叔", "亲书", "低层", "低沉", "磁性"]

# 四类 EQ 字段"只动一个"的口径：该行 expect.delta 里出现的 EQ 字段集合
def eq_field_set(delta: dict) -> frozenset:
    out = set()
    for key, value in delta.items():
        if not value:
            continue
        parts = eq_parts(key)
        if parts:
            out.add(parts[1])
    return frozenset(out)


def main() -> int:
    train_path = PHASE1 / "sft" / "train.jsonl"
    holdout_path = PHASE1 / "sft" / "holdout.jsonl"
    test_path = PHASE1 / "sealed" / "test.jsonl"
    for p in (train_path, holdout_path, test_path):
        if not p.exists():
            print(f"缺文件：{p}", file=sys.stderr)
            return 1

    report: dict = {
        "v": 1,
        "generated_at": None,
        "repo": str(REPO),
        "inputs": {},
        "row_counts": {},
        "actions": {},
        "t01": {},
        "multi_group": {},
        "t04": {},
        "eq_type": {},
        "literals": {},
        "packages": {},
        "seeds": {},
        "replay": {},
        "notes": [],
    }

    # ---------------------------------------------------------------- 文件哈希
    for name, p in (
        ("sft/train.jsonl", train_path),
        ("sft/holdout.jsonl", holdout_path),
        ("sealed/test.jsonl", test_path),
    ):
        report["inputs"][name] = {
            "bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        }
    for extra in (
        "review/train",
        "review/dev",
        "sealed/review",
        "shards",
        "cells",
        "seeds",
        "工具",
        "清单",
        "knowledge",
    ):
        d = PHASE1 / extra
        files = sorted(x for x in d.rglob("*") if x.is_file())
        digest = hashlib.sha256()
        for f in files:
            digest.update(f.relative_to(PHASE1).as_posix().encode("utf-8"))
            digest.update(hashlib.sha256(f.read_bytes()).hexdigest().encode("ascii"))
        report["inputs"][extra + "/（清单哈希）"] = {
            "files": len(files),
            "bytes": sum(f.stat().st_size for f in files),
            "sha256": digest.hexdigest(),
        }

    # ------------------------------------------------- 主循环：review/train 全量
    action_counts = Counter()
    kind_counts = Counter()
    ops_len_by_pkg = defaultdict(Counter)
    status_counts = Counter()
    outcome_counts = Counter()
    source_counts = Counter()
    group_counts = Counter()
    t01_eq_only = 0
    t01_no_diff = 0
    t01_rows = 0
    t07_recipe_single = 0
    t07_rows = 0
    multi_group_rows = []
    multi_group_by_pkg = Counter()
    t04_field_only = Counter()
    t04_multi_field = 0
    t04_rows = 0
    t04_no_diff = 0
    type_rows = 0
    type_value_counts = Counter()
    type_by_pkg = Counter()
    literal_hits = {w: 0 for w in LITERALS}
    literal_examples = {w: [] for w in LITERALS}
    literal_by_pkg = {w: Counter() for w in LITERALS}
    seed_counts = Counter()
    seed_pkgs = defaultdict(set)
    pkgs = defaultdict(lambda: {
        "rows": 0,
        "actions": Counter(),
        "status": Counter(),
        "delta_groups": Counter(),
        "source_type": Counter(),
        "outcome": Counter(),
        "families": Counter(),
        "recipes": Counter(),
    })
    id_seen = set()
    dup_ids = 0
    text_counts = Counter()
    # 任务书 §1 明确「统计以 sft/train.jsonl 的最终 ID 为准」，所以先把这个 ID 集合读出来。
    # review/train 里多出来的行（导出时被筛掉的行）单独报，不进任何分母。
    final_ids: set[str] = set()
    for row in iter_jsonl(train_path):
        final_ids.add(row.get("id", ""))
    review_only_ids: set[str] = set()
    review_files = sorted((PHASE1 / "review" / "train").glob("*.jsonl"))
    if not review_files:
        print("review/train 下没有 jsonl", file=sys.stderr)
        return 1
    for path in review_files:
        for row in iter_jsonl(path):
            rid = row.get("id", "")
            if rid in id_seen:
                dup_ids += 1
            id_seen.add(rid)
            if rid not in final_ids:
                review_only_ids.add(rid)
                continue
            pkg = row.get("_pkg") or rid[:3]
            plan = row.get("plan") or {}
            ops = plan.get("ops") or []
            delta = ((row.get("expect") or {}).get("delta")) or {}
            text = row.get("text") or ""
            status = plan.get("status", "")
            n = len(ops)

            action_counts[n] += 1
            for op in ops:
                kind_counts[op.get("kind", "?")] += 1
            ops_len_by_pkg[pkg][n] += 1
            status_counts[status] += 1
            outcome_counts[((row.get("expect") or {}).get("outcome")) or "缺失"] += 1
            source_counts[row.get("source_type", "缺失")] += 1
            seed_id = row.get("seed_id", "")
            seed_counts[seed_id] += 1
            seed_pkgs[seed_id].add(pkg)
            text_counts[text] += 1

            groups = {group_of(k) for k, v in delta.items() if v}
            group_counts[len(groups)] += 1
            if len(groups) >= 2:
                multi_group_rows.append(rid)
                multi_group_by_pkg[pkg] += 1

            p = pkgs[pkg]
            p["rows"] += 1
            p["actions"][n] += 1
            p["status"][status] += 1
            p["delta_groups"][len(groups)] += 1
            p["source_type"][row.get("source_type", "缺失")] += 1
            p["outcome"][((row.get("expect") or {}).get("outcome")) or "缺失"] += 1
            p["families"][row.get("family", "")] += 1
            for op in ops:
                if op.get("kind") == "recipe":
                    p["recipes"][op.get("recipe", "")] += 1

            if pkg == "T01":
                t01_rows += 1
                if not delta:
                    t01_no_diff += 1
                elif groups == {"eq"}:
                    t01_eq_only += 1
            if pkg == "T07":
                t07_rows += 1
                if n == 1 and ops[0].get("kind") == "recipe":
                    t07_recipe_single += 1
            if pkg == "T04":
                t04_rows += 1
                fields = eq_field_set(delta)
                if not delta:
                    t04_no_diff += 1
                elif len(fields) == 1:
                    t04_field_only[next(iter(fields))] += 1
                elif len(fields) >= 2:
                    t04_multi_field += 1

            # 直接点名 EQ 类型：set/offset param=eq.bandN.type，或 eq 动作 field=type
            for op in ops:
                hit_value = None
                if op.get("kind") in ("set", "offset") and str(op.get("param", "")).endswith(".type"):
                    hit_value = op.get("value")
                elif op.get("kind") == "eq" and op.get("field") == "type":
                    hit_value = "eq-field-type"
                if hit_value is not None:
                    type_rows += 1
                    type_value_counts[str(hit_value)] += 1
                    type_by_pkg[pkg] += 1
                    break

            for word in LITERALS:
                if word in text:
                    literal_hits[word] += 1
                    literal_by_pkg[word][pkg] += 1
                    if len(literal_examples[word]) < 5:
                        literal_examples[word].append({"id": rid, "text": text})

    # ------------------------------------------------------------------ 对齐
    train_ids = 0
    for _ in iter_jsonl(train_path):
        train_ids += 1

    holdout_ids = sum(1 for _ in iter_jsonl(holdout_path))
    test_ids = sum(1 for _ in iter_jsonl(test_path))
    report["row_counts"] = {
        "sft/train.jsonl": train_ids,
        "sft/holdout.jsonl": holdout_ids,
        "sealed/test.jsonl": test_ids,
        "review/train 唯一 ID 数": len(id_seen),
        "review/train 有而 sft/train 没有的 ID": len(review_only_ids),
        "review/train ID 重复": dup_ids,
        "已按 sft/train ID 过滤": True,
        "过滤后纳入统计的行数": sum(action_counts.values()),
        "与 sft/train 行数一致": train_ids == sum(action_counts.values()),
    }
    report["actions"] = {
        "定义": "len(plan.ops)，按 review/train 全量 120000 行统计",
        "分母": sum(action_counts.values()),
        "按动作数": counter_dict(action_counts),
        "单动作": action_counts[1],
        "零动作": action_counts[0],
        "二到四动作": sum(action_counts[i] for i in (2, 3, 4)),
        "动作 kind 次数": counter_dict(kind_counts),
    }
    report["t01"] = {
        "定义": "T01 行内 expect.delta 涉及的顶层字段组（eq 算一组）",
        "行数": t01_rows,
        "只改 EQ": t01_eq_only,
        "无差分": t01_no_diff,
        "其它": t01_rows - t01_eq_only - t01_no_diff,
        "只改EQ占比": pct(t01_eq_only, t01_rows),
    }
    report["multi_group"] = {
        "定义": "expect.delta 中非零字段的顶层组数 ≥2；7 个 EQ 段共用一个组",
        "分子": len(multi_group_rows),
        "分母": sum(group_counts.values()),
        "按组数分布": counter_dict(group_counts),
        "按包": counter_dict(multi_group_by_pkg),
        "样本ID": multi_group_rows[:20],
    }
    report["t04"] = {
        "定义": "T04 行内 expect.delta 出现的 EQ 字段集合",
        "行数": t04_rows,
        "只动 q": t04_field_only.get("q", 0),
        "只动 gain": t04_field_only.get("gain", 0),
        "只动 freq": t04_field_only.get("freq", 0),
        "只动 type": t04_field_only.get("type", 0),
        "同段≥2类字段": t04_multi_field,
        "无差分": t04_no_diff,
        "四项之和": (
            t04_field_only.get("q", 0) + t04_field_only.get("gain", 0)
            + t04_field_only.get("freq", 0) + t04_field_only.get("type", 0)
            + t04_multi_field + t04_no_diff
        ),
    }
    report["eq_type"] = {
        "定义": "plan 中 set/offset 的 param 以 .type 结尾（或 eq 动作 field=type）的行数",
        "分子": type_rows,
        "分母": sum(action_counts.values()),
        "取值分布": counter_dict(type_value_counts),
        "按包": counter_dict(type_by_pkg),
    }
    report["literals"] = {
        "定义": "text 字段逐字包含（不做同义、不做分词）；只计这些字面形式",
        "分母": sum(action_counts.values()),
        "计数": literal_hits,
        "按包": {w: counter_dict(c) for w, c in literal_by_pkg.items() if c},
        "样本": {w: v for w, v in literal_examples.items() if v},
    }
    report["seeds"] = {
        "定义": "seed_id 在 review/train 中出现的行数分布",
        "独立 seed_id 数": len(seed_counts),
        "每个 seed 的行数分布": counter_dict(Counter(seed_counts.values())),
        "跨包 seed（同 seed_id 出现在多个包）": sum(1 for v in seed_pkgs.values() if len(v) > 1),
        "重复文本（同 text 出现 >1 次）": sum(1 for v in text_counts.values() if v > 1),
        "重复文本行占比": pct(sum(v for v in text_counts.values() if v > 1), sum(text_counts.values())),
    }
    report["packages"] = {
        pkg: {
            "行数": d["rows"],
            "动作数": counter_dict(d["actions"]),
            "status": counter_dict(d["status"]),
            "顶层组数": counter_dict(d["delta_groups"]),
            "来源": counter_dict(d["source_type"]),
            "expect.outcome": counter_dict(d["outcome"]),
            "配方": counter_dict(d["recipes"]),
            "family 数": len(d["families"]),
            "top family": counter_dict(d["families"]).__class__(
                dict(sorted(counter_dict(d["families"]).items(), key=lambda kv: -kv[1])[:6])
            ),
        }
        for pkg, d in sorted(pkgs.items())
    }
    report["全局分布"] = {
        "status": counter_dict(status_counts),
        "expect.outcome": counter_dict(outcome_counts),
        "source_type": counter_dict(source_counts),
        "顶层组数": counter_dict(group_counts),
    }
    report["notes"] = [
        "本表全部由 review/train 的 expect.delta 现算；与 sft/train.jsonl 的 ID 集合已对齐（行数一致即为通过）。",
        "「顶层字段组」= paramId 第一个点之前的段名；eq.band1..7 共用一个组。",
        "零差分指 expect.delta 为空对象；它不等于「计划非法」，需结合 plan.status 与 expect.outcome 一起看。",
    ]

    # ------------------------------------------------------- 旧训练入口与回放
    report["replay"] = audit_replay()

    OUT.joinpath("audit").mkdir(parents=True, exist_ok=True)
    with (OUT / "audit" / "baseline.json").open("w", encoding="utf-8", newline="\n") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=1, sort_keys=False)
        fh.write("\n")
    (OUT / "audit" / "baseline.md").write_text(render_markdown(report), encoding="utf-8", newline="\n")
    print(json.dumps({
        "rows": report["row_counts"],
        "actions": report["actions"]["按动作数"],
        "t01": report["t01"],
        "multi_group": report["multi_group"]["分子"],
        "t04": report["t04"],
        "eq_type": {"分子": type_rows, "分布": report["eq_type"]["取值分布"], "按包": report["eq_type"]["按包"]},
        "literals": literal_hits,
    }, ensure_ascii=False, indent=1))
    return 0


# ---------------------------------------------------------------------------
# 旧训练入口（§1 第 5 行）
# ---------------------------------------------------------------------------
def audit_replay() -> dict:
    """历史 data/train.jsonl 与首轮试训数据的动作数分布。只读，缺文件写 null。"""
    out: dict = {"定义": "历史入口与首轮试训的动作数分布；只读，缺文件为 null"}
    hist = REPO / "tools" / "voice" / "data" / "train.jsonl"
    if hist.exists():
        counts = Counter()
        for row in iter_jsonl(hist):
            plan = row.get("plan") or {}
            counts[len(plan.get("ops") or [])] += 1
        out["historical_data/train.jsonl"] = {
            "path": str(hist.relative_to(REPO)).replace(os.sep, "/"),
            "sha256": sha256_file(hist),
            "行数": sum(counts.values()),
            "动作数分布": counter_dict(counts),
        }
    else:
        out["historical_data/train.jsonl"] = None

    # 首轮试训产物：merged / merged-relative-v1 / merged-tuning 里最像"2500 条"的那个
    candidates = []
    for root in ("merged", "merged-relative-v1", "merged-tuning", "relative-data", "relative-v1-data", "tuning-data"):
        d = REPO / "tools" / "voice" / "train" / "out" / root
        if not d.exists():
            continue
        for f in sorted(d.rglob("*.jsonl")):
            n = sum(1 for _ in iter_jsonl(f))
            candidates.append({"path": str(f.relative_to(REPO)).replace(os.sep, "/"), "行数": n,
                               "bytes": f.stat().st_size})
    out["train_out_jsonl"] = candidates

    # 听感纠偏候选
    tone = OUT.parent / "听感纠偏"
    tone_files = []
    if tone.exists():
        for f in sorted(tone.rglob("*")):
            if f.is_file() and f.suffix in (".jsonl", ".json", ".py", ".md"):
                tone_files.append({
                    "path": str(f.relative_to(REPO)).replace(os.sep, "/"),
                    "bytes": f.stat().st_size,
                })
    out["听感纠偏文件"] = tone_files
    return out


# ---------------------------------------------------------------------------
# 人读版
# ---------------------------------------------------------------------------
CLAIMS = [
    ("12 万条成品的 L1 动作数", lambda r: r["actions"]["按动作数"],
     "114,000 单动作 / 6,000 零动作 / 2–4 动作 0 条"),
    ("T07 全部是单个 recipe", lambda r: {
        "行数": r["packages"]["T07"]["行数"],
        "单 recipe": r["actions"]["按动作数"],
    }, "7,200 条"),
    ("T01 预期只改 EQ / 无差分", lambda r: r["t01"], "29,642 / 358"),
    ("全训练集 ≥2 个字段组", lambda r: r["multi_group"]["分子"], "2,209"),
    ("T04 只动 Q / gain / freq / type / ≥2类 / 无差分", lambda r: r["t04"],
     "3,395 / 3,348 / 2,829 / 0 / 0 / 28"),
    ("直接点名 EQ 类型", lambda r: {"分子": r["eq_type"]["分子"], "取值": r["eq_type"]["取值分布"],
                                    "按包": r["eq_type"]["按包"]}, "1,596（全在 T03；0/1/2 = 529/531/536）"),
    ("训练文本逐字检索", lambda r: r["literals"]["计数"],
     "御姐/萝莉/正太/青叔/亲书/低层 0；低沉 21；磁性 284"),
]


def render_markdown(report: dict) -> str:
    lines = []
    lines.append("# 一期统计复现（二期 audit/baseline.json 的人读版）\n")
    lines.append("本文件由 `tools/audit_baseline.py` 生成，数字全部从 `review/train/` 的 `expect.delta` 现算。\n")
    lines.append("## 行数与哈希\n")
    lines.append("| 对象 | 值 |\n|---|---|")
    rc = report["row_counts"]
    for k, v in rc.items():
        lines.append(f"| {k} | {v} |")
    for name, meta in report["inputs"].items():
        lines.append(f"| `{name}` | {meta.get('bytes')} B · sha256 `{meta.get('sha256')[:16]}…` |")
    lines.append("")
    lines.append("## 与任务书 §1 的逐项对照\n")
    lines.append("| 任务书条目 | 实测 | 任务书记载 | 是否一致 |\n|---|---|---|---|")
    expected = {
        0: "114,000 / 6,000 / 0",
        1: "7,200",
        2: "29,642 / 358",
        3: "2,209",
        4: "3,395 / 3,348 / 2,829 / 0 / 0 / 28",
        5: "1,596",
        6: "0/0/0/0/0/0/21/284",
    }
    actual_texts = {
        0: f"{report['actions']['单动作']:,} / {report['actions']['零动作']:,} / {report['actions']['二到四动作']:,}",
        1: f"{report['packages'].get('T07', {}).get('行数', 0):,}",
        2: f"{report['t01']['只改 EQ']:,} / {report['t01']['无差分']:,}",
        3: f"{report['multi_group']['分子']:,}",
        4: ("{q:,} / {g:,} / {f:,} / {t:,} / {m:,} / {n:,}".format(
            q=report["t04"]["只动 q"], g=report["t04"]["只动 gain"],
            f=report["t04"]["只动 freq"], t=report["t04"]["只动 type"],
            m=report["t04"]["同段≥2类字段"], n=report["t04"]["无差分"])),
        5: f"{report['eq_type']['分子']:,}",
        6: "/".join(str(report["literals"]["计数"][w]) for w in LITERALS),
    }
    for i, (title, _fn, claim) in enumerate(CLAIMS):
        ok = "是" if expected[i] == actual_texts[i] else "**否**"
        lines.append(f"| {title} | {actual_texts[i]} | {claim} | {ok} |")
    lines.append("")
    lines.append("## 各包概览\n")
    lines.append("| 包 | 行数 | 动作数分布 | status | 顶层组数 | 来源 |\n|---|---:|---|---|---|---|")
    for pkg, d in report["packages"].items():
        lines.append(
            f"| {pkg} | {d['行数']:,} | {json.dumps(d['动作数'], ensure_ascii=False)} | "
            f"{json.dumps(d['status'], ensure_ascii=False)} | {json.dumps(d['顶层组数'], ensure_ascii=False)} | "
            f"{json.dumps(d['来源'], ensure_ascii=False)} |"
        )
    lines.append("")
    lines.append("## 种子与重复\n")
    for k, v in report["seeds"].items():
        lines.append(f"- {k}：{v}")
    lines.append("")
    lines.append("## 旧训练入口\n")
    hist = report["replay"].get("historical_data/train.jsonl")
    if hist:
        lines.append(f"- `{hist['path']}`：{hist['行数']:,} 行，动作数分布 {json.dumps(hist['动作数分布'], ensure_ascii=False)}")
    else:
        lines.append("- 历史 `data/train.jsonl` 不存在")
    for item in report["replay"].get("train_out_jsonl", []):
        lines.append(f"- `{item['path']}`：{item['行数']:,} 行")
    lines.append("")
    lines.append("## 口径\n")
    for n in report["notes"]:
        lines.append(f"- {n}")
    lines.append("")
    return "\n".join(lines)


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 开发集打分与 M1/M2 对照（任务书 §八）。

同一题允许多种有效 L1，所以每题给两个分数：
- **严格动作一致**：动作集合（kind/target/direction/strength/field/band 或 kind/param/value）完全相同
- **结果满足约束**：必需模块都起效、禁改字段一个没动、status 在允许集合内

模型直测与整链路**分开报**：前者考意图，后者考实际路由与回读（这里用执行器差分代表回读）。

用法（仓库根）：
    python "tools/voice/语料补充计划/三期交付/tools/score.py"
"""

from __future__ import annotations

import json
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
# 按顺序出报告；文件不存在就跳过，这样 M3 出来后不用改代码
RUN_SPECS = [
    ("M1（v1.0.5 tone-repair）", OUT / "audit" / "dev-runs-m1.jsonl"),
    ("M2（三期 pilot）", OUT / "audit" / "dev-runs-m2.jsonl"),
    ("M3（三期正式 3,632 条）", OUT / "audit" / "dev-runs-m3.jsonl"),
]
RUNS = {name: path for name, path in RUN_SPECS if path.exists()}


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def op_key(op: dict) -> tuple:
    kind = op.get("kind")
    if kind == "tune":
        return (kind, op.get("target"), op.get("direction"), op.get("strength"))
    if kind == "eq":
        where = ("band", op.get("band")) if op.get("band") is not None else ("hz", op.get("centerHz"))
        return (kind, where, op.get("field"), op.get("direction"), op.get("strength"))
    if kind == "toggle":
        return (kind, op.get("target"), op.get("on"))
    if kind in ("set", "offset"):
        return (kind, op.get("param"), op.get("value"))
    if kind == "recipe":
        return (kind, op.get("recipe"))
    if kind == "scene":
        return (kind, op.get("scene"))
    if kind == "tone":
        return (kind, op.get("tone"))
    return (kind,)


def plan_key(plan: dict | None) -> tuple:
    if not plan:
        return ("none",)
    return (plan.get("status"), tuple(sorted(op_key(o) for o in (plan.get("ops") or []))))


TUNE_GROUP = {
    "brightness": "eq", "warmth": "eq", "lowEnd": "eq", "muddiness": "eq", "clarity": "eq",
    "sibilance": "eq", "harshness": "eq", "noiseFloor": "enc", "compression": "comp",
    "loudness": "comp", "gate": "noisegate", "limiter": "limit", "rgbMode": "rgb",
}
TOGGLE_GROUP = {
    "noiseFloor": "enc", "gate": "noisegate", "limiter": "limit", "compression": "comp",
    "rgbMode": "rgb", "mute": "mic", "monitor": "hp", "multiband": "drc3", "signalMute": "mic",
}
NAME_GROUP = {
    "七段 EQ": "eq", "环境降噪": "enc", "宽带压缩": "comp", "噪声门": "noisegate",
    "限幅": "limit", "三分频动态": "drc3", "灯效": "rgb", "监听": "hp", "输入静音": "mic",
}
RECIPE_MODULES = {
    "speechLevel": {"comp"}, "singDynamics": {"comp"}, "peakGuard": {"limit"},
    "quietTail": {"noisegate"}, "keyboardGap": {"noisegate"}, "fanNoise": {"enc"},
    "lowBoom": {"drc3"}, "midForward": {"drc3"}, "highEss": {"drc3"},
    "gentleGate": {"noisegate"}, "meeting": {"enc", "comp"}, "liveGuard": {"comp", "limit"},
}


def groups_of_plan(plan: dict | None) -> set[str]:
    """从 L1 计划本身推模块组——不依赖执行器，才能把"模型意图"与"实际写入"分开打分。"""
    out: set[str] = set()
    for op in (plan or {}).get("ops") or []:
        kind = op.get("kind")
        if kind == "tune":
            out.add(TUNE_GROUP.get(str(op.get("target")), "eq"))
        elif kind == "eq":
            out.add("eq")
        elif kind == "toggle":
            out.add(TOGGLE_GROUP.get(str(op.get("target")), "eq"))
        elif kind in ("set", "offset"):
            param = str(op.get("param") or "")
            out.add("eq" if param.startswith("eq.") else param.split(".")[0])
        elif kind == "recipe":
            out |= RECIPE_MODULES.get(str(op.get("recipe")), set())
    return out


def params_of_plan(plan: dict | None) -> set[str]:
    out = set()
    for op in (plan or {}).get("ops") or []:
        if op.get("kind") in ("set", "offset"):
            out.add(str(op.get("param")))
    return out


def touched(plan: dict | None) -> tuple[set[str], set[str]]:
    return groups_of_plan(plan), params_of_plan(plan)


def evaluate(plan: dict | None, expect: dict, gold: dict) -> dict:
    allowed = expect.get("allowed_status") or []
    status_ok = bool(plan) and (not allowed or plan.get("status") in allowed)
    strict = bool(plan) and plan_key(plan) == plan_key(gold)
    groups, params = touched(plan)
    required = expect.get("required_modules") or []
    forbidden = expect.get("forbidden") or []
    req_ok = all(NAME_GROUP.get(str(m), str(m)) in groups for m in required)
    forb_ok = True
    for pattern in forbidden:
        if pattern.endswith("*"):
            hit = any(x.startswith(pattern[:-1]) for x in params)
        elif "." in pattern:
            grp = "eq" if pattern.startswith("eq.") else pattern.split(".")[0]
            hit = pattern in params or (grp in groups and pattern not in params and len(params) == 0)
        else:
            hit = pattern in params
        # tune/eq 动作没有 param 时，用模块组兜底判据
        if not hit and "." in pattern:
            grp = "eq" if pattern.startswith("eq.") else pattern.split(".")[0]
            if grp in groups and pattern not in params:
                hit = False
        if hit:
            forb_ok = False
            break
    satisfy = status_ok and req_ok and forb_ok
    return {"strict": strict, "status_ok": status_ok, "satisfy": satisfy,
            "req_ok": req_ok, "forb_ok": forb_ok}

def summarize(rows: list[dict]) -> dict:
    total = len(rows)
    m_strict = m_sat = m_status = 0
    p_strict = p_sat = 0
    fail = Counter()
    by_pkg = defaultdict(lambda: {"n": 0, "m_sat": 0, "p_sat": 0})
    for row in rows:
        expect = row.get("expect") or {}
        gold = expect.get("gold_plan") or {}
        execd = row.get("execute") or {}
        model = dict(row.get("model") or {})
        model["__exec__"] = execd
        m = evaluate((row.get("model") or {}).get("plan"), expect, gold)
        p = evaluate((row.get("product") or {}).get("plan"), expect, gold)
        m_strict += m["strict"]; m_sat += m["satisfy"]; m_status += m["status_ok"]
        p_strict += p["strict"]; p_sat += p["satisfy"]
        pkg = str(row.get("id", ""))[:1]
        by_pkg[pkg]["n"] += 1
        by_pkg[pkg]["m_sat"] += m["satisfy"]
        by_pkg[pkg]["p_sat"] += p["satisfy"]
        if not m["satisfy"]:
            if not m["status_ok"]:
                fail["模型:status 不符"] += 1
            elif not m["req_ok"]:
                fail["模型:漏模块/目标"] += 1
            elif not m["forb_ok"]:
                fail["模型:动了禁改项"] += 1
        if not p["satisfy"]:
            fail["整链路:未满足"] += 1
    return {
        "cases": total,
        "模型直测": {"严格一致": m_strict, "严格一致率": round(m_strict / total, 4),
                 "status 正确": m_status, "满足约束": m_sat, "满足率": round(m_sat / total, 4)},
        "整链路（规则+路由+执行）": {"严格一致": p_strict, "严格一致率": round(p_strict / total, 4),
                              "满足约束": p_sat, "满足率": round(p_sat / total, 4)},
        "失败分类": dict(fail),
        "按主包": {k: {kk: vv for kk, vv in v.items()} for k, v in sorted(by_pkg.items())},
    }


def main() -> int:
    doc = {"v": 1, "runs": {}, "compare": None}
    for name, path in RUNS.items():
        if not path.exists():
            print(f"缺 {path}")
            continue
        doc["runs"][name] = summarize(read_jsonl(path))

    keys = list(doc["runs"])
    if len(keys) >= 2:
        a, b = doc["runs"][keys[0]], doc["runs"][keys[-1]]
        doc["compare"] = {
            "基线": keys[0], "候选": keys[-1],
            "模型直测满足率": [a["模型直测"]["满足率"], b["模型直测"]["满足率"],
                        round(b["模型直测"]["满足率"] - a["模型直测"]["满足率"], 4)],
            "模型直测严格一致率": [a["模型直测"]["严格一致率"], b["模型直测"]["严格一致率"],
                          round(b["模型直测"]["严格一致率"] - a["模型直测"]["严格一致率"], 4)],
            "整链路满足率": [a["整链路（规则+路由+执行）"]["满足率"], b["整链路（规则+路由+执行）"]["满足率"],
                       round(b["整链路（规则+路由+执行）"]["满足率"] - a["整链路（规则+路由+执行）"]["满足率"], 4)],
        }

    (OUT / "audit" / "score.json").write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n",
                                             encoding="utf-8", newline="\n")

    lines = ["# 开发集打分与 M1/M2 对照", "",
             "两个分数分开报：**严格动作一致**（动作集合完全相同）与**结果满足约束**（必需模块起效、禁改项未动、status 允许）。",
             "模型直测考意图，整链路考实际路由与执行。", ""]
    for name, s in doc["runs"].items():
        lines.append(f"## {name}（{s['cases']} 题）")
        lines.append("")
        lines.append("| 层 | 严格一致 | 严格一致率 | 满足约束 | 满足率 |")
        lines.append("|---|---:|---:|---:|---:|")
        m, p = s["模型直测"], s["整链路（规则+路由+执行）"]
        lines.append(f"| 模型直测 | {m['严格一致']} | {m['严格一致率']:.1%} | {m['满足约束']} | {m['满足率']:.1%} |")
        lines.append(f"| 整链路 | {p['严格一致']} | {p['严格一致率']:.1%} | {p['满足约束']} | {p['满足率']:.1%} |")
        lines.append("")
        lines.append(f"- 模型 status 正确 {m['status 正确']}/{s['cases']}")
        lines.append(f"- 失败分类：`{json.dumps(s['失败分类'], ensure_ascii=False)}`")
        lines.append("")
    if doc["compare"]:
        c = doc["compare"]
        lines.append("## 对照")
        lines.append("")
        lines.append(f"基线 **{c['基线']}**，候选 **{c['候选']}**。两者用同一份三期候选契约，差别只在权重。")
        lines.append("")
        lines.append("| 指标 | 基线 | 候选 | 差值 |")
        lines.append("|---|---:|---:|---:|")
        lines.append(f"| 模型直测满足率 | {c['模型直测满足率'][0]:.1%} | {c['模型直测满足率'][1]:.1%} | {c['模型直测满足率'][2]:+.1%} |")
        lines.append(f"| 模型直测严格一致率 | {c['模型直测严格一致率'][0]:.1%} | {c['模型直测严格一致率'][1]:.1%} | {c['模型直测严格一致率'][2]:+.1%} |")
        lines.append(f"| 整链路满足率 | {c['整链路满足率'][0]:.1%} | {c['整链路满足率'][1]:.1%} | {c['整链路满足率'][2]:+.1%} |")
        lines.append("")
        lines.append("> 严格一致率不是产品指标：模型会用自己组织的等价说法（例如把「别开降噪」写成")
        lines.append("> `toggle noiseFloor=false`），动作等价但字符串不同。真要看的是满足约束率与五句演示。")
        lines.append("")

    (OUT / "audit" / "score.md").write_text(chr(10).join(lines), encoding="utf-8", newline=chr(10))
    print(json.dumps(doc, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

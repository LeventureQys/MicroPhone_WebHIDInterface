#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 五句演示的四层取证报告（任务书 §一 / §三.3）。

读 `audit/demo5-runs.json`，逐句给出：
模型直测 L1 / 规则结果 / 产品路由 / 执行后的写入与 72 项变化，并按 `expect` 判通过或失败。

用法：
    python "tools/voice/语料补充计划/三期交付/tools/report_demo5.py"
输出：`三期交付/audit/demo5.md`、`三期交付/audit/demo5.json`
"""

from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
RUNS = OUT / "audit" / "demo5-runs.json"


def ops_brief(plan: dict | None) -> str:
    if not plan:
        return "—"
    if plan.get("status") != "ok":
        return f"`{plan.get('status')}`：{plan.get('say') or plan.get('question') or ''}"
    parts = []
    for op in plan.get("ops") or []:
        kind = op.get("kind")
        if kind == "tune":
            parts.append(f"tune {op.get('target')}.{op.get('direction')}/{op.get('strength')}")
        elif kind == "eq":
            where = f"band{op['band']}" if op.get("band") is not None else f"{op.get('centerHz')}Hz"
            parts.append(f"eq {where}.{op.get('field')} {op.get('direction')}/{op.get('strength')}")
        elif kind == "toggle":
            parts.append(f"toggle {op.get('target')}={op.get('on')}")
        elif kind in ("set", "offset"):
            parts.append(f"{kind} {op.get('param')}={op.get('value')}")
        else:
            parts.append(str(kind))
    return "；".join(parts)


def judge(row: dict) -> tuple[str, list[str]]:
    """按 expect 判这一句是否达成。返回 (verdict, reasons)。"""
    expect = row.get("expect") or {}
    plan = (row.get("product") or {}).get("plan")
    ex = row.get("execute") or {}
    delta = ex.get("delta") or {}
    reasons: list[str] = []
    if plan is None:
        return "fail", ["没有产生计划"]
    allowed = expect.get("allowed_status")
    if allowed and plan.get("status") not in allowed:
        reasons.append(f"status={plan.get('status')} 不在允许集合 {allowed}")
    # 精确差分（DEMO-2）
    if expect.get("exact"):
        want = expect.get("delta") or {}
        if {k: round(v, 3) for k, v in want.items()} != {k: round(v, 3) for k, v in delta.items()}:
            reasons.append(f"差分不符：期望 {want}，实际 {delta}")
    # 必需模块
    for module in expect.get("required_modules") or []:
        if not any(k.startswith(module if module != "eq" else "eq.") for k in delta):
            reasons.append(f"缺少必需模块 {module} 的写入")
    # 禁改字段
    for key in expect.get("forbidden") or []:
        if key in delta:
            reasons.append(f"动了禁改项 {key}={delta[key]}")
    # 曲线守卫在 report_curve 里单独判
    return ("pass" if not reasons else "fail"), reasons


def main() -> int:
    rows = [json.loads(line) for line in RUNS.read_text(encoding="utf-8").splitlines() if line.strip()]
    doc = {"v": 1, "generated_at": None, "cases": []}
    lines = ["# 五句演示：四层取证", "",
             "四层含义：**模型直测** = 原始 GGUF（v1.0.5 包内 tone-repair，Q4_K_M）直接出 L1，不经规则；",
             "**规则** = `parser.preflight` / `parse`；**产品路由** = 复刻 `Pipeline._dispatch` 的判定顺序；",
             "**执行** = `planToCommand` 的实际写入与 72 项前后值。", ""]
    lines.append("| 题 | 原话 | 模型直测 | 规则 | 路由 | 执行差分 | 判定 |")
    lines.append("|---|---|---|---|---|---|---|")
    for row in rows:
        verdict, reasons = judge(row)
        route = (row.get("product") or {}).get("route")
        delta = (row.get("execute") or {}).get("delta") or {}
        doc["cases"].append({
            "id": row["id"], "text": row["text"], "verdict": verdict, "reasons": reasons,
            "model": row.get("model", {}).get("plan"),
            "rules": {"preflight": row["rules"]["preflight"], "parse": row["rules"]["parse"],
                      "control": row["rules"]["control"]},
            "route": route,
            "plan": (row.get("product") or {}).get("plan"),
            "delta": delta,
            "changed": (row.get("execute") or {}).get("changed_count"),
            "unchanged": (row.get("execute") or {}).get("unchanged_count"),
        })
        lines.append(
            f"| {row['id']} | {row['text']} | {ops_brief(row.get('model', {}).get('plan'))} | "
            f"{ops_brief(row['rules']['preflight'] or row['rules']['parse'])} | `{route}` | "
            f"`{json.dumps(delta, ensure_ascii=False)}` | **{verdict}** |"
        )
    lines.append("")
    # 逐句细节
    lines.append("## 逐句细节\n")
    for item in doc["cases"]:
        lines.append(f"### {item['id']} {item['text']}\n")
        lines.append(f"- 模型直测：{ops_brief(item['model'])}")
        lines.append(f"- 规则：{ops_brief(item['rules']['preflight'] or item['rules']['parse'])}")
        lines.append(f"- 产品路由：`{item['route']}` → {ops_brief(item['plan'])}")
        lines.append(f"- 执行：变动 {item['changed']} 项、保持 {item['unchanged']} 项；差分 `{json.dumps(item['delta'], ensure_ascii=False)}`")
        if item["reasons"]:
            lines.append(f"- **失败原因**：{'；'.join(item['reasons'])}")
        lines.append(f"- 判定：**{item['verdict']}**")
        lines.append("")

    passed = sum(1 for c in doc["cases"] if c["verdict"] == "pass")
    doc["summary"] = {"cases": len(doc["cases"]), "pass": passed, "fail": len(doc["cases"]) - passed}
    lines.append(f"## 小结\n\n五句里 **{passed}/{len(doc['cases'])}** 达成（判定口径见每句的期望）。")
    lines.append("")
    (OUT / "audit" / "demo5.md").write_text("\n".join(lines), encoding="utf-8", newline="\n")
    doc["generated_at"] = None
    (OUT / "audit" / "demo5.json").write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n",
                                             encoding="utf-8", newline="\n")
    print(json.dumps(doc["summary"], ensure_ascii=False, indent=1))
    for c in doc["cases"]:
        print(c["id"], c["verdict"], c["reasons"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""二期 · 三条已知断点的复现（任务书 §1「已复现的三个断点」）。

本脚本只做两件事：
1. 把原话过一遍**当前**的中文归一化 + preflight + parser.parse，记录规则层给了什么；
2. 把**手工给的正确 L1** 交给项目执行器 planToCommand（经 Node），记录物理写入。

两件事都在本机离线运行，不调用学生模型、不碰真机。

用法（仓库根）：
    python "tools/voice/语料补充计划/二期交付/tools/repro_breakpoints.py"
输出：audit/breakpoints.json、audit/breakpoints.md
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
VOICE = REPO / "tools" / "voice"
NODE = r"C:\Users\a5935\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"

sys.path.insert(0, str(VOICE))

import normalize as normalize_mod  # noqa: E402
import parser as parser_mod  # noqa: E402

# 出厂状态：参数表 V0.4 的设备默认值（与 domain/defaults.ts 同源，这里只抄出与断点相关的字段）
FACTORY = {
    "mic.mute": 0, "mic.sigMute": 0, "hp.OnOff": 1,
    "enc.OnOff": 0, "enc.Level": 0, "eq.mode": 5,
    "comp.Enable": 0, "comp.MakeUpGain": 0, "comp.Threshold": -2,
    "comp.Attack": 0.0005, "comp.Release": 0.1, "comp.Rate": 6, "comp.KneeWidth": 1,
    "limit.Enable": 0, "limit.Threshold": -2, "limit.Attack": 0.0005, "limit.Release": 0.05,
    "noisegate.Enable": 1, "noisegate.threshold_db": -91, "noisegate.ratio": 0.05,
    "noisegate.attack_ms": 5, "noisegate.release_ms": 5, "noisegate.knee_width_db": 6,
    "noisegate.hp_freq": 60,
    "drc3.Enable": 0, "drc3.fc1": 1000, "drc3.fc2": 3000,
    "drc3.low.preGain": 1.28, "drc3.low.threshold": -80, "drc3.low.attackTime": 1,
    "drc3.low.releaseTime": 5, "drc3.low.ratio": 1,
    "drc3.high.preGain": 1.28, "drc3.high.threshold": -80, "drc3.high.attackTime": 1,
    "drc3.high.releaseTime": 5, "drc3.high.ratio": 1,
    "drc3.mid.preGain": 1.28, "drc3.mid.threshold": -80, "drc3.mid.attackTime": 1,
    "drc3.mid.releaseTime": 5, "drc3.mid.ratio": 1,
    "rgb.OnOff": 1, "rgb.Mode": 0,
    "eq.band1.type": 4, "eq.band1.freq": 50, "eq.band1.gain": 0, "eq.band1.q": 0.7,
    "eq.band2.type": 3, "eq.band2.freq": 20000, "eq.band2.gain": 0, "eq.band2.q": 0.7,
    "eq.band3.type": 0, "eq.band3.freq": 63, "eq.band3.gain": -3.5, "eq.band3.q": 0.7,
    "eq.band4.type": 0, "eq.band4.freq": 250, "eq.band4.gain": 0, "eq.band4.q": 0.7,
    "eq.band5.type": 0, "eq.band5.freq": 1000, "eq.band5.gain": 0, "eq.band5.q": 0.7,
    "eq.band6.type": 0, "eq.band6.freq": 4000, "eq.band6.gain": 0, "eq.band6.q": 0.7,
    "eq.band7.type": 0, "eq.band7.freq": 12500, "eq.band7.gain": 0, "eq.band7.q": 0.7,
}

CASES = [
    {
        "id": "BP-1",
        "title": "两个诉求被折成一个错误的双动作",
        "utterance": "人声稍靠前一点，风扇底声也轻一点",
        "expected_l1": {
            "v": 1, "status": "ok",
            "ops": [
                {"kind": "tune", "target": "clarity", "direction": "more", "strength": "slight"},
                {"kind": "tune", "target": "noiseFloor", "direction": "less", "strength": "slight"},
            ],
            "say": "轻压风扇底声，让人声靠前一点", "confidence": 1,
        },
        "expect_note": "第 5、6 段各 +1 dB，enc.OnOff=1、enc.Level=1；其余 68 项相等。",
        "claim_in_taskbook": "得到清晰度增加＋响度降低，第二个动作调错对象",
    },
    {
        "id": "BP-2",
        "title": "一句话四个绝对目标被当成“缺数值”追问",
        "utterance": "第4段类型设为2，频点改成3200赫兹，Q设为0.9，增益加到1.5分贝",
        "expected_l1": {
            "v": 1, "status": "ok",
            "ops": [
                {"kind": "set", "param": "eq.band4.type", "value": 2},
                {"kind": "set", "param": "eq.band4.freq", "value": 3200},
                {"kind": "set", "param": "eq.band4.q", "value": 0.9},
                {"kind": "set", "param": "eq.band4.gain", "value": 1.5},
            ],
            "say": "第4段按你说的四项改好", "confidence": 1,
        },
        "expect_note": "四个独立 set 在同一轮产生第 4 段四项写入，工程量依次 2、3200、0.9、1.5。",
        "claim_in_taskbook": "追问该段要设为哪个数值",
    },
    {
        "id": "BP-3",
        "title": "枚举说法（高架）没有接地路径，被当成增益",
        "utterance": "第4段换高架",
        "expected_l1": {
            "v": 1,
            "status": "ok",
            "ops": [{"kind": "set", "param": "eq.band4.type", "value": 2}],
            "say": "第4段改成高架",
            "confidence": 1,
        },
        "expect_note": "高架→类型 2 的确定性映射；不改第 4 段增益。",
        "claim_in_taskbook": "把第 4 段增益调高",
        "extra": {
            "label": "直接给正确 L1 时的执行结果",
            "plan": {"v": 1, "status": "ok",
                     "ops": [{"kind": "set", "param": "eq.band4.type", "value": 2}],
                     "say": "第4段改成高架", "confidence": 1},
            "expect": "因为原话里没有数字，执行器回 ungrounded-number，本轮零写入",
        },
    },
]


def run_rules(text: str) -> dict:
    targets = parser_mod.load_targets(str(REPO / parser_mod.DEFAULT_TARGETS_PATH))
    normalized = normalize_mod.normalize(text)
    pre = parser_mod.preflight(text, targets=targets)
    parsed = None if pre is not None else parser_mod.parse(text, targets=targets,
                                                          lexicon_path=str(VOICE / "lexicons" / "zh.json"))
    # parse 返回 None 时再走一遍 parse_control（工作台对"否定/撤销/仅咨询"的实际入口）
    control = None
    if pre is None and parsed is None:
        try:
            control = parser_mod.parse_control(text, targets=targets,
                                              lexicon_path=str(VOICE / "lexicons" / "zh.json"))
        except TypeError:
            control = None
        except Exception as error:  # noqa: BLE001
            control = {"error": str(error)}
    return {
        "normalized": normalized,
        "preflight": pre,
        "parse": parsed,
        "parse_control": control,
        "rules_verdict": verdict(pre, parsed, control),
    }


def verdict(pre, parsed, control) -> str:
    if pre is not None:
        return f"preflight 拦截：{pre.get('status')} / {pre.get('say') or pre.get('question')}"
    if parsed is not None:
        ops = parsed.get("ops") or []
        return f"规则层命中：status={parsed.get('status')} ops={len(ops)} " + json.dumps(
            [{"kind": o.get("kind"), "target": o.get("target"), "param": o.get("param"),
              "direction": o.get("direction"), "value": o.get("value"), "field": o.get("field"),
              "band": o.get("band")} for o in ops], ensure_ascii=False)
    if control is not None:
        return f"parse_control：{json.dumps(control, ensure_ascii=False)[:200]}"
    return "规则层未命中（返回 None，交给模型回退）"


def run_executor(cases) -> dict:
    payload = {"cases": [
        {"id": c["id"], "text": c["utterance"], "state": FACTORY, "plan": c["plan"]}
        for c in cases
    ]}
    tmp = Path(tempfile.mkdtemp(prefix="bp2-")) / "in.json"
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    script = OUT / "tools" / "probe-plan.mjs"
    result = subprocess.run(
        [NODE, "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
         "--import", "./tools/voice/register-loader.mjs", str(script), str(tmp)],
        cwd=str(REPO), capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if result.returncode != 0:
        raise SystemExit(f"执行器调用失败：{result.stderr[:2000]}")
    return json.loads(result.stdout)


def main() -> int:
    doc = {"v": 1, "cases": [], "env": {
        "python": sys.version.split()[0],
        "repo": str(REPO),
        "targets": parser_mod.DEFAULT_TARGETS_PATH,
        "lexicon": "tools/voice/lexicons/zh.json",
        "offline": "未调用学生模型、未连接真机",
    }}
    executor_cases = []
    for case in CASES:
        rules = run_rules(case["utterance"])
        item = {k: v for k, v in case.items() if k != "expected_l1"}
        item["rules"] = rules
        item["expected_l1"] = case["expected_l1"]
        executor_cases.append({"id": case["id"], "utterance": case["utterance"], "plan": case["expected_l1"]})
        # 把"当前规则给的 L1"也喂给执行器：这样能直接看出规则层错在哪一步、错成了什么物理写入。
        current = rules.get("parse")
        if isinstance(current, dict) and current.get("status") is not None:
            executor_cases.append({"id": case["id"] + "-current", "utterance": case["utterance"],
                                   "plan": current})
        if "extra" in case:
            executor_cases.append({"id": case["id"] + "-direct", "utterance": case["utterance"],
                                   "plan": case["extra"]["plan"]})
        doc["cases"].append(item)
    exec_out = run_executor(executor_cases)
    by_id = {r["id"]: r for r in exec_out["results"]}
    case_errors = {e["id"]: e["error"] for e in exec_out.get("errors", [])}

    def pack(res):
        if not res:
            return None
        return {
            "tier": res.get("tier"),
            "outcome": res.get("outcome"),
            "writes": res.get("writes"),
            "bandWrites": res.get("bandWrites"),
            "changed": res.get("changed"),
            "delta": res.get("delta"),
            "danger": res.get("danger"),
            "preview": res.get("preview"),
        }

    for item in doc["cases"]:
        item["executor"] = pack(by_id.get(item["id"]))
        item["executor_expected_error"] = case_errors.get(item["id"])
        item["executor_current"] = pack(by_id.get(item["id"] + "-current"))
        if "extra" in item:
            item["executor_direct"] = pack(by_id.get(item["id"] + "-direct"))
    doc["executor_errors"] = exec_out.get("errors", [])

    OUT.joinpath("audit").mkdir(parents=True, exist_ok=True)
    (OUT / "audit" / "breakpoints.json").write_text(
        json.dumps(doc, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    (OUT / "audit" / "breakpoints.md").write_text(render(doc), encoding="utf-8", newline="\n")
    print(json.dumps([{
        "id": c["id"],
        "rules": c["rules"]["rules_verdict"],
        "current_writes": (c.get("executor_current") or {}).get("changed"),
        "expected_outcome": (c.get("executor") or {}).get("outcome"),
        "expected_writes": (c.get("executor") or {}).get("changed"),
        "direct_danger": (c.get("executor_direct") or {}).get("danger"),
    } for c in doc["cases"]], ensure_ascii=False, indent=1))
    return 0


def fmt_writes(packed) -> str:
    if not packed:
        return "—"
    parts = []
    for w in packed.get("writes") or []:
        parts.append(f"{w['param']}={w['value']}")
    for w in packed.get("bandWrites") or []:
        parts.append(f"eq.band{w['band']}.{w['field']}={w['value']}")
    return "、".join(f"`{p}`" for p in parts) if parts else "（零写入）"


def fmt_delta(packed) -> str:
    if not packed:
        return "—"
    d = packed.get("delta") or {}
    if not d:
        return "（零差分）"
    return "、".join(f"`{k}`{'+' if v > 0 else ''}{v}" for k, v in d.items())


def render(doc: dict) -> str:
    lines = ["# 三条已知断点：复现与执行结果\n"]
    lines.append("本文件由 `tools/repro_breakpoints.py` 生成。规则层用当前工作区的 "
                 "`normalize.normalize` + `parser.preflight` + `parser.parse`；执行层用 "
                 "`contract/canonicalize.ts#planToCommand`，起点为参数表 V0.4 的出厂状态。\n")
    lines.append("三列口径：**当前规则结果** 是规则层直接给出的 L1；**当前规则的物理写入** 是把这份 "
                 "L1 喂给执行器的真实差分；**正确 L1 的物理写入** 是手工给出期望标签后的真实差分。"
                 "「写入」是绝对值，「差分」是相对起点的变化量（两者别混）。\n")
    for case in doc["cases"]:
        lines.append(f"## {case['id']} {case['title']}\n")
        lines.append(f"- 原话：`{case['utterance']}`")
        lines.append(f"- 归一化：`{case['rules']['normalized']}`")
        lines.append(f"- 任务书记载：{case['claim_in_taskbook']}")
        lines.append(f"- **当前规则结果**：{case['rules']['rules_verdict']}")
        if case["rules"]["preflight"]:
            lines.append(f"- preflight 原始返回：`{json.dumps(case['rules']['preflight'], ensure_ascii=False)}`")
        if case["rules"]["parse"]:
            lines.append(f"- parse 原始返回：`{json.dumps(case['rules']['parse'], ensure_ascii=False)}`")
        if case["rules"]["parse_control"]:
            lines.append(f"- parse_control 返回：`{json.dumps(case['rules']['parse_control'], ensure_ascii=False)}`")
        cur = case.get("executor_current")
        if cur:
            lines.append(f"- **当前规则的物理写入**：tier=`{cur.get('tier')}` · 写入 {fmt_writes(cur)} · 差分 {fmt_delta(cur)}")
            if cur.get("preview"):
                for p in cur["preview"]:
                    lines.append(f"  - `{p}`")
        ex = case.get("executor") or {}
        lines.append(f"- **正确 L1 的物理写入**：tier=`{ex.get('tier')}` outcome=`{ex.get('outcome')}`")
        lines.append(f"  - 写入：{fmt_writes(ex)}")
        lines.append(f"  - 差分：{fmt_delta(ex)}")
        if ex.get("preview"):
            lines.append("  - 预览：")
            for p in ex["preview"]:
                lines.append(f"    - `{p}`")
        if "extra" in case:
            d = case.get("executor_direct") or {}
            lines.append(f"- {case['extra']['label']}：tier=`{d.get('tier')}` outcome=`{d.get('outcome')}`")
            lines.append(f"  - danger：`{json.dumps(d.get('danger'), ensure_ascii=False)}`")
            lines.append(f"  - 预期：{case['extra']['expect']}")
        lines.append(f"- 期望：{case['expect_note']}")
        lines.append("")
    errs = doc.get("executor_errors") or []
    if errs:
        lines.append("## 执行器报错的用例\n")
        for e in errs:
            lines.append(f"- `{e['id']}`：{e['error']}")
        lines.append("")
    return "\n".join(lines)


if __name__ == "__main__":
    raise SystemExit(main())

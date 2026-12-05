#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""三期 · 四层评测夹具（任务书 §三.3）。

对每个案例跑四层，逐层留证：

1. `model`   —— 原始 GGUF 直测 L1（`llm.PlanClient`，temperature=0，不经规则）
2. `rules`   —— 规则预检与解析（`parser.preflight` / `parse` / `parse_control`）
3. `product` —— 产品文字入口的路由（**复刻** `pipeline.Pipeline._dispatch` 的判定顺序：
                 control → preflight(fallback) → parse(rule) → 条件分支 → LLM → 兜底）
4. `execute` —— 把最终 L1 交给执行器，拿到 writes / bandWrites 与写前写后 72 项

三层模型的取舍写在 `LAYERS` 里，报告里也照实写：`product` 是路由复刻，不连执行器；
状态由案例文件给定（设备真实基线另存），因此它评的是"同一份初态下路由会选中谁"。

用法：
    python "tools/voice/语料补充计划/三期交付/tools/harness.py" --cases <cases.jsonl> --out <out.jsonl>
    python "tools/voice/语料补充计划/三期交付/tools/harness.py" --demo5
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent
REPO = OUT.parent.parent.parent.parent
VOICE = REPO / "tools" / "voice"
sys.path.insert(0, str(VOICE))

import llm as llm_mod  # noqa: E402
import normalize as normalize_mod  # noqa: E402
import parser as parser_mod  # noqa: E402

NODE = Path(r"C:\Users\a5935\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe")
if not NODE.exists():
    NODE = Path(r"C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe")
EVAL_PLAN = HERE / "eval-plan.mjs"
BASE_URL = "http://127.0.0.1:8768"

# 参数表 V0.4 出厂状态（72 项）——与二期 `gen/common.mjs` 的 FACTORY 同源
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

FALLBACK_SAY = "这条我没学会，先按原样放着"


def targets():
    return parser_mod.load_targets(str(REPO / parser_mod.DEFAULT_TARGETS_PATH))


def lexicon_path() -> str:
    return str(VOICE / "lexicons" / "zh.json")


# ---------------------------------------------------------------------------
# 第 2 层：规则
# ---------------------------------------------------------------------------
def layer_rules(text: str, tg) -> dict:
    core = normalize_mod.normalize(text)
    control = None
    try:
        control = parser_mod.parse_control(core)
    except Exception as error:  # noqa: BLE001
        control = f"error: {error}"
    pre = parser_mod.preflight(text, targets=tg)
    parsed = None
    err = None
    if pre is None:
        try:
            parsed = parser_mod.parse(text, targets=tg, lexicon_path=lexicon_path())
        except Exception as error:  # noqa: BLE001
            err = f"{type(error).__name__}: {error}"
    return {
        "layer": "rules",
        "normalized": core,
        "control": control,
        "preflight": pre,
        "parse": parsed,
        "parse_error": err,
        "hit": bool(pre is not None or parsed is not None),
        "hit_kind": "preflight" if pre is not None else ("parse" if parsed is not None else None),
    }


# ---------------------------------------------------------------------------
# 第 3 层：产品路由（复刻 pipeline.Pipeline._dispatch 的判定顺序）
# ---------------------------------------------------------------------------
def layer_product(text: str, rules: dict, tg, model_plan: dict | None) -> dict:
    steps = []
    plan = None
    route = None

    if rules["control"] in ("confirm", "undo", "cancel"):
        steps.append(f"control={rules['control']}")
        return {"layer": "product", "route": "control",
                "plan": parser_mod._ok([], "控制词") if rules["control"] != "undo" else None,
                "steps": steps, "note": "控制词优先于规则与模型"}

    if rules["preflight"] is not None:
        plan = rules["preflight"]
        route = "fallback"
        steps.append("preflight 命中 → route=fallback（规则给出计划，模型不再参与）")
    elif rules["parse"] is not None:
        plan = rules["parse"]
        route = "rule"
        steps.append("parse 命中 → route=rule")
    else:
        steps.append("规则未命中 → 交模型")
        if model_plan is not None:
            plan = model_plan
            route = "llm"
            steps.append("模型给出计划 → route=llm")
            # _dispatch 里的三道守卫：preset / lighting / confidence
            if plan.get("status") == "ok":
                ops = plan.get("ops") or []
                if any(op.get("kind") in ("scene", "tone") for op in ops) and not parser_mod.mentions_preset(
                    rules["normalized"], targets=tg
                ):
                    plan = parser_mod.clarify("你想切换哪个场景或音色？")
                    steps.append("守卫：未提预设却给 scene/tone → clarify")
                elif any(op.get("target") == "rgbMode" or str(op.get("param", "")).startswith("rgb.") for op in ops) \
                        and not parser_mod.mentions_lighting(rules["normalized"]):
                    plan = parser_mod.clarify("你想调整哪项声音效果？")
                    steps.append("守卫：未提灯效却动 rgb → clarify")
                elif float(plan.get("confidence", 0)) < 0.5:
                    plan = parser_mod.clarify("我没听懂要怎么调，请换一种说法")
                    steps.append("守卫：confidence<0.5 → clarify")
        else:
            plan = {"v": 1, "status": "clarify", "ops": [], "question": "我没听懂要怎么调，请换一种说法",
                    "say": "", "confidence": 0.5} if model_plan is not None else {
                "v": 1, "status": "unsupported", "ops": [], "say": FALLBACK_SAY, "confidence": 0}
            route = "fallback"
            steps.append("模型无输出 → 兜底")
    return {"layer": "product", "route": route, "plan": plan, "steps": steps}


# ---------------------------------------------------------------------------
# 第 1 层：模型
# ---------------------------------------------------------------------------
def make_client(prompt_mode: str = "system", max_tokens: int = 96) -> llm_mod.PlanClient:
    return llm_mod.PlanClient(base_url=BASE_URL, prompt_mode=prompt_mode, max_tokens=max_tokens,
                              timeout_s=30.0)


def layer_model(client, text: str, state: dict) -> dict:
    started = time.perf_counter()
    try:
        plan = client.plan(text, state=state)
        err = None
    except Exception as error:  # noqa: BLE001
        plan = None
        err = f"{type(error).__name__}: {error}"
    elapsed = (time.perf_counter() - started) * 1000
    stats = client.last_stats
    return {
        "layer": "model",
        "plan": plan,
        "error": err,
        "ms": round(elapsed, 1),
        "stats": {
            "prompt_tokens": getattr(stats, "prompt_tokens", None),
            "completion_tokens": getattr(stats, "completion_tokens", None),
            "finish_reason": getattr(stats, "finish_reason", None),
            "raw": getattr(stats, "raw_chars", None),
        },
    }


# ---------------------------------------------------------------------------
# 第 4 层：执行
# ---------------------------------------------------------------------------
def run_execute(cases: list[dict]) -> dict:
    payload = {"cases": cases}
    with tempfile.TemporaryDirectory(prefix="p3-eval-") as tmp:
        src = Path(tmp) / "in.json"
        dst = Path(tmp) / "out.json"
        src.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        cmd = [str(NODE), "--disable-warning=ExperimentalWarning",
               "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
               "--import", "./tools/voice/register-loader.mjs", str(EVAL_PLAN), str(src), str(dst)]
        proc = subprocess.run(cmd, cwd=str(REPO), capture_output=True, text=True,
                              encoding="utf-8", errors="replace")
        if proc.returncode != 0 or not dst.exists():
            raise SystemExit(f"执行层失败：{proc.stderr[:2000]}")
        return json.loads(dst.read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def run_cases(cases: list[dict], *, prompt_mode="system", max_tokens=96, use_model=True) -> list[dict]:
    tg = targets()
    client = make_client(prompt_mode, max_tokens) if use_model else None
    rows = []
    for case in cases:
        state = case.get("state") or FACTORY
        text = case["text"]
        rules = layer_rules(text, tg)
        model = layer_model(client, text, state) if client else None
        product = layer_product(text, rules, tg, model["plan"] if model else None)
        rows.append({
            "id": case["id"],
            "text": text,
            "state_ref": case.get("state_ref", "factory"),
            "state": state,
            "expect": case.get("expect"),
            "rules": rules,
            "model": model,
            "product": product,
        })

    exec_cases = []
    for row in rows:
        plan = row["product"]["plan"]
        if plan is None:
            row["execute"] = None
            continue
        exec_cases.append({"id": row["id"], "text": row["text"], "state": row["state"], "plan": plan})
    if exec_cases:
        out = run_execute(exec_cases)
        by_id = {r["id"]: r for r in out["results"]}
        errs = {e["id"]: e["error"] for e in out["errors"]}
        for row in rows:
            if row.get("execute", "missing") == "missing":
                res = by_id.get(row["id"])
                row["execute"] = res if res else {"error": errs.get(row["id"])}
    return rows


DEMO5 = [
    {
        "id": "DEMO-1",
        "text": "房里很静，声音有点靠后，让字更清楚，别开降噪。",
        "state_ref": "factory",
        "expect": {
            "note": "只改善人声存在感；ENC、响度、压缩保持",
            "required_modules": ["eq"], "forbidden": ["enc.OnOff", "enc.Level", "comp.Enable", "comp.MakeUpGain"],
            "allowed_status": ["ok"],
        },
    },
    {
        "id": "DEMO-2",
        "text": "人声稍靠前一点，风扇底声也轻一点。",
        "state_ref": "factory",
        "expect": {
            "note": "出厂态两个听感动作；应读到第 5、6 段各 +1 dB、降噪开、强度 1，其余 68 项保持",
            "delta": {"eq.band5.gain": 1, "eq.band6.gain": 1, "enc.OnOff": 1, "enc.Level": 1},
            "exact": True, "allowed_status": ["ok"],
        },
    },
    {
        "id": "DEMO-3",
        "text": "说话的时候风扇盖字，声音本身已经够亮了。",
        "state_ref": "factory",
        "expect": {
            "note": "底噪证据明确时优先动 ENC；不得提亮、不得降总响度、不得只收门限",
            "required_modules": ["enc"], "forbidden": ["eq.band6.gain", "eq.band7.gain",
                                                        "comp.MakeUpGain", "noisegate.threshold_db"],
            "allowed_status": ["ok"],
        },
    },
    {
        "id": "DEMO-4",
        "text": "我扫过，1.25 kHz 那一小条特别顶，轻轻削掉，旁边别跟着暗。",
        "state_ref": "factory",
        "expect": {
            "note": "用户给频点，系统选段/类型/宽窄/衰减；1250 Hz 降 1–3 dB，625 与 2500 Hz 变化绝对值各 ≤0.5 dB，且不得压暗邻近频带",
            "curve": {"targetHz": 1250, "drop": [-3, -1], "guards": {"625": 0.5, "2500": 0.5}},
            "allowed_status": ["ok", "clarify"],
        },
    },
    {
        "id": "DEMO-5",
        "text": "想要御姐那种声音。我指的是说话稳一点、别那么薄，高音保持。",
        "state_ref": "factory",
        "expect": {
            "note": "同时照顾动态与厚度并保住高频；不得用会连带削高频的暖声预设",
            "required_modules": ["eq"], "forbidden": ["eq.band7.gain"],
            "allowed_status": ["ok", "clarify"],
        },
    },
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cases")
    ap.add_argument("--out")
    ap.add_argument("--demo5", action="store_true")
    ap.add_argument("--prompt-mode", default="system")
    ap.add_argument("--max-tokens", type=int, default=96)
    ap.add_argument("--no-model", action="store_true")
    args = ap.parse_args()

    if args.demo5:
        cases = DEMO5
        out_path = OUT / "audit" / "demo5-runs.json"
    elif args.cases:
        cases = [json.loads(line) for line in Path(args.cases).read_text(encoding="utf-8").splitlines() if line.strip()]
        out_path = (Path(args.out) if args.out else OUT / "audit" / "runs.json").resolve()
    else:
        ap.error("需要 --cases 或 --demo5")

    rows = run_cases(cases, prompt_mode=args.prompt_mode, max_tokens=args.max_tokens,
                     use_model=not args.no_model)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(json.dumps({
        "cases": len(rows),
        "out": str(out_path),
        "summary": summarize(rows),
    }, ensure_ascii=False, indent=1))
    return 0


def summarize(rows: list[dict]) -> dict:
    out = {"routes": {}, "rule_answers_correctly": 0, "rule_steals": 0, "model_unchanged": 0,
           "executed": {}, "statuses": {}}
    for row in rows:
        route = (row.get("product") or {}).get("route")
        out["routes"][route] = out["routes"].get(route, 0) + 1
        plan = (row.get("product") or {}).get("plan") or {}
        status = plan.get("status")
        out["statuses"][status] = out["statuses"].get(status, 0) + 1
        ex = row.get("execute") or {}
        outcome = ex.get("outcome")
        out["executed"][outcome] = out["executed"].get(outcome, 0) + 1
        # 规则抢答：规则给了计划，而模型直测本来是对的（以 expect 粗判）
        expect = row.get("expect") or {}
        model = row.get("model") or {}
        if route in ("rule", "fallback") and model.get("plan"):
            if _satisfies(model.get("plan"), expect, ex_expected=None) and not _satisfies(plan, expect, ex_expected=None):
                out["rule_steals"] += 1
        if model and not model.get("plan"):
            out["model_unchanged"] += 1
    return out


def _satisfies(plan: dict | None, expect: dict, ex_expected) -> bool:
    """粗判：只用于分类"规则抢答"，正式打分在 score.py。"""
    if not plan:
        return False
    allowed = expect.get("allowed_status")
    if allowed and plan.get("status") not in allowed:
        return False
    return True


if __name__ == "__main__":
    raise SystemExit(main())

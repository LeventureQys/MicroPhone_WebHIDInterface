"""Build the continued-LoRA corpus from M001 controls, listening recipes and replay."""
from __future__ import annotations

import json
import random

from qlora import VOICE_DIR, read_jsonl
from style_priors import DEFAULT_STYLE_PRIORS, load_style_priors, normalize, utterance_key

OUT = VOICE_DIR / "train/out/tuning-data"


def read(path):
    return json.loads((VOICE_DIR / path).read_text(encoding="utf-8"))


def ok(op, say):
    return {"v": 1, "status": "ok", "ops": [op], "say": say, "confidence": 1}


def examples():
    controls = read("lexicons/parameter-examples.zh.json")
    eq_fields = [
        ("type", "滤波器类型", "类型编号", [0, 1, 2]),
        ("freq", "中心频率", "频点", None),
        ("q", "Q值", "品质因数", [0.7, 1.2, 1.5]),
        ("gain", "增益", "增益量", [-2.5, 1.5, 0]),
    ]
    for band, freq in enumerate([60, 16000, 100, 300, 1250, 4200, 10000], 1):
        for field, name, alias, values in eq_fields:
            controls.append(dict(id=f"eq.band{band}.{field}", name=f"第{band}段{name}",
                                 alias=f"均衡第{band}段{alias}", values=values or [freq, freq+20, freq+100]))
    specs = read("schema/targets.json")["paramSpecs"]
    if {c["id"] for c in controls} != set(specs):
        raise ValueError("示例参数与当前可写参数不一致")
    for c in controls:
        key, name, alias = c["id"], c["name"], c["alias"]
        spec = specs[key]
        unit = {"s": "秒", "ms": "毫秒", "Hz": "赫兹", "dB": "分贝", "": ""}[spec["unit"]]
        for i, value in enumerate(c["values"]):
            check_value(spec, value)
            # HPF and LPF gains are fixed to zero unless the user selects a gain-bearing type.
            prefix = "峰值滤波下，" if key in ("eq.band1.gain", "eq.band2.gain") else ""
            amount = f"{value}{unit}"
            phrases = [f"把{name}设为{amount}", f"{alias}用{amount}", f"请把{key}改成{amount}"]
            for text in (phrases[i % 3], phrases[(i+1) % 3]):
                yield prefix + text, ok(dict(kind="set", param=key, value=value), f"设置{name}")
    for recipe in read("contract/tuning-recipes.json"):
        for key, value in recipe["writes"].items():
            check_value(specs[key], value)
        texts = recipe["utterances"] + [f"应用{recipe['name']}配方", f"用{recipe['name']}起步",
                                         f"给我一套{recipe['name']}的参数"]
        for text in texts:
            yield text, ok(dict(kind="recipe", recipe=recipe["id"]), f"采用{recipe['name']}设置")
    for target, name in [("signalMute", "电平信号静音"), ("multiband", "三分频动态")]:
        for verb, on in [("打开", True), ("开启", True), ("关闭", False), ("取消", False)]:
            yield f"请{verb}{name}", ok(dict(kind="toggle", target=target, on=on), verb+name)


def check_value(spec, value):
    steps = (value - spec["min"]) / spec["step"]
    if not spec["min"] <= value <= spec["max"] or abs(steps-round(steps)) > 1e-6:
        raise ValueError(f"参数值 {value} 超出可写范围或步进 {spec}")


def main():
    from tools.voice.llm import load_whitelist, validate_plan, schema_errors

    data = VOICE_DIR / "data"
    base = read_jsonl(data / "train.jsonl")
    old_holdout = read_jsonl(data / "holdout.jsonl")
    regression = read_jsonl(VOICE_DIR / "eval/challenge.zh.jsonl")
    advanced = read_jsonl(VOICE_DIR / "eval/tuning-holdout.zh.jsonl")
    holdout = advanced + old_holdout
    protected = {row["text"]: "已有语料" for row in base + holdout + regression}
    styles = load_style_priors(DEFAULT_STYLE_PRIORS, protected)
    forbidden = {utterance_key(row["text"]) for row in holdout + regression}
    seen = set()
    rows = []
    schema = read("schema/voice-plan.schema.json")
    whitelist = load_whitelist()
    for text, plan in examples():
        key = utterance_key(text)
        if key in forbidden or key in seen:
            raise ValueError(f"新增样本重复或泄漏 {text}")
        seen.add(key)
        errors = schema_errors(plan, schema)
        checked, notes = validate_plan(plan, whitelist=whitelist)
        if not checked or notes or errors:
            raise ValueError((text, errors, notes))
        rows.append({"id": f"m001-{len(rows)+1}", "text": normalize(text), "plan": plan})
    rng = random.Random(20261201)
    for pool in [rng.sample(base, 96), rng.sample(styles, 96)]:
        for row in pool:
            key = utterance_key(row["text"])
            if key not in seen and key not in forbidden:
                rows.append(row)
                seen.add(key)
    OUT.mkdir(parents=True, exist_ok=True)
    for name, items in [("train", rows), ("holdout", holdout)]:
        with (OUT / f"{name}.jsonl").open("w", encoding="utf-8", newline="\n") as stream:
            for row in items:
                print(json.dumps(row, ensure_ascii=False, separators=(",", ":")), file=stream)
    print(f"{len(rows)} training examples, {len(advanced)} advanced holdouts, {len(old_holdout)} legacy holdouts")


if __name__ == "__main__":
    main()

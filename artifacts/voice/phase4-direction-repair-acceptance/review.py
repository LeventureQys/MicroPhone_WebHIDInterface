"""Match literal-intent annotations to frozen plans, reported writes, and resulting values."""
import argparse
import json
from pathlib import Path

from check_delivery import rows


def review(row, expected):
    failures = []
    plan = row["plan"]
    delta = row["actual"]["delta"]
    status = plan["status"]
    ops = plan["ops"]
    final = {k: v + delta.get(k, 0) for k, v in row["state"].items()}
    if expected.get("noWrite") and delta:
        failures.append("动作应保持")
    if "status" in expected and expected["status"] != status:
        failures.append("应答类型")
    if expected.get("forbid") and any(k.startswith(tuple(expected["forbid"])) for k in delta):
        failures.append("触碰保护项")
    if "only" in expected and set(delta) - set(expected["only"]):
        failures.append("额外字段")
    if any(abs(final[k] - v) > 1e-6 for k, v in expected.get("exact", {}).items()):
        failures.append("终值")
    if any(abs(delta.get(k, 0) - v) > 1e-6 for k, v in expected.get("delta", {}).items()):
        failures.append("变化量")
    active = {k.split(".")[0] for k in delta}
    if any(m not in active for m in expected.get("modules", [])):
        failures.append("缺模块")
    if "confirm" in expected:
        fields = {"monitor": "hp.OnOff", "mute": "mic.mute", "signalMute": "mic.sigMute"}
        confirm = {fields.get(op.get("target")): int(op["on"]) for op in ops if op["kind"] == "toggle"}
        if row["actual"]["tier"] != "confirm" or delta or confirm != expected["confirm"]:
            failures.append("确认与授权后目标")
    if "preset" in expected and not any(op.get("scene", op.get("tone")) == expected["preset"] for op in ops):
        failures.append("预设")
    if "kind" in expected and not any(op["kind"] == expected["kind"] for op in ops):
        failures.append("动作种类")
    labels = {(o["target"], o["direction"], o["strength"]) for o in ops if o["kind"] == "tune"}
    if "tunes" in expected and labels != {tuple(item) for item in expected["tunes"]}:
        failures.append("调音对象、方向或力度")
    return {"id": row["id"], "raw": row["raw"], "intent": expected["intent"], "failures": failures}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("annotations", type=Path, nargs="+")
    args = parser.parse_args()
    targets = {item["id"]: item for file in args.annotations for item in json.loads(file.read_text(encoding="utf8"))}
    observed = []
    for r in rows(args.candidate/"review/train.jsonl"):
        if r["id"] in targets:
            observed.append(review(r, targets.pop(r["id"])))
    report = {"found": len(observed), "passed": sum(not r["failures"] for r in observed),
              "missing": list(targets), "rows": observed}
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print("passed", report["passed"], "/", len(observed), "missing", len(targets))

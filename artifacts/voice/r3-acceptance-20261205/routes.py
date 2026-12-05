"""Replay the workspace text front end, without an LLM or a device connection."""
from collections import Counter
from importlib import import_module
import json
import sys

from check import DATA, OUT, VOICE, digest, rows


def scan():
    sys.path.insert(0, str(VOICE))
    parser = import_module("parser")
    normalize = import_module("normalize").normalize
    targets = parser.load_targets(str(VOICE / "schema/targets.json"))

    def front(text, state):
        control = parser.parse_control(text)
        if control:
            return "control", None
        plan = parser.preflight(text, targets=targets)
        if plan:
            return "preflight", plan
        plan = parser.parse(text, targets=targets, lexicon_path=str(VOICE / "lexicons/zh.json"))
        if plan:
            return "rule", plan
        if parser.conditional_request(text):
            branch, basis = parser.switch_branch(text, state)
            if not basis and branch:
                return "conditional", branch
        return "modelEligible", None

    result = {"workspaceParserSha256": digest(VOICE / "parser.py"), "splits": {}, "sixCommands": {}}
    state = None
    for split, path in (("train", "sft/train.jsonl"), ("dev", "sft/holdout.jsonl")):
        histogram, g1 = Counter(), Counter()
        examples = []
        for row in rows(DATA / path):
            route, plan = front(row["text"], row["state"])
            histogram[route] += 1
            if not row["family"].startswith("G1-"):
                continue
            target = row["plan"]["ops"][0]
            state = row["state"]
            if not plan:
                g1[route] += 1
                continue
            ops = [op for op in plan["ops"] if op.get("kind") == "tune" and op.get("target") == target["target"]]
            signs = {op["direction"] for op in ops}
            if signs == {target["direction"]}:
                g1["matchingDirectionOnNamedTarget"] += 1
            elif signs and target["direction"] not in signs:
                g1["explicitOppositeOnNamedTarget"] += 1
                if len(examples) < 3:
                    examples.append({"id": row["id"], "text": row["text"], "expected": target, "routed": plan["ops"]})
            else:
                g1["otherPlan"] += 1
        result["splits"][split] = {"routes": histogram, "G1SameTargetComparison": g1, "examples": examples}
    for target, up, down in (("lowEnd", "请你把低音调高一点", "请你把低音调低一点"),
                             ("loudness", "音量调高一点", "音量调低一点"),
                             ("compression", "把压缩增强一点", "把压缩减弱一点")):
        for text, side in ((up, "more"), (down, "less")):
            route, plan = front(normalize(text), state)
            result["sixCommands"][text] = {"expected": [target, side], "route": route, "plan": plan}
    return result


if __name__ == "__main__":
    result = scan()
    (OUT / "workspace-routes.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print({split: part["routes"] for split, part in result["splits"].items()})

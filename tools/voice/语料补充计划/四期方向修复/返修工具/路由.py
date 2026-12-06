"""对候选投影跑生产文本前置规则，记录差异，不调用模型。"""
import argparse
from collections import Counter
from pathlib import Path

from 交付 import PARTS, hashfile, json_file, lines
from 生成 import VOICE, normalize
from parser import conditional_request, load_targets, parse, parse_control, preflight, switch_branch


LEXICON = VOICE / "lexicons/zh.json"
TARGETS = load_targets(str(VOICE / "schema/targets.json"))


def front(text, state):
    if parse_control(text):
        return "control", None
    plan = preflight(text, targets=TARGETS)
    if plan:
        return "preflight", plan
    plan = parse(text, targets=TARGETS, lexicon_path=str(LEXICON))
    if plan:
        return "rule", plan
    if conditional_request(text):
        plan, unknown = switch_branch(text, state)
        if not unknown and plan:
            return "conditional", plan
    return "modelEligible", None


def directions(plan):
    return {(op["target"], op["direction"]) for op in plan["ops"] if op["kind"] == "tune"}


def scan(candidate):
    splits = {}
    six = {}
    base = None
    for zone, (relative, _, _) in PARTS.items():
        routes = Counter()
        comparisons = Counter()
        examples = []
        for row in lines(candidate / relative):
            route, plan = front(row["text"], row["state"])
            routes[route] += 1
            if not row["family"].startswith("G1-"):
                continue
            base = row["state"]
            expected = directions(row["plan"])
            actual = directions(plan) if plan else set()
            object_id, side = next(iter(expected))
            if not plan:
                comparisons[route] += 1
            elif actual == expected:
                comparisons["sameObjectAndDirection"] += 1
            elif (object_id, "more" if side == "less" else "less") in actual:
                comparisons["oppositeDirection"] += 1
                if len(examples) < 12:
                    examples.append(dict(id=row["id"], text=row["text"], expected=sorted(expected), routed=plan["ops"]))
            else:
                comparisons["otherPlan"] += 1
        splits[zone] = dict(routes=routes, G1=comparisons, oppositeExamples=examples)
        print(zone, dict(routes), flush=True)
    for target, up, down in (
        ("lowEnd", "请你把低音调高一点", "请你把低音调低一点"),
        ("loudness", "音量调高一点", "音量调低一点"),
        ("compression", "把压缩增强一点", "把压缩减弱一点"),
    ):
        for text, side in ((up, "more"), (down, "less")):
            route, plan = front(normalize(text), base)
            six[text] = dict(expected=[target, side], route=route, plan=plan)
    return dict(candidateManifestSHA256=hashfile(candidate / "manifest.json"), splits=splits, sixCommands=six,
                hashes={path.relative_to(VOICE).as_posix(): hashfile(path) for path in
                        (LEXICON, VOICE / "parser.py", VOICE / "normalize.py")})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    json_file(args.output, scan(args.candidate))

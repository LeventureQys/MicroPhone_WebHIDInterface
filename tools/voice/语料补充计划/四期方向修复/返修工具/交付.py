"""生成/复验新批次。低音频响和字段级预期由独立标尺定义。"""
from collections import Counter, defaultdict
from contextlib import ExitStack
from copy import deepcopy
from hashlib import sha256
from itertools import batched
import argparse
import json
from pathlib import Path
import random
import shutil
import subprocess
import sys
from time import monotonic

ROOT = Path(__file__).resolve().parent
AREA = ROOT.parent
sys.path.insert(1, str(AREA / "工具"))
from 生成 import (CELL_FAMILY, CONTRACT_FILES, FROZEN, NODE, REPO, VOICE, dump, fingerprint, hashfile,
                lines, normalize, valid_plan)
from 语料 import (DIRECTIONS, GENERATORS, OBJECTS, SPECS, STRENGTHS, SWITCH, plan, set_value, toggle)

SOURCE = AREA / "版本/phase4-r3"
SEED = 2026120504
PARTS = {
    "train": ("sft/train.jsonl", "review/train.jsonl", (7200, 3600, 3600, 3600, 3600, 2400)),
    "dev": ("sft/holdout.jsonl", "dev/cases.jsonl", (360, 180, 180, 180, 180, 120)),
    "test": ("sealed/test.jsonl", "sealed/review.jsonl", (540, 270, 270, 270, 270, 180)),
}
PROJECTION = ("id", "family", "text", "state", "plan")


def read_json(path):
    return json.loads(path.read_text(encoding="utf8"))


def json_file(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf8")


def emit(handle, row):
    handle.write(dump(row) + "\n")


def writer(stack, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    return stack.enter_context(path.open("w", encoding="utf8", newline="\n"))


def project(row):
    return {key: row[key] for key in PROJECTION}


def verify_hashes(root, expected):
    return [name for name, h in expected.items() if not (root / name).is_file() or hashfile(root / name) != h]


class Replay:
    def __enter__(self):
        self.proc = subprocess.Popen([str(NODE) if NODE.exists() else "node", "--no-warnings", "--import",
                                     "./tools/voice/register-loader.mjs", str(ROOT / "验算.mjs")],
                                    cwd=REPO, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                                    encoding="utf8")
        return self

    def run(self, rows):
        records = [dict(text=r["raw"], normalized=r["text"], state=r["state"], plan=r["plan"],
                        reference=r["case"], protect=r["protect"], simulateConfirmed=r.get("simulateConfirmed"))
                   for r in rows]
        self.proc.stdin.write(dump(records) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f"执行器没有返回，退出码 {self.proc.poll()}")
        outcomes = json.loads(line)
        if len(outcomes) != len(rows):
            raise RuntimeError("执行器返回行数不符")
        return outcomes

    def __exit__(self, kind, *_):
        self.proc.stdin.close()
        code = self.proc.wait()
        self.proc.stdout.close()
        if not kind and code:
            raise RuntimeError(f"执行器退出码 {code}")


def generated(zone, quota):
    for group, total in zip(GENERATORS, quota):
        rng = random.Random(f"{SEED}/{zone}/{group}")
        for row in GENERATORS[group](zone, total, rng):
            row["id"] = f"{group}-r4-{zone}-{row.pop('serial'):05}"
            row["family"] = CELL_FAMILY[group]
            row["text"] = normalize(row["raw"])
            row["raw_text"] = row["raw"]
            row["normalized_text"] = row["text"]
            row["seed"] = row["semantic_seed"] = row.get("pair_id") or row["id"]
            row["phrase_family"] = row["template"]
            row["source"] = row["origin"] = f"返修工具/语料.py:{group.lower()}"
            row["parent_id"] = None
            ref = row["case"]
            row["allow"] = list(ref.get("confirm", ref["allowed"]))
            row["forbid"] = [key for key in row["state"] if key not in row["allow"]]
            row["authorization"] = "需二次确认" if ref.get("confirm") else "不写" if ref.get("noWrite") else "当前口令授权"
            row["answer"] = {key: row["plan"].get(key) for key in ("status", "say", "question")}
            if ref.get("confirm"):
                row["history"] = [{"text": "确认", "requiresPendingToken": True},
                                  {"text": "取消", "applies": False}]
            yield row


def row_checks(row):
    state = row["state"]
    errors = []
    if normalize(row["raw"]) != row["text"]:
        errors.append("normalize")
    if set(state) != set(SPECS):
        errors.append("snapshot-shape")
    if any(not SPECS[k]["min"] <= v <= SPECS[k]["max"] for k, v in state.items()):
        errors.append("snapshot-bounds")
    if not valid_plan(row["plan"]):
        errors.append("schema")
    return errors


def g_probe(dest=None):
    errors = Counter()
    samples = defaultdict(list)
    with Replay() as replay:
        for zone, (_, _, quotas) in PARTS.items():
            for batch in batched(generated(zone, quotas), 128):
                for row, actual in zip(batch, replay.run(batch)):
                    for issue in row_checks(row) + actual["issues"]:
                        key = f"{zone}/{row['group']}/{row['state_class']}/{issue}"
                        errors[key] += 1
                        if len(samples[key]) < 2:
                            samples[key].append((row["id"], row["raw"], row["case"], actual))
                    row["actual"] = actual
                    if dest and row["group"] in {"G1", "G3", "G4", "G5", "G6"} and int(row["id"].split("-")[-1]) < 60:
                        emit(dest, row)
    print(dump({"errors": dict(errors), "examples": dict(samples)}), flush=True)
    return bool(errors)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["probe"])
    parser.add_argument("--samples", type=Path)
    args = parser.parse_args()
    with ExitStack() as stack:
        sys.exit(g_probe(writer(stack, args.samples) if args.samples else None))

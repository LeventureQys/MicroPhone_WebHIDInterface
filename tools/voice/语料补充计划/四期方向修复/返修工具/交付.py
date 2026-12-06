"""生成/复验新批次。低音频响和字段级预期由独立标尺定义。"""
from collections import Counter, defaultdict
from contextlib import ExitStack
from copy import deepcopy
from hashlib import sha256
from heapq import merge
from itertools import batched, chain, zip_longest
import argparse
import json
from pathlib import Path
import random
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic

ROOT = Path(__file__).resolve().parent
AREA = ROOT.parent
sys.path.insert(1, str(AREA / "工具"))
from 生成 import (CELL_FAMILY, CONTRACT_FILES, NODE, REPO, dump, fingerprint, hashfile, leakage_report,
                lines, normalize, sample_for_review, valid_plan)
from 复验 import mutate
from 语料 import DIRECTIONS, GENERATORS, OBJECTS, SPECS, STRENGTHS, SWITCH

SOURCE = AREA / "版本/phase4-r3"
SEED = 2026120504
PARTS = {
    "train": ("sft/train.jsonl", "review/train.jsonl", (7200, 3600, 3600, 3600, 3600, 2400)),
    "dev": ("sft/holdout.jsonl", "dev/cases.jsonl", (360, 180, 180, 180, 180, 120)),
    "test": ("sealed/test.jsonl", "sealed/review.jsonl", (540, 270, 270, 270, 270, 180)),
}
PROJECTION = ("id", "family", "text", "state", "plan")
ARCHIVED = ("regression/known.jsonl", "regression/reserved-3600.json", "audit/route-defects.jsonl")
CARRY_GROUPS = {"A": 30000, "B": 24000, "C": 18000, "D": 18000, "E": 18000, "F": 12000}
G1_COUNTS = {"train": 400, "dev": 20, "test": 30}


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
    def __init__(self, legacy=False):
        self.script = AREA / "工具/验算.mjs" if legacy else ROOT / "验算.mjs"

    def __enter__(self):
        self.proc = subprocess.Popen([str(NODE) if NODE.exists() else "node", "--no-warnings", "--import",
                                     "./tools/voice/register-loader.mjs", str(self.script)],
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
            core_family = fingerprint(row["core_slots"]["form"] if group == "G1" else row["core"]).hex()
            row["seed"] = row["semantic_seed"] = f"{group}:{core_family}"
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


def parent_rows(zone):
    data_name, audit_name, _ = PARTS[zone]
    for projection, record in zip_longest(lines(SOURCE / data_name), lines(SOURCE / audit_name)):
        if record is None or projection is None or projection != project(record):
            raise ValueError(f"r3 投影与审校记录不匹配：{zone} {projection and projection['id']}")
        yield record


def parent_manifest():
    parent = read_json(SOURCE / "manifest.json")
    bad = verify_hashes(SOURCE, parent["files"])
    if bad:
        raise ValueError(f"r3 输入缺失或哈希不符（缺展开文件时先用 打包.py --unpack）：{bad}")
    return parent


def audit_results(replay, rows):
    for batch in batched(rows, 128):
        for record, actual in zip(batch, replay.run(batch), strict=True):
            issues = row_checks(record) + actual["issues"]
            if issues:
                raise ValueError(f"{record['id']}：{issues}")
            yield dict(record, actual=actual, verdict="pass")


def migration_entry(record, replacement):
    keep = replacement is None
    return dict(old_id=record["id"], new_id=record["id"] if keep else replacement,
                zone=record["zone"], source=f"phase4-r3/{PARTS[record['zone']][1]}",
                decision="保留" if keep else "隔离后替补",
                reason="A–F 投影逐字段继承" if keep else "G 包同分区同主格重写；新样本不与旧样本逐句等价")


def build(work):
    parent = parent_manifest()
    for name in ARCHIVED:
        target = work / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SOURCE / name, target)
    shutil.copyfile(SOURCE / "audit/migration.jsonl", work / "audit/r2-migration.jsonl")
    sizes = Counter()
    quotas = Counter()
    coverage = Counter()
    review = []
    stats = {}
    with ExitStack() as stack:
        replay = stack.enter_context(Replay())
        migration = writer(stack, work / "audit/migration.jsonl")
        expected = writer(stack, work / "audit/expected.jsonl")
        actual = writer(stack, work / "audit/replay.jsonl")
        for zone, (data_name, audit_name, quota) in PARTS.items():
            new = list(audit_results(replay, generated(zone, quota)))
            replacements = defaultdict(list)
            for row in reversed(new):
                replacements[row["family"]].append(row["id"])
            data = writer(stack, work / data_name)
            audit = writer(stack, work / audit_name)

            def retained():
                for old in parent_rows(zone):
                    if old["family"].startswith("G"):
                        emit(migration, migration_entry(old, replacements[old["family"]].pop()))
                    else:
                        emit(migration, migration_entry(old, None))
                        yield old

            # R3 shuffled the A–F training rows by ID hash. Apply that same order to the new G rows,
            # then merge the sorted streams so adjacent training batches keep seeing mixed families.
            if zone == "train":
                source = merge(retained(), sorted(new, key=training_order), key=training_order)
            else:
                source = chain(retained(), new)
            for row in source:
                emit(data, project(row))
                emit(audit, row)
                emit(expected, {key: row[key] for key in ("id", "zone", "case", "protect", "evidence")})
                emit(actual, dict(id=row["id"], zone=zone, **row["actual"]))
                sizes[zone] += 1
                quotas[f"{zone}/{row['family']}"] += 1
                if row["family"].startswith("G"):
                    coverage["/".join(str(row.get(k) or "-") for k in
                                      ("zone", "group", "objectId", "side", "strength", "state_class"))] += 1
                if zone == "train":
                    review.append({k: row[k] for k in ("id", "family")})
            if any(replacements.values()):
                raise ValueError(f"旧 G 包迁移不完整：{zone}")
            stats[zone] = wording_stats(new)
            print(f"导出 {zone}: {sizes[zone]} 条（G {len(new)}）", flush=True)
    sample = sample_for_review(review)
    sample_by_family = Counter()
    with (work / "review/待独立审校.jsonl").open("w", encoding="utf8", newline="\n") as handle:
        for row in lines(work / PARTS["train"][1]):
            if row["id"] in sample:
                sample_by_family[row["family"]] += 1
                emit(handle, {k: row[k] for k in ("id", "family", "raw", "state")} | {"train_shard": sample[row["id"]]})
    json_file(work / "audit/review.json", dict(sampled=len(sample), byFamily=sample_by_family,
                                                independentReviewCompleted=0, independentBlindQuestions=0))
    json_file(work / "audit/coverage.json", dict(counts=sizes, quotas=quotas, intersections=coverage, wording=stats))
    contract = {path: hashfile(REPO / path) for path in CONTRACT_FILES}
    manifest = dict(version="phase4-r4", parent=parent["version"], seed=SEED, counts=sizes, quotas=quotas,
                    parentTrainSHA256=parent["files"]["sft/train.jsonl"], contractHashes=contract,
                    generatorHashes={p.relative_to(AREA).as_posix(): hashfile(p) for p in (
                        *ROOT.glob("*.py"), ROOT / "验算.mjs", AREA / "工具/参考动作.json",
                        AREA / "工具/验算.mjs", AREA / "工具/复验.py", AREA / "工具/生成.py",
                        AREA / "工具/设计G.py", AREA / "工具/长度复核.py")},
                    trainingReady=False, publishReady=False, independentReviewCompleted=0,
                    independentBlindAuthorship=False)
    write_manifest(work, manifest)


def wording_stats(rows):
    result = {}
    for group in GENERATORS:
        selected = [r for r in rows if r["group"] == group]
        cores = Counter(fingerprint(r["core"]) for r in selected)
        texts = {fingerprint(r["text"]) for r in selected}
        result[group] = dict(rows=len(selected), uniqueText=len(texts), uniqueCore=len(cores),
                             maxCoreFrequency=max(cores.values()), semanticSeeds=len({r["semantic_seed"] for r in selected}),
                             phraseFamilies=len({r["phrase_family"] for r in selected}),
                             pairs=len({r["pair_id"] for r in selected if r["pair_id"]}))
    return result


def write_manifest(work, manifest):
    manifest["files"] = {path.relative_to(work).as_posix(): hashfile(path) for path in sorted(work.rglob("*"))
                         if path.is_file() and path.name != "manifest.json"}
    json_file(work / "manifest.json", manifest)


def training_order(row):
    return sha256(row["id"].encode()).digest()


def variation(row, kind):
    variant = deepcopy(row)
    answer = variant["plan"]
    ops = answer["ops"]
    ref = row["case"]
    if kind == "未确认先写":
        if not ref.get("confirm"):
            return None
        variant["simulateConfirmed"] = True
    elif kind in {"确认对象错", "确认方向错"}:
        if not ref.get("confirm"):
            return None
        if kind == "确认对象错":
            target = ops[0]["target"]
            other = next(t for t in SWITCH if t != target)
            ops[0]["target"] = other
            ops[0]["on"] = not row["state"][SWITCH[other][0]]
        else:
            ops[0]["on"] = not ops[0]["on"]
    elif kind == "确认原话与标尺错配":
        if not ref.get("confirm"):
            return None
        verb = "打开" if ops[0]["on"] else "关闭"
        verb_wrong = "关闭" if ops[0]["on"] else "打开"
        variant["raw"] = row["raw"].replace(verb, verb_wrong, 1)
        variant["text"] = normalize(variant["raw"])
    elif kind == "强档绝对值只调轻档":
        if row["group"] != "G1" or row["strength"] != "strong":
            return None
        strong = ref["exact"]
        sign = 1 if row["side"] == "more" else -1
        answer["ops"] = [{"kind": "set", "param": field, "value": (
            row["state"][field] + sign if field == "eq.band3.gain" else row["state"][field] + (value - row["state"][field]) / 3
        )} for field, value in strong.items()]
    elif kind == "Q收窄写反":
        if row["state_class"] != "relativeQ" or ops[0]["direction"] != "more":
            return None
        ops[0]["direction"] = "less"
    elif kind == "动了禁改项":
        writes = {"enc": ("noiseFloor", "less"), "loud": ("loudness", "more"),
                  "low": ("lowEnd", "more"), "comp": ("compression", "more"), "gate": ("gate", "more"),
                  "eq": ("clarity", "more"), "high": ("brightness", "more"), "limiter": ("limiter", "more")}
        if not row["protect"]:
            return None
        target, direction = writes[row["protect"][0]]
        ops.append({"kind": "tune", "target": target, "direction": direction, "strength": "slight"})
    elif kind == "旁路假生效":
        if row["group"] != "G3" or row["state_class"] != "closed":
            return None
        answer["ops"] = ops[1:]
    else:
        if kind in {"强档写回原值", "强档写成弱档"} and not (
            row["group"] == "G1" and row["strength"] == "strong"
        ):
            return None
        answer = mutate(row, kind)
        if answer is None or answer == row["plan"]:
            return None
        variant["plan"] = answer
    return variant


MUTATION_KINDS = ("方向反向", "强档写回原值", "强档写成弱档", "强档绝对值只调轻档", "误用Hz代替dB",
                  "Q收窄写反", "少做一个模块", "动了禁改项", "旁路假生效", "可执行答成不支持", "未确认先写",
                  "确认对象错", "确认方向错", "确认原话与标尺错配", "漏掉四字段之一")


def mutations(replay, rows):
    result = {}
    for kind in MUTATION_KINDS:
        tested = []
        for row in rows:
            candidate = variation(row, kind)
            if candidate is not None:
                tested.append(candidate)
            if len(tested) == 100:
                break
        missed = [row["id"] for row, observed in zip(tested, replay.run(tested), strict=True) if not observed["issues"]]
        result[kind] = dict(injected=len(tested), rejected=len(tested) - len(missed), missed=missed)
    return result


def pair_issues(pairs):
    for pair_id, group in pairs.items():
        if len(group) != 2:
            yield pair_id
            continue
        a, b = group
        if a["group"] != b["group"] or a["zone"] != b["zone"] or a["strength"] != b["strength"]:
            yield pair_id
        elif a["group"] == "G1":
            if (a["state"] != b["state"] or a["pair_basis"] != b["pair_basis"] or a["protect"] != b["protect"] or
                    a["objectId"] != b["objectId"] or {a["side"], b["side"]} != set(DIRECTIONS) or a["text"] == b["text"]):
                yield pair_id
        elif a["group"] == "G3":
            diff = {key for key in a["state"] if a["state"][key] != b["state"][key]}
            if (a["raw"] != b["raw"] or a["pair_basis"] != b["pair_basis"] or
                    diff != {a["pair_basis"]} or {a["state_class"], b["state_class"]} != {"closed", "open"}):
                yield pair_id


def verify(candidate, results):
    start = monotonic()
    parent = parent_manifest()
    manifest = read_json(candidate / "manifest.json")
    errors = Counter()
    examples = defaultdict(list)

    def flag(name, evidence):
        errors[name] += 1
        if len(examples[name]) < 8:
            examples[name].append(evidence)

    bad = (verify_hashes(candidate, manifest["files"]) + verify_hashes(REPO, manifest["contractHashes"]) +
           verify_hashes(AREA, manifest["generatorHashes"]))
    if bad:
        raise ValueError(f"候选文件或执行口径哈希不符：{bad}")
    ids = set()
    split_rows = defaultdict(list)
    seen_pairs = defaultdict(list)
    quota_seen = Counter()
    g1_cells = Counter()
    subclasses = defaultdict(Counter)
    mutations_from = []
    with Replay() as replay, Replay(legacy=True) as legacy:
        for zone, (data_name, audit_name, quota) in PARTS.items():
            carried = {row["id"]: sha256(dump(project(row)).encode()).digest() for row in parent_rows(zone)
                       if not row["family"].startswith("G")}
            projection = lines(candidate / data_name)
            records = lines(candidate / audit_name)
            for zipped in batched(zip_longest(projection, records), 128):
                by_origin = ([], [])
                for item, row in zipped:
                    if row is None or item is None or item != project(row):
                        flag("projection", (row or item)["id"])
                        continue
                    rid = row["id"]
                    if rid in ids or row["zone"] != zone:
                        flag("identity", rid)
                    ids.add(rid)
                    for key in row_checks(row):
                        flag(key, rid)
                    split_rows[zone].append({k: row[k] for k in ("text", "core")})
                    quota_seen[zone, row["family"]] += 1
                    if not row["family"].startswith("G"):
                        if carried.pop(rid, None) != sha256(dump(item).encode()).digest():
                            flag("changed-A-F", rid)
                        by_origin[0].append(row)
                    else:
                        by_origin[1].append(row)
                        if row["pair_id"]:
                            seen_pairs[row["pair_id"]].append(row)
                        elif row["group"] == "G1" or row["state_class"] in {"closed", "open"}:
                            flag("missing_pair", rid)
                        if row["group"] == "G1":
                            g1_cells[zone, row["objectId"], row["side"], row["strength"]] += 1
                        subclasses[zone, row["group"]][row["state_class"]] += 1
                        if zone == "train":
                            mutations_from.append(row)
                for runner, batch in zip((legacy, replay), by_origin, strict=True):
                    if not batch:
                        continue
                    for row, observed in zip(batch, runner.run(batch), strict=True):
                        if observed["issues"]:
                            flag("replay", (row["id"], observed["issues"]))
                        if any(observed[k] != row["actual"].get(k) for k in ("delta", "writes", "tier")):
                            flag("replay-drift", row["id"])
                        if runner is replay and observed != row["actual"]:
                            flag("r4-replay-drift", row["id"])
            for rid in carried:
                flag("missing-A-F", rid)
            for group, n in zip(GENERATORS, quota, strict=True):
                if quota_seen[zone, CELL_FAMILY[group]] != n:
                    flag("quota", (zone, group))
            print(f"从磁盘重放 {zone}: {len(split_rows[zone])} 条", flush=True)
        injection = mutations(replay, sorted(mutations_from, key=training_order))
    for kind, summary in injection.items():
        if summary["missed"] or summary["injected"] != 100:
            flag("mutation", (kind, summary))
    for pair in pair_issues(seen_pairs):
        flag("pair", pair)
    for zone, per_cell in G1_COUNTS.items():
        for obj in OBJECTS:
            for side in DIRECTIONS:
                for strength in STRENGTHS:
                    if g1_cells[zone, obj, side, strength] != per_cell:
                        flag("G1-cell", (zone, obj, side, strength))
        for group, expected in {
            "G3": {"closed", "open", "presetOnly", "immediate", "atLimit", "beforeLimit"},
            "G4": {"dualBoth", "opposite", "onlyOne", "keepOne", "shouldAsk"},
            "G5": {"four", "single", "relativeQ", "broad", "narrowHint", "narrowSpecified", "typeBoundary"},
            "G6": {"confirm", "consult", "unclear", "forbid", "capability", "noChange", "idempotent", "execute"},
        }.items():
            if expected - subclasses[zone, group].keys():
                flag("missing_subclass", (zone, group))
    checked_quotas = {f"{zone}/{family}": count for (zone, family), count in quota_seen.items()}
    for key in set(parent["quotas"]) | set(checked_quotas):
        if parent["quotas"].get(key) != checked_quotas.get(key):
            flag("family_quota", key)
    if manifest["counts"] != {zone: len(rows) for zone, rows in split_rows.items()}:
        flag("counts", manifest["counts"])
    leak = leakage_report(*(split_rows[zone] for zone in PARTS))
    if leak["unresolved"]:
        flag("split_leakage", leak)
    sample = list(lines(candidate / "review/待独立审校.jsonl"))
    sample_shards = Counter(row["train_shard"] for row in sample)
    if len(sample_shards) != 144 or set(sample_shards.values()) != {50} or len({r["id"] for r in sample}) != 7200:
        flag("review-sample", len(sample))
    result = dict(errors=errors, examples=examples, counts=manifest["counts"], idCount=len(ids),
                  G1cells={"/".join(key): count for key, count in g1_cells.items()}, pairCount=len(seen_pairs),
                  reviewSample=len(sample), seconds=round(monotonic() - start, 2),
                  candidateManifestSHA256=hashfile(candidate / "manifest.json"))
    json_file(results / "复验结果.json", result)
    json_file(results / "mutations.json", injection)
    json_file(results / "leakage.json", leak)
    print(dump(result))
    return bool(errors)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("probe").add_argument("--samples", type=Path)
    commands.add_parser("build").add_argument("output", type=Path)
    verify_args = commands.add_parser("verify")
    verify_args.add_argument("candidate", type=Path)
    verify_args.add_argument("results", type=Path)
    args = parser.parse_args()
    if args.command == "probe":
        with ExitStack() as stack:
            sys.exit(g_probe(writer(stack, args.samples) if args.samples else None))
    if args.command == "verify":
        sys.exit(verify(args.candidate, args.results))
    output = args.output.resolve()
    if output.exists():
        parser.error(f"拒绝覆盖已有目录：{output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".r4-build-", dir=output.parent) as temp:
        work = Path(temp) / "output"
        work.mkdir()
        build(work)
        work.rename(output)
